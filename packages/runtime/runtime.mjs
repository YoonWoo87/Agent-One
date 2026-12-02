// 양쪽 설치물이 같은 운영 원장과 보관·보고 흐름을 실행한다.
import { DatabaseSync } from "node:sqlite";
import { archiveFilesMatch, archiveReceiptMatches, buildArchiveManifest, sha256, validArchiveReference } from "../../contracts/archive-v1.mts";
import { GoalLedger } from "../../packages/core/goal-ledger.mts";
import { ingestArchiveEvent } from "../../packages/library/archive-intake.mts";
import { queryArchives } from "../../packages/library/archive-query.mts";
import { checkpointPrefix, openCheckpoints } from "../../packages/library/checkpoints.mjs";
import { createOriginalViewer, sourceUrl } from "../../packages/viewer/original-viewer.mts";
import { localOrca } from "../../packages/orca-adapter/cli.mts";
import { recoverReportMail } from "../../packages/orca-adapter/report-mail.mts";
import { isAbsolute, join } from "node:path";

const indexableText = (path, size) => size <= 65_536 && /\.(?:txt|md|csv|json)$/iu.test(path);

export function openRuntime(config, directory, dependencies = {}) {
  const { ownerId, projectId, libraryId, producerId, evaluatorId, librarianId, origin } = config;
  if (![ownerId, projectId, libraryId, producerId, evaluatorId].every(validArchiveReference)
    || producerId === evaluatorId || new URL(origin).origin !== origin || !origin.startsWith("https://"))
    throw new Error("Invalid project identity or viewer origin");
  if (librarianId !== undefined && (!validArchiveReference(librarianId) || [producerId, evaluatorId].includes(librarianId))) {
    throw new Error("Librarian requires a distinct local bot identity");
  }
  if (!/^run_[a-z0-9]+$/i.test(config.report?.runId ?? "") || !/^term_[a-z0-9_-]+$/i.test(config.report?.senderHandle ?? "")
    || (!dependencies.callOrca && !(typeof config.orcaExecutable === "string" && isAbsolute(config.orcaExecutable))))
    throw new Error("Invalid Orca report route or executable");
  const { archive, environment, publicOriginal = (url) => url } = dependencies;
  const originalLink = (locator) => publicOriginal(sourceUrl(origin, locator));
  if (environment !== "macos-native" && environment !== "windows-native") throw new Error("Unknown operational environment");
  if (!archive || archive.sink.ownerId !== ownerId) throw new Error("NAS binding unavailable");
  const path = join(directory, "runtime.sqlite");
  const ledger = new GoalLedger(path);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS runtime_editions(scope TEXT, goal TEXT, revision INTEGER, request TEXT NOT NULL,
      receipt TEXT, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,goal,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_archive_events(scope TEXT, event_id TEXT, goal TEXT, revision INTEGER,
      producer TEXT NOT NULL, event TEXT NOT NULL, originals TEXT,
      PRIMARY KEY(scope,event_id), UNIQUE(scope,goal,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_search_text(scope TEXT, goal TEXT, revision INTEGER,
      text_by_path TEXT NOT NULL, PRIMARY KEY(scope,goal,revision)) STRICT;`);
  const scope = JSON.stringify([ownerId, projectId, libraryId]);
  const producer = { ownerId, projectId, principalId: producerId, permissions: ["manage","produce","read","accept"] };
  const evaluator = { ownerId, projectId, principalId: evaluatorId, permissions: ["evaluate","read"] };
  const row = (goal, revision) => db.prepare("SELECT * FROM runtime_editions WHERE scope=? AND goal=? AND revision=?").get(scope,goal,revision);
  const edition = (goal, revision) => {
    const record = row(goal, revision);
    if (!record?.receipt || record.revoked) return null;
    return { projectId, sourceId: goal, request: JSON.parse(record.request), receipt: JSON.parse(record.receipt) };
  };
  function links(request) {
    const m = request.manifest;
    return m.files.map(({path:file}) => originalLink({sourceId:m.goalId,revision:m.revision,manifestSha256:m.manifestSha256,file}));
  }
  function transaction(change) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = change();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const checkpoints = openCheckpoints({
    db, scope, ownerId, projectId, archive, transaction, indexableText,
    revokedEdition: (goal, revision) => Boolean(row(goal, revision)?.revoked),
  });
  const published = (sourceId, revision) => edition(sourceId, revision) ?? checkpoints.find(sourceId, revision);
  const librarian = librarianId ? { ownerId, projectId, principalId: librarianId } : undefined;
  const checkpointCapture = config.checkpointCapture === true;
  const eventFor = (goal, revision) => db.prepare(
    "SELECT producer,event FROM runtime_archive_events WHERE scope=? AND goal=? AND revision=?"
  ).get(scope, goal, revision);
  const clearOriginals = db.prepare(
    "UPDATE runtime_archive_events SET originals=NULL WHERE scope=? AND goal=? AND revision=?"
  );
  function pendingOriginals(eventId) {
    const pending = db.prepare("SELECT originals FROM runtime_archive_events WHERE scope=? AND event_id=?")
      .get(scope, eventId)?.originals;
    return typeof pending === "string"
      ? new Map(JSON.parse(pending).map(([path, base64]) => [path, Buffer.from(base64, "base64")])) : undefined;
  }
  async function replayArchive({goalId, revision}, submittedOriginals) {
    const queued = eventFor(goalId, revision);
    const current = row(goalId, revision);
    if (!queued || queued.producer !== producer.principalId || !current || current.revoked) {
      throw new Error("No authorized archive event");
    }
    const event = JSON.parse(queued.event);
    const {eventId, ownerId, candidateSha256} = event;
    const candidate = {ownerId, goalId, revision, candidateSha256};
    const request = JSON.parse(current.request);
    // This is also safe after a crash between enqueue and the initial Core candidate write.
    ledger.recordCandidate(producer, candidate, environment);
    const authorized = () => {
      const latest = row(goalId, revision);
      return latest && !latest.revoked && latest.request === current.request
        && ledger.isCurrentArchiveCandidate(producer, candidate);
    };
    const result = await ingestArchiveEvent({
      archive,
      authorizeMetadata: async () => authorized() ? "allow" : "deny",
      assess: async () => ({
        action: "AUTO_KEEP", policyVersion: "agent-one.intake.v1", reason: "Required candidate originals",
      }),
      async readApprovedOriginals() {
        if (!authorized()) throw new Error("Archive approval changed");
        const originals = pendingOriginals(eventId);
        if (!originals) throw new Error("Pending originals are unavailable");
        return originals;
      },
    }, producer, event, {
      candidate, sourceId: goalId, sourceKind: "worker-result", required: true, projectId,
    }, request);
    if (result.archive?.state !== "verified") {
      return {...(result.archive ?? {state:"held", reason:result.reason}), eventId};
    }
    const recorded = transaction(() => {
      if (!authorized()) return false;
      db.prepare("UPDATE runtime_editions SET receipt=? WHERE scope=? AND goal=? AND revision=?")
        .run(JSON.stringify(result.archive.receipt), scope, goalId, revision);
      const originals = submittedOriginals ?? pendingOriginals(eventId);
      if (originals && archiveFilesMatch(request.manifest, originals)) {
        const indexedText = request.manifest.files.filter(({ path, size }) => indexableText(path, size))
          .map(({ path }) => [path, originals.get(path).toString("utf8")]);
        db.prepare("INSERT INTO runtime_search_text VALUES(?,?,?,?) ON CONFLICT DO NOTHING")
          .run(scope, goalId, revision, JSON.stringify(indexedText));
      }
      clearOriginals.run(scope, goalId, revision);
      return true;
    });
    if (!recorded) return {state:"held", reason:"Archive approval changed", eventId};
    return {state:"archived", candidate, links:links(request), eventId};
  }
  async function submit({goalId,revision,objective,requiredTestIds,files}) {
    if (typeof goalId === "string" && goalId.startsWith(checkpointPrefix)) throw new Error("Reserved checkpoint identity");
    if (!Array.isArray(files) || files.length === 0 || !Array.isArray(requiredTestIds) || !requiredTestIds.length)
      throw new Error("Files and required test IDs are required");
    const bytes = new Map();
    for (const {path,base64} of files) {
      if (typeof base64 !== "string") throw new Error("Expected base64 file");
      const content = Buffer.from(base64,"base64");
      if (content.toString("base64") !== base64 || bytes.has(path.normalize("NFC"))) throw new Error("Invalid file");
      bytes.set(path.normalize("NFC"),content);
    }
    const entries = [...bytes].map(([path,data]) => ({path,size:data.length,sha256:sha256(data)}))
      .sort((a,b) => a.path < b.path ? -1 : 1);
    const candidateSha256 = sha256(Buffer.from(JSON.stringify(entries)));
    const candidate = {ownerId,goalId,revision,candidateSha256};
    const idempotencyKey = sha256(Buffer.from(JSON.stringify([scope,goalId,revision])));
    const request = {manifest:buildArchiveManifest({...candidate,idempotencyKey,files:entries}),requestRef:idempotencyKey};
    const serialized = JSON.stringify(request);
    ledger.recordGoal(producer,{ownerId,goalId,revision,objective,requiredTestIds,archiveRequired:true},revision-1);
    const event = {...candidate, eventId:idempotencyKey, kind:"archive.requested"};
    transaction(() => {
      db.prepare("INSERT INTO runtime_editions(scope,goal,revision,request) VALUES(?,?,?,?) ON CONFLICT DO NOTHING")
        .run(scope, goalId, revision, serialized);
      const current = row(goalId, revision);
      if (current.request !== serialized || current.revoked) throw new Error("Revision changed or revoked");
      // Existing installations seed the event on identical resubmission; verified bytes stay on NAS.
      const originals = current.receipt ? null
        : JSON.stringify([...bytes].map(([path, data]) => [path, data.toString("base64")]));
      db.prepare(`INSERT INTO runtime_archive_events(scope,event_id,goal,revision,producer,event,originals)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(scope, idempotencyKey, goalId, revision, producer.principalId, JSON.stringify(event), originals);
    });
    return replayArchive({goalId, revision}, bytes);
  }
  async function search(caller, {libraryId: requestedLibrary, text}) {
    if (typeof text !== "string" || text.length > 256 || !text.trim() || requestedLibrary !== libraryId) {
      return { complete: false, results: [] };
    }
    let available = true;
    const observations = new Map();
    const current = (source) => {
      const record = published(source.sourceId, source.revision);
      return record?.request.manifest.manifestSha256 === source.manifestSha256
        && archiveReceiptMatches(record.request, archive.sink, record.receipt) ? record : undefined;
    };
    const searchResult = await queryArchives({
      allowsLibrary: async (actor, library) => [producerId, librarianId].includes(actor.principalId) && library === libraryId,
      list: async () => {
        const indexed = [];
        const rows = db.prepare(`SELECT edition.goal, edition.revision, search.text_by_path
          FROM runtime_editions AS edition LEFT JOIN runtime_search_text AS search USING(scope,goal,revision)
          WHERE edition.scope=? AND edition.receipt IS NOT NULL AND edition.revoked=0
          ORDER BY edition.goal, edition.revision`).all(scope);
        rows.push(...checkpoints.rows());
        for (const { goal, revision, text_by_path } of rows) {
          const record = published(goal, revision);
          if (!record || !archiveReceiptMatches(record.request, archive.sink, record.receipt)) continue;
          const { manifest } = record.request;
          const textByPath = new Map(JSON.parse(text_by_path ?? "[]"));
          for (const file of manifest.files) {
            if (text_by_path === null && indexableText(file.path, file.size)) available = false;
            const source = { sourceId: goal, revision, manifestSha256: manifest.manifestSha256, file: file.path };
            indexed.push({
              ownerId, projectId, libraryId, source, title: file.path,
              aliases: record.checkpoint ? [record.checkpoint.goalId, record.checkpoint.kind] : [],
              excerpt: textByPath.get(file.path) ?? "", capturedAt: null, representation: "original",
            });
          }
        }
        return indexed;
      },
      allowsRecord: async (_, record) => {
        const registered = current(record.source);
        if (!registered) return false;
        const key = registered.request.requestRef;
        if (!observations.has(key)) observations.set(key, await archive.lookup(registered.request));
        const observed = observations.get(key);
        if (observed.state === "verified" && observed.receipt.receiptRef === registered.receipt.receiptRef) {
          return Boolean(current(record.source));
        }
        if (current(record.source)) available = false;
        return false;
      },
    }, caller, { libraryId: requestedLibrary, text });
    const results = [];
    for (const record of searchResult.results) {
      const verified = current(record.source);
      if (verified) results.push({
        ...record, excerpt: record.excerpt.slice(0, 240), url: originalLink(record.source),
        ...(verified.checkpoint ? { checkpoint: verified.checkpoint } : {}),
      });
    }
    return {
      complete: searchResult.complete && available,
      results,
    };
  }
  async function readLibraryOriginal({ libraryId: requestedLibrary, sourceId, revision, manifestSha256, file }) {
    const reject = () => { throw new Error("No authorized library original"); };
    if (requestedLibrary !== libraryId) return reject();
    const record = published(sourceId, revision);
    const metadata = record?.request.manifest.files.find((entry) => entry.path === file);
    if (!metadata || record.request.manifest.manifestSha256 !== manifestSha256
      || !archiveReceiptMatches(record.request, archive.sink, record.receipt)) return reject();
    const url = originalLink({ sourceId, revision, manifestSha256, file });
    const text = indexableText(file, metadata.size);
    const bytes = text ? await archive.readOriginal(record.request, record.receipt, file) : undefined;
    const observed = text ? undefined : await archive.lookup(record.request);
    const current = published(sourceId, revision);
    if (current?.receipt.receiptRef !== record.receipt.receiptRef
      || current.request.manifest.manifestSha256 !== manifestSha256) return reject();
    if (!text) {
      if (observed.state !== "verified" || observed.receipt.receiptRef !== record.receipt.receiptRef) return reject();
      return { state: "link_only", url };
    }
    if (!bytes) return reject();
    return { state: "available", text: Buffer.from(bytes).toString("utf8"), url };
  }
  async function execute(role, action, input) {
    if (role === "librarian") {
      if (librarian && action === "search") return search(librarian, input);
      if (librarian && action === "read_original") return readLibraryOriginal(input);
      throw new Error("Action unavailable to the read-only librarian");
    }
    if (action==="submit" && role==="producer") return submit(input);
    if (action==="replay_archive" && role==="producer") return replayArchive(input);
    if (action==="search" && role==="producer") return search(producer, input);
    if (checkpointCapture && role === "producer" && action === "checkpoint") return checkpoints.capture(input);
    if (checkpointCapture && role === "producer" && action === "replay_checkpoint") return checkpoints.replay(input);
    const current=edition(input.goalId,input.revision);
    if (!current) throw new Error("No available edition");
    const {goalId,revision,candidateSha256}=current.request.manifest;
    const candidate={goalId,revision,candidateSha256,ownerId};
    if (action==="inspect" && role==="evaluator") {
      const bytes=await archive.readOriginal(current.request,current.receipt,input.file);
      if (!bytes) throw new Error("Original unavailable");
      return {candidate,manifest:current.request.manifest,file:input.file,base64:Buffer.from(bytes).toString("base64")};
    }
    if (input.candidateSha256!==candidateSha256) throw new Error("Candidate mismatch");
    if (action==="evidence" && ["producer","evaluator"].includes(role)) {
      const actor=role==="producer"?producer:evaluator;
      ledger.recordEvidence(actor,{...candidate,id:input.id,testId:input.testId,submittedBy:actor.principalId,
        environment,verdict:input.verdict,expected:input.expected,observed:input.observed,sourceRef:input.sourceRef});
      if (checkpointCapture && ["PASS", "FAIL"].includes(input.verdict)) {
        const checkpointId = sha256(Buffer.from(JSON.stringify([actor.principalId, input.id])));
        const summary = Buffer.from(JSON.stringify({ testId: input.testId, verdict: input.verdict, candidateSha256 }));
        const checkpoint = { goalId, revision, kind: "test_finished", checkpointId };
        try {
          const receipt = await checkpoints.capture({
            ...checkpoint, files: [{ path: `test-${checkpointId.slice(0, 12)}.json`, base64: summary.toString("base64") }],
          });
          return { state: "recorded", checkpoint: { ...checkpoint, ...receipt } };
        } catch {
          return { state: "recorded", checkpoint: { ...checkpoint, state: "unproven" } };
        }
      }
      return {state:"recorded"};
    }
    if (action==="ot" && role==="evaluator") {
      ledger.recordOt(evaluator,{...candidate,evaluatorId,verdict:input.verdict,evidenceIds:input.evidenceIds});
      return {state:"recorded"};
    }
    if (action==="finish" && role==="producer") {
      if (!ledger.readReport(producer,candidate)) ledger.recordDefectReview(producer,candidate,input.unresolved);
      const decision=await ledger.evaluate(producer,candidate,{...current,port:archive});
      if (decision.state!=="accepted") return decision;
      const report=await recoverReportMail(ledger,producer,candidate,{...config.report,ownerId,projectId},
        dependencies.callOrca ?? localOrca(config.orcaExecutable));
      return {decision,report,links:links(current.request)};
    }
    throw new Error("Action unavailable to this role");
  }
  return {execute, checkpointCapture, hasLibrarian: Boolean(librarian), close(){db.close();ledger.close();},
    revoke(goal, revision) {
      return transaction(() => {
        const result = db.prepare("UPDATE runtime_editions SET revoked=1 WHERE scope=? AND goal=? AND revision=?")
          .run(scope, goal, revision);
        clearOriginals.run(scope, goal, revision);
        db.prepare("DELETE FROM runtime_search_text WHERE scope=? AND goal=? AND revision=?")
          .run(scope, goal, revision);
        return result.changes + checkpoints.revoke(goal, revision);
      });
    },
    viewer(authenticate){return createOriginalViewer({authenticate,resolve:async (_,loc)=>published(loc.sourceId,loc.revision),
      allowsRead:async (actor,e)=>actor.ownerId===ownerId && actor.projectId===projectId && actor.principalId===producerId && Boolean(published(e.sourceId,e.request.manifest.revision)),
      sourceArchive:()=>archive});}};
}
