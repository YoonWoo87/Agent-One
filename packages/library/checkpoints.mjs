// 승인된 업무 체크포인트의 고정 원본과 보관 영수증을 관리한다.
import { archiveReceiptMatches, buildArchiveManifest, sha256, validArchiveReference } from "../../contracts/archive-v1.mts";

// item_closed는 비서가 닫은 Orca Item의 결과 기록이다.
const kinds = new Set(["decision", "interim", "test_finished", "item_closed"]);
const maxBytes = 1024 * 1024;
const fingerprint = (value) => sha256(Buffer.from(JSON.stringify(value)));
const resendInterval = 10 * 60_000, resendsPerRound = 20;
const validId = (value) => validArchiveReference(value) && value.length <= 128;
export const checkpointPrefix = "checkpoint:";

export function openCheckpoints({ db, scope, ownerId, projectId, archive, transaction, revokedEdition, indexableText }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_checkpoints(
    scope TEXT, source TEXT, goal TEXT, revision INTEGER, kind TEXT, checkpoint_id TEXT, request TEXT,
    pending TEXT, receipt TEXT, text_by_path TEXT, revoked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(scope, source)) STRICT;`);
  const read = db.prepare("SELECT * FROM runtime_checkpoints WHERE scope=? AND source=?");
  const revoked = db.prepare("SELECT 1 FROM runtime_checkpoints WHERE scope=? AND goal=? AND revision=? AND revoked=1 LIMIT 1");
  const identity = ({ goalId, revision, kind, checkpointId }) => {
    if (!validId(goalId) || goalId.startsWith(checkpointPrefix) || !Number.isSafeInteger(revision) || revision < 1
      || !kinds.has(kind) || !validId(checkpointId)) throw new Error("Invalid checkpoint identity");
    return [goalId, revision, kind, checkpointId];
  };
  const id = (tuple) => checkpointPrefix + fingerprint([scope, ...tuple]);
  const visible = (row) => row && !row.revoked && !revokedEdition(row.goal, row.revision);
  const details = (row) => ({
    goalId: row.goal, revision: row.revision, kind: row.kind, checkpointId: row.checkpoint_id,
  });
  function find(sourceId, revision) {
    if (revision !== 1 || !sourceId.startsWith(checkpointPrefix)) return null;
    const saved = read.get(scope, sourceId);
    if (!visible(saved) || !saved.receipt) return null;
    return { projectId, sourceId, request: JSON.parse(saved.request), receipt: JSON.parse(saved.receipt), checkpoint: details(saved) };
  }

  async function replay(input) {
    const sourceId = id(identity(input));
    const saved = read.get(scope, sourceId);
    if (!visible(saved)) throw new Error("No authorized checkpoint");
    const request = JSON.parse(saved.request);
    let observed = await archive.lookup(request);
    const current = read.get(scope, sourceId);
    if (!visible(current) || current.request !== saved.request) return { state: "held", sourceId };
    if (current.receipt) {
      const verified = observed.state === "verified" && archiveReceiptMatches(request, archive.sink, observed.receipt)
        && observed.receipt.receiptRef === JSON.parse(current.receipt).receiptRef;
      return { state: verified ? "archived" : "held", sourceId };
    }
    if (observed.state === "conflict" || observed.state === "denied") return { state: "held", sourceId };
    const bytes = new Map(JSON.parse(current.pending).map(([path, base64]) => [path, Buffer.from(base64, "base64")]));
    if (observed.state !== "verified") observed = await archive.capture(request, bytes);
    if (observed.state !== "verified" || !archiveReceiptMatches(request, archive.sink, observed.receipt)) {
      return { state: "held", sourceId };
    }
    return transaction(() => {
      const latest = read.get(scope, sourceId);
      if (!visible(latest) || latest.request !== saved.request) return { state: "held", sourceId };
      const indexed = request.manifest.files.filter(({ path, size }) => indexableText(path, size))
        .map(({ path }) => [path, bytes.get(path).toString("utf8")]);
      db.prepare(`UPDATE runtime_checkpoints SET pending=NULL,receipt=?,text_by_path=?
        WHERE scope=? AND source=? AND receipt IS NULL`)
        .run(JSON.stringify(observed.receipt), JSON.stringify(indexed), scope, sourceId);
      return { state: "archived", sourceId };
    });
  }

  async function capture(input) {
    const tuple = identity(input);
    const [goal, revision, kind, checkpointId] = tuple;
    const sourceId = id(tuple);
    if (revokedEdition(goal, revision) || revoked.get(scope, goal, revision)) throw new Error("Checkpoint scope was revoked");
    const { files } = input;
    if (!Array.isArray(files) || !files.length || files.length > 8) throw new Error("Use one to eight approved checkpoint files");
    const originals = new Map();
    let size = 0;
    for (const { path, base64 } of files) {
      if (typeof path !== "string" || typeof base64 !== "string" || base64.length > Math.ceil(maxBytes / 3) * 4) {
        throw new Error("Invalid checkpoint file");
      }
      const data = Buffer.from(base64, "base64");
      const name = path.normalize("NFC");
      size += data.length;
      if (size > maxBytes || data.toString("base64") !== base64 || originals.has(name)) throw new Error("Invalid checkpoint file");
      originals.set(name, data);
    }
    const entries = [...originals].map(([path, data]) => ({ path, size: data.length, sha256: sha256(data) }))
      .sort((left, right) => left.path < right.path ? -1 : 1);
    const requestRef = sourceId.slice(checkpointPrefix.length);
    const manifest = buildArchiveManifest({
      ownerId, goalId: sourceId, revision: 1, candidateSha256: fingerprint(entries), idempotencyKey: requestRef, files: entries,
    });
    const request = JSON.stringify({ manifest, requestRef });
    transaction(() => {
      const prior = read.get(scope, sourceId);
      if (revokedEdition(goal, revision) || revoked.get(scope, goal, revision)) throw new Error("Checkpoint scope was revoked");
      if (prior) {
        if (prior.request !== request) throw new Error("Checkpoint ID already belongs to different files");
        return;
      }
      const pending = JSON.stringify([...originals].map(([path, data]) => [path, data.toString("base64")]));
      const queued = db.prepare("SELECT COALESCE(SUM(length(pending)),0) AS size FROM runtime_checkpoints WHERE scope=?").get(scope);
      if (queued.size + pending.length > 16 * maxBytes) throw new Error("Replay pending checkpoints before storing more");
      db.prepare(`INSERT INTO runtime_checkpoints(scope, source, goal, revision, kind, checkpoint_id, request, pending)
        VALUES(?,?,?,?,?,?,?,?)`).run(scope, sourceId, goal, revision, kind, checkpointId, request, pending);
    });
    return replay(input);
  }

  // 자료실이 닫혀 있어 PC에 남은 체크포인트를 이어서 올린다. 닫힌 Item 기록은 Item 보관이 스스로 다시 올린다.
  const waiting = db.prepare(`SELECT rowid,* FROM runtime_checkpoints
    WHERE scope=? AND receipt IS NULL AND revoked=0 AND kind<>'item_closed' AND rowid>? ORDER BY rowid LIMIT ?`);
  let nextResend = 0, last = 0;
  async function resend(now = Date.now()) {
    if (now < nextResend) return;
    nextResend = now + resendInterval;
    const rows = waiting.all(scope, last, resendsPerRound);
    for (const row of rows) {
      const result = await replay(details(row)).catch(() => undefined);
      last = row.rowid;
      // 아직 닫혀 있으면 더 시도하지 않는다. 한 건이 계속 막혀도 뒤의 것이 올라가도록 다음에는 그 뒤부터 본다.
      if (result?.state === "held") return;
    }
    // 끝까지 봤으면 다음 확인 때 처음부터 다시 본다.
    if (rows.length < resendsPerRound) last = 0;
  }

  return {
    capture, replay, find, resend,
    rows: () => db.prepare(`SELECT source AS goal, 1 AS revision, text_by_path FROM runtime_checkpoints
      WHERE scope=? AND receipt IS NOT NULL AND revoked=0 ORDER BY goal, revision`).all(scope),
    revoke: (goal, revision) => db.prepare(`UPDATE runtime_checkpoints SET revoked=1,pending=NULL,text_by_path=NULL
      WHERE scope=? AND goal=? AND revision=? AND revoked=0`).run(scope, goal, revision).changes,
  };
}
