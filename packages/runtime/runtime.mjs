// 양쪽 설치물이 같은 운영 원장과 보관·보고 흐름을 실행한다.
import { DatabaseSync } from "node:sqlite";
import { archiveReceiptMatches, buildArchiveManifest, sha256, validArchiveReference } from "../../contracts/archive-v1.mts";
import { GoalLedger } from "../../packages/core/goal-ledger.mts";
import { queryArchives } from "../../packages/library/archive-query.mts";
import { createOriginalViewer, sourceUrl } from "../../packages/viewer/original-viewer.mts";
import { localOrca } from "../../packages/orca-adapter/cli.mts";
import { recoverReportMail } from "../../packages/orca-adapter/report-mail.mts";
import { isAbsolute, join } from "node:path";

export function openRuntime(config, directory, dependencies = {}) {
  const { ownerId, projectId, libraryId, producerId, evaluatorId, origin } = config;
  if (![ownerId, projectId, libraryId, producerId, evaluatorId].every(validArchiveReference)
    || producerId === evaluatorId || new URL(origin).origin !== origin || !origin.startsWith("https://"))
    throw new Error("Invalid project identity or viewer origin");
  if (!/^run_[a-z0-9]+$/i.test(config.report?.runId ?? "") || !/^term_[a-z0-9_-]+$/i.test(config.report?.senderHandle ?? "")
    || (!dependencies.callOrca && !(typeof config.orcaExecutable === "string" && isAbsolute(config.orcaExecutable))))
    throw new Error("Invalid Orca report route or executable");
  const { archive, environment } = dependencies;
  if (environment !== "macos-native" && environment !== "windows-native") throw new Error("Unknown operational environment");
  if (!archive || archive.sink.ownerId !== ownerId) throw new Error("NAS binding unavailable");
  const path = join(directory, "runtime.sqlite");
  const ledger = new GoalLedger(path);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS runtime_editions(scope TEXT, goal TEXT, revision INTEGER, request TEXT NOT NULL,
      receipt TEXT, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,goal,revision)) STRICT;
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
    return m.files.map(({path:file}) => sourceUrl(origin,{sourceId:m.goalId,revision:m.revision,manifestSha256:m.manifestSha256,file}));
  }
  async function submit({goalId,revision,objective,requiredTestIds,files}) {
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
    db.prepare("INSERT INTO runtime_editions(scope,goal,revision,request) VALUES(?,?,?,?) ON CONFLICT DO NOTHING").run(scope,goalId,revision,serialized);
    const current=row(goalId,revision);
    if (current.request!==serialized || current.revoked) throw new Error("Revision changed or revoked");
    ledger.recordCandidate(producer,candidate,environment);
    const saved=await archive.capture(request,bytes);
    if (saved.state!=="verified") return saved;
    const indexedText = entries.filter(({ path, size }) => size <= 65_536 && /\.(?:txt|md|csv|json)$/iu.test(path))
      .map(({ path }) => [path, bytes.get(path).toString("utf8")]);
    db.exec("BEGIN IMMEDIATE");
    try {
      const update = db.prepare("UPDATE runtime_editions SET receipt=? WHERE scope=? AND goal=? AND revision=? AND revoked=0");
      if (update.run(JSON.stringify(saved.receipt), scope, goalId, revision).changes !== 1) {
        throw new Error("Revision was revoked");
      }
      db.prepare("INSERT INTO runtime_search_text VALUES(?,?,?,?) ON CONFLICT DO NOTHING")
        .run(scope, goalId, revision, JSON.stringify(indexedText));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return {state:"archived",candidate,links:links(request)};
  }
  async function search({libraryId: requestedLibrary, text}) {
    if (typeof text !== "string" || text.length > 256 || !text.trim() || requestedLibrary !== libraryId) {
      return { complete: false, results: [] };
    }
    let available = true;
    const observations = new Map();
    const current = (source) => {
      const record = edition(source.sourceId, source.revision);
      return record?.request.manifest.manifestSha256 === source.manifestSha256
        && archiveReceiptMatches(record.request, archive.sink, record.receipt) ? record : undefined;
    };
    const searchResult = await queryArchives({
      allowsLibrary: async (caller, library) => caller.principalId === producerId && library === libraryId,
      list: async () => {
        const indexed = [];
        const rows = db.prepare(`SELECT edition.goal, edition.revision, search.text_by_path
          FROM runtime_editions AS edition LEFT JOIN runtime_search_text AS search USING(scope,goal,revision)
          WHERE edition.scope=? AND edition.receipt IS NOT NULL AND edition.revoked=0
          ORDER BY edition.goal, edition.revision`).all(scope);
        for (const { goal, revision, text_by_path } of rows) {
          const record = edition(goal, revision);
          if (!record || !archiveReceiptMatches(record.request, archive.sink, record.receipt)) continue;
          const { manifest } = record.request;
          const textByPath = new Map(JSON.parse(text_by_path ?? "[]"));
          for (const file of manifest.files) {
            if (text_by_path === null && file.size <= 65_536 && /\.(?:txt|md|csv|json)$/iu.test(file.path)) available = false;
            const source = { sourceId: goal, revision, manifestSha256: manifest.manifestSha256, file: file.path };
            indexed.push({
              ownerId, projectId, libraryId, source, title: file.path, aliases: [],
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
    }, producer, { libraryId: requestedLibrary, text });
    return {
      complete: searchResult.complete && available,
      results: searchResult.results.filter(({ source }) => current(source)).map((record) => ({
        ...record, excerpt: record.excerpt.slice(0, 240), url: sourceUrl(origin, record.source),
      })),
    };
  }
  async function execute(role, action, input) {
    if (action==="submit" && role==="producer") return submit(input);
    if (action==="search" && role==="producer") return search(input);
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
  return {execute, close(){db.close();ledger.close();},
    revoke(goal,revision){return db.prepare("UPDATE runtime_editions SET revoked=1 WHERE scope=? AND goal=? AND revision=?").run(scope,goal,revision).changes;},
    viewer(authenticate){return createOriginalViewer({authenticate,resolve:async (_,loc)=>edition(loc.sourceId,loc.revision),
      allowsRead:async (actor,e)=>actor.ownerId===ownerId && actor.projectId===projectId && actor.principalId===producerId && Boolean(edition(e.sourceId,e.request.manifest.revision)),
      sourceArchive:()=>archive});}};
}
