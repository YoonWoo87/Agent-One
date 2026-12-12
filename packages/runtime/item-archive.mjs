// 비서가 닫은 Orca Item의 결과와 기록을 모델 없이 도서관 체크포인트로 보관한다.
import { validArchiveReference } from "../../contracts/archive-v1.mts";

const local = ["--environment", "local", "--json"];
const safeId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const sweepInterval = 10 * 60_000;
// 한 번에 많이 읽지 않는다. 남은 Item은 다음 확인 때 이어서 보관한다.
const pagesPerSweep = 3, capturesPerSweep = 3, eventPages = 40;
const maxBytes = 900 * 1024, maxEventText = 8000;
// 머리글(제목·설명 등)도 크기를 제한해 어떤 Item이든 전체 파일이 maxBytes 안에 들어가게 한다.
const maxLineText = 1000, maxDescription = 60_000, maxLinks = 20;
// 같은 Item 판본에서 예외가 이만큼 반복되면 영구 실패로 보고 건너뛴다.
const maxStrikes = 3;
export const itemArchiveKind = "item_closed";

const when = (ms) => Number.isSafeInteger(ms) && ms > 0 ? new Date(ms).toISOString() : "";
const clip = (value, limit) => value.length > limit ? value.slice(0, limit) + " …(생략)" : value;
const line = (value) => clip(String(value ?? "").replace(/\s+/gu, " ").trim(), maxLineText);

function actorLabel(actor, names) {
  if (actor?.kind === "bot") return names.get(actor.botId) ?? "봇 " + String(actor.botId ?? "").slice(0, 8);
  if (actor?.kind === "user" || actor?.kind === "owner") return "소유자";
  return actor?.kind ? String(actor.kind) : "기록";
}

function eventBody(event) {
  const data = event.data ?? {};
  if (typeof data.text === "string" && data.text.trim()) return data.text.trim();
  if (event.kind === "status") return "상태: " + line(data.status) + (data.note ? " · " + line(data.note) : "");
  if (event.kind === "linked" && Array.isArray(data.links)) return "연결: " + data.links.map(line).join(", ");
  if (event.kind === "made") return "생성: " + line(data.title);
  const fields = Object.entries(data).filter(([, value]) => typeof value === "string" || typeof value === "number")
    .map(([key, value]) => key + "=" + line(value));
  return fields.join(" · ");
}

// 같은 Item 판본은 언제 만들어도 같은 바이트가 되도록 현재 시각을 넣지 않는다.
export function renderClosedItem(item, events) {
  const names = new Map([[item.owner?.botId, item.owner?.name], [item.assignee?.botId, item.assignee?.name]]
    .filter(([id, name]) => id && name));
  const head = [
    `# Item ${item.number} · ${line(item.title)}`,
    "",
    `- 상태: ${line(item.status)}${item.closedAt ? " · 닫힘 " + when(item.closedAt) : ""}`,
    `- 만든 때: ${when(item.createdAt)}`,
    ...(item.chat?.title ? [`- 원래 대화: ${line(item.chat.title)}`] : []),
    ...(item.doneMeans ? [`- 완료 기준: ${line(item.doneMeans)}`] : []),
    ...(item.closeNote ? [`- 닫는 메모: ${line(item.closeNote)}`] : []),
    ...(item.links?.length ? [`- 연결: ${item.links.slice(0, maxLinks).map((link) => line(link.kind) + ":" + line(link.ref)).join(", ")}`
      + (item.links.length > maxLinks ? ` 외 ${item.links.length - maxLinks}건` : "")] : []),
    `- Item 판본: ${item.version}`,
    "",
    "## 설명",
    "",
    clip(String(item.description ?? "").trim(), maxDescription) || "(없음)",
    "",
    "## 기록",
    "",
  ].join("\n");
  const blocks = events.map((event) => [
    `### ${when(event.at)} · ${actorLabel(event.actor, names)} · ${line(event.kind)}`,
    "",
    clip(eventBody(event), maxEventText),
    "",
  ].join("\n"));
  // 너무 길면 최근 기록을 남기고 앞쪽 기록을 줄인다.
  let body = blocks.join("\n");
  let dropped = 0;
  while (Buffer.byteLength(head + body) > maxBytes && dropped < blocks.length) {
    dropped++;
    body = `(앞선 기록 ${dropped}건은 크기 제한으로 생략)\n\n` + blocks.slice(dropped).join("\n");
  }
  return head + body;
}

export function openItemArchive({ db, scope, call, secretaryBot, capture, enabled }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_item_archive(
    scope TEXT NOT NULL, item TEXT NOT NULL, item_number INTEGER NOT NULL, version INTEGER NOT NULL, source TEXT NOT NULL,
    PRIMARY KEY(scope,item)) STRICT;`);
  const archived = db.prepare("SELECT version FROM runtime_item_archive WHERE scope=? AND item=?");
  const record = db.prepare(`INSERT INTO runtime_item_archive VALUES(?,?,?,?,?)
    ON CONFLICT(scope,item) DO UPDATE SET version=excluded.version,source=excluded.source,item_number=excluded.item_number
    WHERE excluded.version>runtime_item_archive.version`);
  // 크기 초과처럼 같은 판본으로는 다시 해도 실패하는 Item은 판본이 바뀔 때까지 건너뛴다.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_item_archive_skipped(
    scope TEXT NOT NULL, item TEXT NOT NULL, item_number INTEGER NOT NULL, version INTEGER NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY(scope,item)) STRICT;`);
  const skippedVersion = db.prepare("SELECT version FROM runtime_item_archive_skipped WHERE scope=? AND item=?");
  const markSkipped = db.prepare(`INSERT INTO runtime_item_archive_skipped VALUES(?,?,?,?,?)
    ON CONFLICT(scope,item) DO UPDATE SET version=excluded.version,reason=excluded.reason,item_number=excluded.item_number`);
  const strikes = new Map();
  let nextSweep = 0;

  async function events(number) {
    const all = [];
    let after, first;
    for (let page = 0; page < eventPages; page++) {
      const reply = await call(["bot", "item", "show", String(number), ...(after ? ["--after", after] : []), ...local]);
      const view = reply?.ok && reply.result;
      if (!view || !Array.isArray(view.events) || view.item?.number !== number) return null;
      all.push(...view.events);
      if (!view.nextCursor || view.nextCursor === after) return { item: view.item, events: all };
      if (page === 0) first = view.item;
      after = view.nextCursor;
    }
    // 기록이 너무 길어 끝까지 읽을 수 없으면 같은 판본으로는 계속 실패한다.
    return { tooLong: true, item: first };
  }

  function skip(item, reason) {
    markSkipped.run(scope, item.uid, item.number, item.version, reason);
    console.error(`Closed Item ${item.number} was skipped for archiving: ${reason}`);
    return "unarchivable";
  }

  async function archiveItem(listed) {
    const read = await events(listed.number);
    const item = read?.item;
    if (read?.tooLong && item?.uid === listed.uid && item.version === listed.version && item.status === "done") return skip(item, "history_too_long");
    // 목록과 상세 사이에 다시 열렸거나 바뀌었으면 다음 확인으로 미룬다.
    if (!item || item.uid !== listed.uid || item.status !== "done" || item.version !== listed.version) return "skipped";
    const text = renderClosedItem(item, read.events);
    if (Buffer.byteLength(text) > maxBytes) return skip(item, "too_large");
    const result = await capture({
      goalId: "item-" + item.uid, revision: 1, kind: itemArchiveKind, checkpointId: "v" + item.version,
      files: [{ path: `item-${item.number}.md`, base64: Buffer.from(text).toString("base64") }],
    });
    if (result?.state !== "archived") return "held";
    record.run(scope, item.uid, item.number, item.version, result.sourceId);
    return "archived";
  }

  // 비서가 소유한 완료 Item만 본다. PM 배정 Item의 결과는 비서 Item 기록에 이미 모인다.
  async function sweep(now = Date.now()) {
    if (!enabled() || now < nextSweep) return { state: "idle" };
    nextSweep = now + sweepInterval;
    const bot = secretaryBot();
    if (!safeId.test(bot ?? "")) return { state: "idle" };
    let cursor, captured = 0;
    const outcome = { archived: 0, held: 0, unarchivable: 0, failed: 0 };
    for (let page = 0; page < pagesPerSweep && captured < capturesPerSweep; page++) {
      const reply = await call(["bot", "item", "list", "--bot", bot, "--status", "done", "--limit", "50",
        ...(cursor ? ["--cursor", cursor] : []), ...local]);
      if (!reply?.ok || reply.result?.botId !== bot || !Array.isArray(reply.result.items)) break;
      for (const listed of reply.result.items) {
        if (captured >= capturesPerSweep) break;
        if (listed?.owner?.botId !== bot || !safeId.test(listed.uid ?? "") || !validArchiveReference("item-" + listed.uid)
          || !Number.isSafeInteger(listed.number) || listed.number < 1 || !Number.isSafeInteger(listed.version)) continue;
        if ((archived.get(scope, listed.uid)?.version ?? 0) >= listed.version) continue;
        if ((skippedVersion.get(scope, listed.uid)?.version ?? 0) >= listed.version) continue;
        captured++;
        try {
          const state = await archiveItem(listed);
          if (state in outcome) outcome[state]++;
          // NAS가 닫혀 있으면 더 쌓지 않고 다음 확인 때 같은 바이트로 이어서 보관한다.
          if (state === "held") return { state: "held", ...outcome };
        } catch {
          // 한 Item의 예외는 NAS 중단과 구분한다. 그 Item만 넘기고 다음 Item을 계속 보관하며,
          // 같은 판본에서 반복되면 판본이 바뀔 때까지 건너뛴다.
          const key = listed.uid + ":" + listed.version;
          const count = (strikes.get(key) ?? 0) + 1;
          strikes.set(key, count);
          outcome.failed++;
          if (count >= maxStrikes) {
            markSkipped.run(scope, listed.uid, listed.number, listed.version, "repeated_error");
            outcome.unarchivable++;
          }
        }
      }
      cursor = reply.result.nextCursor;
      if (!cursor) break;
    }
    return { state: "checked", ...outcome };
  }

  return { sweep, skippedCount: () => db.prepare("SELECT count(*) AS count FROM runtime_item_archive_skipped WHERE scope=?").get(scope).count,
    archivedCount: () => db.prepare("SELECT count(*) AS count FROM runtime_item_archive WHERE scope=?").get(scope).count };
}
