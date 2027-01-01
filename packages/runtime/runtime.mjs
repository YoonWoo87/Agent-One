// 양쪽 설치물이 같은 운영 원장과 보관·보고 흐름을 실행한다.
import { openAssignments } from "./assignments.mjs";
import { openItemProgress } from "./item-progress.mjs";
import { openNasDeployment } from "./nas-deployment.mjs";
import { openNasScript } from "./nas-script.mjs";
import { openWorkCapacity, readPc } from "./work-capacity.mjs";
import { activeDrain } from "./update-drain.mjs";
import { watchRegisteredItemReplies } from "./registered-item-replies.mjs";
import { mergeProjectBrief, readProjectBrief, updateProjectProgress } from "./project-session.mjs";
import { openLibraryWiki } from "./library-wiki.mjs";
import { openItemArchive } from "./item-archive.mjs";
import { openUsageMeter } from "./usage-meter.mjs";
import { openLibraryCuration } from "./library-curation.mjs";
import { screenNext } from "./release-bundle.mjs";
import { openDecisionDigest } from "./decision-digest.mjs";
import { openWorkNotes } from "./work-notes.mjs";
import { openSharedMemory } from "./shared-memory.mjs";
import { openImprovementCycle } from "./improvement-cycle.mjs";
import { openIssueBoard } from "./issue-board.mjs";
import { ExperienceLedger } from "../core/experience-ledger.mts";
import { DatabaseSync } from "node:sqlite";
import { archiveFilesMatch, archiveReceiptMatches, buildArchiveManifest, sha256, validArchiveReference } from "../../contracts/archive-v1.mts";
import { hasDocumentedOtCitations, requiredTestResults } from "../core/assessment.mts";
import { GoalLedger, goalBaselineValue } from "../../packages/core/goal-ledger.mts";
import { ingestArchiveEvent } from "../../packages/library/archive-intake.mts";
import { queryArchives } from "../../packages/library/archive-query.mts";
import { checkpointPrefix, openCheckpoints } from "../../packages/library/checkpoints.mjs";
import { itemBoardPage } from "./item-board.mjs";
import { createOriginalViewer, sourceUrl } from "../../packages/viewer/original-viewer.mts";
import { compatibleOrca } from "../../packages/orca-adapter/cli.mts";
import { recoverNativeChatReport, recoverReportMail } from "../../packages/orca-adapter/report-mail.mts";
import { isAbsolute, join } from "node:path";

const indexableText = (path, size) => size <= 65_536 && /\.(?:txt|md|csv|json)$/iu.test(path);
const finishBlockers = {
  "formal-pm":"정식 PM 배정 및 검증된 회신 미확인",
  "role-outputs":"필수 역할 산출물 미확인",
  "evidence":"필수 시험 근거 미충족",
  "independent-ot":"독립 검수 판정 미충족",
  "required-archive":"필수 NAS 보관 미확인",
  "blocking-defects":"해결할 결함 또는 재시험이 남아 있음",
};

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
  const { archive, environment, publicOriginal = (url) => url, libraryPaused = () => false } = dependencies;
  const originalLink = (locator) => publicOriginal(sourceUrl(origin, locator));
  if (environment !== "macos-native" && environment !== "windows-native") throw new Error("Unknown operational environment");
  if (!archive || archive.sink.ownerId !== ownerId) throw new Error("NAS binding unavailable");
  const path = join(directory, "runtime.sqlite");
  const db = new DatabaseSync(path);
  const ledger = new GoalLedger(db);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS runtime_editions(scope TEXT, goal TEXT, revision INTEGER, request TEXT NOT NULL,
      receipt TEXT, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,goal,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_archive_events(scope TEXT, event_id TEXT, goal TEXT, revision INTEGER,
      producer TEXT NOT NULL, event TEXT NOT NULL, originals TEXT,
      PRIMARY KEY(scope,event_id), UNIQUE(scope,goal,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_origin(scope TEXT, goal TEXT, revision INTEGER, bot TEXT, chat TEXT,
      PRIMARY KEY(scope,goal,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_history(scope TEXT, goal TEXT, revision INTEGER, manifest TEXT,
      request TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(scope,goal,revision,manifest)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_search_text(scope TEXT, goal TEXT, revision INTEGER,
      text_by_path TEXT NOT NULL, PRIMARY KEY(scope,goal,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_ot_evidence(scope TEXT, goal TEXT, revision INTEGER, candidate TEXT, assignment TEXT, evidence TEXT,
      PRIMARY KEY(scope,goal,revision,candidate,assignment,evidence)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_ot_verdict(scope TEXT, goal TEXT, revision INTEGER, candidate TEXT, assignment TEXT, value TEXT NOT NULL,
      PRIMARY KEY(scope,goal,revision,candidate,assignment)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_formal_completion(scope TEXT, goal TEXT, revision INTEGER, candidate TEXT, value TEXT NOT NULL,
      PRIMARY KEY(scope,goal,revision,candidate)) STRICT;`);
  const scope = JSON.stringify([ownerId, projectId, libraryId]);
  const producer = { ownerId, projectId, principalId: producerId, permissions: ["manage","produce","read","accept"] };
  const evaluator = { ownerId, projectId, principalId: evaluatorId, permissions: ["evaluate","read"] };
  const callOrca = dependencies.callOrca ?? compatibleOrca(config.orcaExecutable);
  const nativeSession = dependencies.callOrca ? dependencies.nativeSession : process.env.ORCA_AGENT_SESSION_ID?.trim();
  const nasDeployment = openNasDeployment({dir:directory,db,scope,orca:callOrca,nativeSession,
    trialStatus:dependencies.readProtectedTrial,send:dependencies.sendWake});
  const nasScript = openNasScript({dir:directory,db,scope,orca:callOrca,nativeSession,queue:nasDeployment,recordDecision:decision=>decisionDigest.record(decision),
    ...(dependencies.runNasScript ? {runScript:dependencies.runNasScript} : {})});
  const terminalHandle = dependencies.callOrca ? dependencies.terminalHandle : process.env.ORCA_TERMINAL_HANDLE?.trim();
  const briefDirectory = config.projectBriefDirectory ?? directory;
  const workNotes = openWorkNotes({db,scope});
  const originFor = (goalId, revision) => db.prepare("SELECT bot AS botId, chat AS chatId FROM runtime_origin WHERE scope=? AND goal=? AND revision=?")
    .get(scope, goalId, revision);
  const latestGoal = goalId => db.prepare("SELECT revision,value FROM core_goal WHERE owner=? AND project=? AND goal=? ORDER BY revision DESC LIMIT 1")
    .get(ownerId,projectId,goalId);
  const writeProgress = progress => updateProjectProgress(briefDirectory,ownerId,projectId,
    {...progress,projectRef:workNotes.canonical(items.formalProjectFor(progress.goalId))});
  const experiences = new ExperienceLedger(path,ledger);
  const sharedMemory = openSharedMemory({db,scope,projectNames:workNotes.names,wiki:()=>librarian && archive.wiki && !libraryPaused()
    ? {list:async()=>(await wikiFor().list({libraryId})).files,read:path=>wikiFor().read({libraryId,path})} : undefined});
  const assignments = openAssignments({db, config, scope, producer, experiences, call:callOrca, originFor,sendWake:dependencies.sendWake,
    projectRefFor:goalId=>items.formalProjectFor(goalId),beforeAssignmentSend:(input,options)=>items.verifyRepairSend(input,options),
    nativeSession,terminalHandle,briefDirectory,hasDocumentedOtEvidence,transaction,memoryFor:sharedMemory.forAssignment,notesFor:workNotes.forAssignment,projectNames:workNotes.names,libraryChat:()=>libraryCuration.askAddress()});
  // While a new release waits to be installed, new assignments and wakes are held so the bots can stop at a checkpoint.
  const updatePending = dependencies.updatePending ?? (() => activeDrain(directory));
  const capacity = openWorkCapacity({db, orca:callOrca, send:dependencies.sendWake, paused:updatePending,
    releasing:(goalScope,goalId)=>items.releasingGoal(goalScope,goalId),
    requested:(goalScope,goalId)=>goalScope===scope && items.requests.linked(items.itemOfGoal(goalScope,goalId) ?? ""), itemOf:(goalScope,goalId)=>items.itemOfGoal(goalScope,goalId), pc:dependencies.readPc ?? readPc});
  // Holds a new assignment while the shared subscription already runs the limit, and records who to wake.
  const admission = input => ({scope,goalId:input.goalId,revision:input.revision,assignmentId:input.assignmentId,
    tier:input.tier,role:input.role,chat:originFor(input.goalId,input.revision)?.chatId ?? nativeSession});
  const admitAssignment = input => capacity.admit(admission(input));
  // 배정을 기록한 뒤의 실패는 같은 배정 ID의 회수가 이어받는다. 기록하기 전에 Orca 응답이 끊긴 배정만 다시 보내게 한다.
  const sendAssignment = async (input,evidence) => {
    const result=await assignments.assign(input,evidence).catch(error => {
      if (error?.message!=="Orca request timed out" || assignments.recorded(input)) throw error;
      return capacity.resendLater(admission(input));
    });
    await items.noteAssignmentSent(input.goalId,result);
    return result;
  };
  const issueBoard = openIssueBoard({db,scope,chat:nativeSession});
  const improvement = openImprovementCycle({db,scope,wayProposals:issueBoard.wayProposals,settleProposals:issueBoard.settleProposals});
  // 비서가 묻지 않고 정한 것을 하루 한 번 소식 대화로 요약한다.
  const decisionDigest = openDecisionDigest({db, scope, call:callOrca, ...(dependencies.sendItemRecovery && {send:dependencies.sendItemRecovery}),
    timeReport:(since,now)=>items.timeReport(since,now),issueReport:issueBoard.report,memoryReport:sharedMemory.report,cycleReport:improvement.report,
    secretaryBot:()=>{ try { return assignments.binding("secretary").botId; } catch { return undefined; } }});
  const items = openItemProgress({db,scope,call:callOrca,nativeSession,secretary:()=>assignments.binding("secretary"),recordDecision:decisionDigest.record,canonicalProject:workNotes.canonical,reviewOperationAsk:nasScript.reviewAsk,
    transaction,latestGoal,formalGoal,legacyItemCompletions:config.legacyItemCompletions,
    sendRecovery:dependencies.sendItemRecovery,chatStopped:dependencies.chatStopped,assignRepair:assignments.assign,checkPurpose:assignments.checkPurpose,observeRepair:assignments.observeRepair,
    pendingAssignments:assignments.pendingAssignments,observePending:assignments.observePending,
    unfinishedAssignments:assignments.unfinishedDetails,
    // 목표가 새 판본으로 바뀐 뒤에는 예전 판본이 기다리던 자리가 이 Item을 붙잡지 않게 최신 판본만 본다.
    capacityWaits:(goals,chat)=>capacity.waitingFor({scope,goals:goals.filter(({goal,revision})=>latestGoal(goal)?.revision===revision),chat}),
    observeProtectedWait:nasDeployment.observeWait,
    nasQueued:nasDeployment.queuedFor,
    canContinueRepair:assignments.canContinue,linkUndelivered:assignments.linkUndelivered,linkedBlockedOt:assignments.linkedBlockedOt,
    recoverSettledHandoff:assignments.recoverSettledHandoff,
    resumeStoppedTask:assignments.resumeStoppedTask,
    recoverPreparedTask:assignments.recoverPreparedTask,
    currentRecoveryCandidate({goalId,revision,candidateSha256}) {
      const current=edition(goalId,revision);
      const candidate={goalId,revision,candidateSha256,ownerId};
      return current?.request.manifest.candidateSha256===candidateSha256 &&
        archiveReceiptMatches(current.request,archive.sink,current.receipt) &&
        ledger.isCurrentArchiveCandidate(producer,candidate) && !ledger.readReport(producer,candidate);
    },
    repairRoute({goalId,revision,role,skill,chatId,botId}) {
      const origin=originFor(goalId,revision);
      if (origin?.chatId!==chatId || origin.botId!==botId || ["secretary","technical_research"].includes(role)) return false;
      try { return Object.hasOwn(assignments.binding(role).skills ?? {},skill); } catch { return false; }
    }});
  const row = (goal, revision) => db.prepare("SELECT * FROM runtime_editions WHERE scope=? AND goal=? AND revision=?").get(scope,goal,revision);
  const edition = (goal, revision, manifest) => {
    let record = row(goal, revision);
    if (!record || record.revoked) return null;
    if (manifest && JSON.parse(record.request).manifest.manifestSha256 !== manifest) {
      record = db.prepare("SELECT request,receipt FROM runtime_history WHERE scope=? AND goal=? AND revision=? AND manifest=?")
        .get(scope,goal,revision,manifest);
    }
    if (!record?.receipt) return null;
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
  const candidateKey=({goalId,revision,candidateSha256})=>[scope,goalId,revision,candidateSha256];
  function formalProofFor(candidate) {
    const record=db.prepare("SELECT value FROM runtime_formal_completion WHERE scope=? AND goal=? AND revision=? AND candidate=?")
      .get(...candidateKey(candidate));
    return record ? JSON.parse(record.value) : null;
  }
  function currentOt(candidate,assignment) {
    if (row(candidate.goalId,candidate.revision)?.revoked || !assignments.hasOtAssignment(candidate,assignment))
      throw Error("OT assignment is stale");
  }
  const evidenceByCandidate=db.prepare(`SELECT e.value FROM core_evidence e JOIN core_candidate c ON e.candidate=c.sequence
    WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=? AND c.hash=?`);
  function hasDocumentedOtEvidence(verdict) {
    const evidence=evidenceByCandidate.all(ownerId,projectId,verdict.goalId,verdict.revision,verdict.candidateSha256)
      .map(({value})=>JSON.parse(value));
    return hasDocumentedOtCitations(verdict,evidence);
  }
  function registeredOt(candidate) {
    const verdicts=db.prepare(`SELECT assignment,value FROM runtime_ot_verdict WHERE scope=? AND goal=? AND revision=? AND candidate=?
      ORDER BY assignment`).all(...candidateKey(candidate))
      .filter(({assignment})=>assignments.hasOtAssignment(candidate,assignment))
      .map(({assignment,value})=>({assignment,verdict:JSON.parse(value)}));
    if (verdicts.some(({verdict})=>verdict.verdict!=="PASS")) return;
    for (const {assignment,verdict} of verdicts) {
      if (!hasDocumentedOtEvidence(verdict)) continue;
      const proof=assignments.otProof(candidate,assignment,verdict);
      if (proof) return {verdict,proof};
    }
  }
  function proposeRevision({goalId,revision,objective,requiredTestIds}) {
    const prior=latestGoal(goalId);
    if (!prior || revision!==prior.revision+1) throw Error("Propose the next revision of the current baseline");
    if (row(goalId,prior.revision)?.revoked) throw Error("The original goal edition was revoked");
    const route=items.revisionRoute(goalId,originFor(goalId,prior.revision));
    const previous=JSON.parse(prior.value);
    const proposed=JSON.parse(goalBaselineValue({ownerId,goalId,revision,objective,requiredTestIds,archiveRequired:true}));
    const digest=sha256(Buffer.from(JSON.stringify(["goal-revision-v1",scope,route,previous,proposed])));
    const confirmation=JSON.stringify({decision:"approve_goal_revision",digest});
    return {route,previous,proposed,digest,confirmation};
  }
  const storedRevision=db.prepare("SELECT receipt FROM core_goal_revision_receipt WHERE owner=? AND project=? AND goal=? AND revision=?");
  async function registerChatBaseline(goal,origin,eventId) {
    if (eventId===undefined) return registerGoal(goal,origin);
    const previous=latestGoal(goal.goalId);
    if (previous?.revision===goal.revision) {
      const saved=storedRevision.get(ownerId,projectId,goal.goalId,goal.revision);
      const receipt=saved && JSON.parse(saved.receipt);
      if (!receipt || receipt.eventId!==eventId || receipt.chatId!==origin.chatId || receipt.botId!==origin.botId)
        throw Error("Approval receipt does not match the stored revision");
      return registerGoal(goal,origin);
    }
    const proposal=proposeRevision(goal);
    const version=await items.verifyRevisionEvent(proposal.route,eventId,proposal.confirmation);
    return registerGoal(goal,origin,{proposal,eventId,version});
  }
  function registerGoal({goalId,revision,objective,requiredTestIds}, originChat, authorization) {
    transaction(()=>{
      items.requireBoundGoalOrigin(goalId,originChat);
      if (revision!==latestGoal(goalId)?.revision) items.requireGoalOpenForChange(goalId);
      if (originChat) {
        const prior=originFor(goalId,revision);
        if (prior && (prior.botId!==originChat.botId || prior.chatId!==originChat.chatId)) throw Error("Origin changed");
        if (!prior && row(goalId,revision)) throw Error("Bind origin before submitting results");
      }
      if (authorization) {
        const {proposal,eventId,version}=authorization;
        const current=latestGoal(goalId);
        if (current?.revision===revision) {
          const saved=storedRevision.get(ownerId,projectId,goalId,revision);
          const receipt=saved && JSON.parse(saved.receipt);
          if (receipt?.eventId!==eventId || receipt.digest!==proposal.digest)
            throw Error("A different owner decision already committed the revision");
        } else {
          const fresh=proposeRevision({goalId,revision,objective,requiredTestIds});
          if (fresh.digest!==proposal.digest) throw Error("The revision proposal changed");
          const receipt={...fresh.route,eventId,itemVersion:version,digest:fresh.digest};
          db.prepare("INSERT INTO core_goal_revision_receipt VALUES(?,?,?,?,?,?,?)")
            .run(ownerId,projectId,goalId,revision,current.value,JSON.stringify(fresh.proposed),JSON.stringify(receipt));
        }
      }
      ledger.recordGoal(producer,{ownerId,goalId,revision,objective,requiredTestIds,archiveRequired:true},revision-1);
      if (originChat) db.prepare("INSERT INTO runtime_origin VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING")
        .run(scope,goalId,revision,originChat.botId,originChat.chatId);
    });
    const result={goalId,revision,state:"registered",...(originChat && {chatId:originChat.chatId})};
    try {
      writeProgress({goalId,revision,initial:true,summary:objective,next:"승인된 역할에 과제를 배정하고 필수 시험의 근거를 기록합니다.",
        evidence:"목표 원장 판본 "+revision});
      return result;
    } catch {
      return {...result,projectProgress:"unavailable"};
    }
  }
  function formalGoal(goalId,botId,chatId) {
    const revision=latestGoal(goalId)?.revision;
    if (!revision) return {reason:"goal_unregistered"};
    const origin=originFor(goalId,revision);
    if (origin?.botId!==botId || origin.chatId!==chatId) return {revision,reason:"goal_origin_changed"};
    const current=edition(goalId,revision);
    if (!current || !archiveReceiptMatches(current.request,archive.sink,current.receipt))
      return {revision,reason:"candidate_archive_unverified"};
    const {candidateSha256}=current.request.manifest;
    const candidate={ownerId,goalId,revision,candidateSha256};
    if (!ledger.isCurrentArchiveCandidate(producer,candidate)) return {revision,reason:"candidate_changed"};
    const accepted=ledger.readReport(producer,candidate)?.report;
    if (!accepted) return {revision,reason:"goal_unaccepted"};
    const proof=formalProofFor(candidate);
    if (proof?.candidateSha256!==candidateSha256 || !proof.pm?.assignmentId
      || !proof.ot?.assignmentId || proof.ot.verdict!=="PASS" || !proof.ot.evidenceIds?.length)
      return {revision,reason:"formal_role_proof_missing"};
    const receipt=db.prepare(`SELECT r.receipt FROM core_report_outbox r JOIN core_candidate c ON c.sequence=r.candidate
      WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=? AND c.hash=? AND r.state='verified' AND r.route=?`)
      .get(ownerId,projectId,goalId,revision,candidateSha256,JSON.stringify(["orca_session_id:"+chatId,"assistant-reply"]));
    if (!receipt?.receipt?.startsWith("chat:"+chatId+":") || !/^[a-f0-9]{64}$/u.test(receipt.receipt.split(":").at(-1)))
      return {revision,reason:"official_report_unverified"};
    return {revision,candidateSha256,acceptanceRef:accepted.acceptanceRef,reportReceipt:receipt.receipt,
      projectRef:proof.projectRef,pmRole:proof.pm.role,pmAssignmentId:proof.pm.assignmentId,otAssignmentId:proof.ot.assignmentId};
  }
  function recordFinishProgress(candidate, blocker) {
    const {goalId,revision,candidateSha256}=candidate;
    try {
      transaction(()=>{
        const latest=latestGoal(goalId);
        const current=row(goalId,revision);
        if (latest?.revision!==revision || !current?.receipt || current.revoked
          || JSON.parse(current.request).manifest.candidateSha256!==candidateSha256) return;
        const report=ledger.readReport(producer,candidate)?.report;
        const confirmed=report && ledger.reportDeliveryState(producer,candidate)==="verified";
        if (!confirmed && (report || !Object.hasOwn(finishBlockers,blocker))) return;
        const status=confirmed ? "공식 수락 및 보고 확인" : "수락 보류 · "+finishBlockers[blocker];
        writeProgress({goalId,revision,status,summary:JSON.parse(latest.value).objective,
          next:confirmed ? "필요하면 보관 원본과 공식 보고를 확인합니다." : "보류 사유를 확인하고 해당 근거를 보완합니다.",
          evidence:"후보 "+candidateSha256});
      });
      return {};
    } catch {
      return {projectProgress:"unavailable"};
    }
  }

  function recordRevocationProgress(goalId, revision, objective) {
    return writeProgress({goalId,revision,existingOnly:true,status:"보관 원본 접근 철회 · 공식 완료 근거 확인 필요",summary:objective,
      next:"접근 권한과 공식 완료에 필요한 근거를 다시 확인합니다.",evidence:"보관 원장 판본 "+revision});
  }
  const checkpoints = openCheckpoints({
    db, scope, ownerId, projectId, archive, transaction, indexableText,
    revokedEdition: (goal, revision) => Boolean(row(goal, revision)?.revoked),
  });
  const published = (sourceId, revision, manifest) => {
    const record = edition(sourceId, revision, manifest) ?? checkpoints.find(sourceId, revision);
    return !manifest || record?.request.manifest.manifestSha256 === manifest ? record : null;
  };
  const librarian = librarianId ? { ownerId, projectId, principalId: librarianId } : undefined;
  let libraryWiki;
  // Opened on first use so an unusual project ID cannot block the rest of the runtime.
  const wikiFor = () => libraryWiki ??= openLibraryWiki({
    wiki: archive.wiki, ownerId, projectId, libraryId, origin,
    verifySource: ({ sourceId, revision, manifestSha256, file }) => {
      const record = published(sourceId, revision, manifestSha256);
      return Boolean(record && record.request.manifest.manifestSha256 === manifestSha256
        && record.request.manifest.files.some((entry) => entry.path === file)
        && archiveReceiptMatches(record.request, archive.sink, record.receipt));
    },
  });
  // 중간·종료 보관은 기본으로 켠다. 소유자가 설정에 false를 적은 경우만 끈다.
  const checkpointCapture = config.checkpointCapture !== false;
  const itemArchive = openItemArchive({db, scope, call:callOrca, capture:input=>checkpoints.capture(input),
    enabled:()=>checkpointCapture && !libraryPaused(),secretaryBot:()=>{ try { return assignments.binding("secretary").botId; } catch { return undefined; } }});
  // 배정 대화의 실제 토큰·시간을 공급자 기록 파일에서 읽는다. 모델을 부르지 않는다.
  const usageMeter = openUsageMeter({db, scope, ...(dependencies.callOrca && {files:dependencies.transcriptFiles ?? (()=>[])})});
  // 공식 수락이 드물어도 닫힌 Item과 체크포인트가 위키에 들어가도록 하루 한 번 도서관봇에게 정리를 맡긴다.
  const libraryCuration = openLibraryCuration({db, scope, call:callOrca, ...(dependencies.sendItemRecovery && {send:dependencies.sendItemRecovery}),
    enabled:()=>checkpointCapture && !libraryPaused() && Boolean(librarian && archive.wiki),lessonsFor:sharedMemory.forCuration,cardsFor:workNotes.forCuration,
    librarianBot:()=>{ try { const wiki=assignments.binding("wiki"); return Object.keys(wiki.skills ?? {}).includes("library-wiki") ? wiki.botId : undefined; } catch { return undefined; } }});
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
  async function replayArchive({goalId, revision}, submittedOriginals, expectedHash) {
    const [queued,current] = transaction(() => [eventFor(goalId, revision),row(goalId, revision)]);
    if (!queued || queued.producer !== producer.principalId || !current || current.revoked) {
      throw new Error("No authorized archive event");
    }
    const event = JSON.parse(queued.event);
    const {eventId, ownerId, candidateSha256} = event;
    if (expectedHash && candidateSha256 !== expectedHash) throw new Error("Submission superseded");
    const candidate = {ownerId, goalId, revision, candidateSha256};
    const request = JSON.parse(current.request);
    // This is also safe after a crash between enqueue and the initial Core candidate write.
    transaction(() => {
      if (row(goalId,revision)?.request !== current.request) throw new Error("Archive candidate changed");
      ledger.recordCandidate(producer, candidate, environment);
    });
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
  async function submit({goalId,revision,objective,requiredTestIds,files}, previous) {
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
    const existing = row(goalId, revision);
    const existingManifest = existing && JSON.parse(existing.request).manifest;
    const idempotencyKey = existingManifest?.candidateSha256 === candidateSha256
      ? existingManifest.idempotencyKey
      : sha256(Buffer.from(JSON.stringify(previous ? [scope,goalId,revision,candidateSha256] : [scope,goalId,revision])));
    const request = {manifest:buildArchiveManifest({...candidate,idempotencyKey,files:entries}),requestRef:idempotencyKey};
    const serialized = JSON.stringify(request);
    const event = {...candidate, eventId:idempotencyKey, kind:"archive.requested"};
    transaction(() => {
      items.requireBoundGoalOrigin(goalId,originFor(goalId,revision));
      ledger.recordGoal(producer,{ownerId,goalId,revision,objective,requiredTestIds,archiveRequired:true},revision-1);
      if (previous !== undefined) {
        const old = row(goalId, revision);
        if (!old || old.revoked) throw new Error("No active candidate to replace");
        const prior = JSON.parse(old.request).manifest;
        if (prior.candidateSha256 !== candidateSha256) {
          if (!old.receipt || prior.candidateSha256 !== previous) throw new Error("Replacement candidate is stale");
          db.prepare("INSERT INTO runtime_history VALUES(?,?,?,?,?,?)").run(scope, goalId, revision,
            prior.manifestSha256, old.request, old.receipt);
          db.prepare("DELETE FROM runtime_archive_events WHERE scope=? AND goal=? AND revision=?").run(scope,goalId,revision);
          db.prepare("DELETE FROM runtime_search_text WHERE scope=? AND goal=? AND revision=?").run(scope,goalId,revision);
          db.prepare("UPDATE runtime_editions SET request=?,receipt=NULL WHERE scope=? AND goal=? AND revision=?")
            .run(serialized,scope,goalId,revision);
        }
      }
      db.prepare("INSERT INTO runtime_editions(scope,goal,revision,request) VALUES(?,?,?,?) ON CONFLICT DO NOTHING")
        .run(scope, goalId, revision, serialized);
      const current = row(goalId, revision);
      if (current.request !== serialized || current.revoked) throw new Error("Revision changed or revoked");
      ledger.recordCandidate(producer,candidate,environment);
      // Existing installations seed the event on identical resubmission; verified bytes stay on NAS.
      const originals = current.receipt ? null
        : JSON.stringify([...bytes].map(([path, data]) => [path, data.toString("base64")]));
      db.prepare(`INSERT INTO runtime_archive_events(scope,event_id,goal,revision,producer,event,originals)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(scope, idempotencyKey, goalId, revision, producer.principalId, JSON.stringify(event), originals);
    });
    return replayArchive({goalId, revision}, bytes,candidateSha256);
  }
  async function search(caller, {libraryId: requestedLibrary, text}) {
    if (typeof text !== "string" || text.length > 256 || !text.trim() || requestedLibrary !== libraryId) {
      return { complete: false, results: [] };
    }
    let missingTextIndex = false;
    const archiveVerificationFailures = new Set();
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
            if (text_by_path === null && indexableText(file.path, file.size)) missingTextIndex = true;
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
        if (current(record.source)) {
          archiveVerificationFailures.add(observed.state === "verified" ? "receipt_mismatch" : observed.state);
        }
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
      complete: searchResult.complete && !missingTextIndex && archiveVerificationFailures.size === 0,
      results,
      ...(archiveVerificationFailures.size > 0 && {
        archiveVerificationFailures: [...archiveVerificationFailures].sort(),
      }),
    };
  }
  async function readLibraryOriginal({ libraryId: requestedLibrary, sourceId, revision, manifestSha256, file }) {
    const reject = () => { throw new Error("No authorized library original"); };
    if (requestedLibrary !== libraryId) return reject();
    const record = published(sourceId, revision, manifestSha256);
    const metadata = record?.request.manifest.files.find((entry) => entry.path === file);
    if (!metadata || record.request.manifest.manifestSha256 !== manifestSha256
      || !archiveReceiptMatches(record.request, archive.sink, record.receipt)) return reject();
    const url = originalLink({ sourceId, revision, manifestSha256, file });
    const text = indexableText(file, metadata.size);
    const bytes = text ? await archive.readOriginal(record.request, record.receipt, file) : undefined;
    const observed = text ? undefined : await archive.lookup(record.request);
    const current = published(sourceId, revision, manifestSha256);
    if (current?.receipt.receiptRef !== record.receipt.receiptRef
      || current.request.manifest.manifestSha256 !== manifestSha256) return reject();
    if (!text) {
      if (observed.state !== "verified" || observed.receipt.receiptRef !== record.receipt.receiptRef) return reject();
      return { state: "link_only", url };
    }
    if (!bytes) return reject();
    return { state: "available", text: Buffer.from(bytes).toString("utf8"), url };
  }
  // After acceptance the secretary hands the archived edition to the librarian once to curate the wiki.
  function libraryPromotion(goalId,revision) {
    if (!librarian || !archive.wiki) return {};
    let skill;
    try {
      const bound=Object.keys(assignments.binding("wiki").skills ?? {});
      skill=bound.includes("library-wiki") ? "library-wiki" : bound[0];
    } catch { return {}; }
    if (!skill) return {};
    return {libraryPromotion:{goalId,revision,assignmentId:"wiki-promote-r"+revision,role:"wiki",skill,
      taskTitle:"도서관 위키 정리",
      instructions:"PROMOTE: 이 목표의 보관 판본과 아직 위키에 반영하지 않은 체크포인트(닫힌 Item 기록인 item_closed 포함)를 read_original로 읽고 SCHEMA.md의 Save Filter를 적용한다. "
        +"통과한 결정·실패·개념은 wiki_write로 기존 노트를 먼저 고치고, 없으면 새로 만든 뒤 컬렉션 index.md와 overview.md를 갱신한다. "
        +"컬렉션 log.md에 7일 안의 lint 기록이 없으면 LINT도 하고 결과를 회신한다. 회신에는 쓴 노트 경로와 건너뛴 판본·이유를 적는다."}};
  }
  // 같은 요구 판본에서 실패했다가 수정 후보에서 통과한 시험을 담당 PM의 검증된 경험으로 남긴다. 모델을 부르지 않는다.
  function recordLessons(candidate) {
    const role=formalProofFor(candidate)?.pm?.role;
    if (!role) return [];
    let botId;
    try { ({botId}=assignments.binding(role)); } catch { return []; }
    const history=db.prepare(`SELECT c.hash,e.value FROM core_candidate c JOIN core_evidence e ON c.sequence=e.candidate
      WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=? ORDER BY c.sequence,e.id`)
      .all(ownerId,projectId,candidate.goalId,candidate.revision).map(entry=>({hash:entry.hash,evidence:JSON.parse(entry.value)}));
    const passed=new Map(history.filter(entry=>entry.hash===candidate.candidateSha256 && entry.evidence.verdict==="PASS")
      .map(entry=>[entry.evidence.testId,entry.evidence]));
    const failed=new Map(history.filter(entry=>entry.hash!==candidate.candidateSha256 && entry.evidence.verdict==="FAIL"
      && passed.has(entry.evidence.testId)).map(entry=>[entry.evidence.testId,entry.evidence]));
    const flat=value=>String(value ?? "").replace(/\s+/gu," ").trim().slice(0,240);
    const identity={ownerId,roleId:role,botId};
    const recorded=[];
    for (const [testId,fail] of failed) {
      const pass=passed.get(testId);
      const id="lesson-"+sha256(Buffer.from(JSON.stringify([candidate.goalId,candidate.revision,testId]))).slice(0,32);
      const statement=["시험 "+flat(testId)+"에서 실패했던 점: "+flat(fail.observed),
        fail.expected ? "기대: "+flat(fail.expected) : "","고친 뒤 통과: "+flat(pass.observed)].filter(Boolean).join(" · ");
      try {
        experiences.propose(producer,identity,{...identity,id,state:"candidate",scope:{kind:"project",projectId},statement,source:candidate});
        experiences.verify(evaluator,{...identity,id},pass.id);
        recorded.push({role,id,testId});
      } catch { /* 경험 기록 실패는 수락을 막지 않는다. */ }
    }
    return recorded;
  }
  async function collectArrived(goalId,revision) {
    for (const {a,result} of await assignments.collectArrived(goalId,revision)) await items.noteRepairCollected(a,result);
  }
  async function execute(role, action, input) {
    if (role==="producer") {
      if (action==="advance_item") return items.advance(input);
      if (action==="item_progress") return items.status(input);
      if (action==="record_decision") return items.recordOwnDecision(input);
      if (action==="finish_track") return items.finishTrack(input);
      if (action==="issue_board") return issueBoard.board(input);
      if (action==="owner_answers") { const ownerProfile=sharedMemory.profileFor(); return {...await items.searchAnswers(input.query),...(ownerProfile.length && {ownerProfile})}; }
      if (action==="improvement_cycle") return improvement.cycle(input);
      if (action==="owner_profile") return sharedMemory.profile(input);
      if (action==="work_notes") {
        const {joined,...result}=workNotes.manage(input);
        for (const {from,to} of joined) mergeProjectBrief(briefDirectory,ownerId,projectId,from,to);
        return result;
      }
      if (action==="owner_checks") return decisionDigest.ownerChecks(input);
      if (action==="nas_deploy_preflight") return nasDeployment.preflight(input);
      if (action==="nas_deploy_submit") return nasDeployment.submit(input);
      if (action==="nas_deploy_status") return nasDeployment.status(input);
      if (action==="nas_script_run") return nasScript.execute(input);
      if (action==="register_nas_operation") return nasScript.registerOperation(input);
      if (action==="nas_operation_run") return nasScript.runOperation(input);
      if (action==="nas_operation_list") return nasScript.listOperations(input.project);
      if (action==="resume_item_wait") return items.resume(input);
      if (action==="bind_formal_item") return items.bindFormal(input);
      if (action==="owner_requests") return items.requests.manage(input);
      if (action==="complete_formal_item") return items.requests.remind([input.itemNumber],await items.completeFormal(input));
      if (action==="complete_existing_item") return items.requests.remind([input.itemNumber],await items.completeExisting(input));
      if (action==="release_bundle") return items.requests.remind((input.results ?? []).filter(result=>result?.outcome==="applied").map(result=>result.itemNumber),await items.releaseBundle(input));
      if (action==="transfer_item_chat") return items.transferChat(input);
      if (action==="list_stuck_item_chats") return items.listStuckChats();
    }
    if (role === "librarian") {
      if (librarian && action === "search") return search(librarian, input);
      if (librarian && action === "read_original") return readLibraryOriginal(input);
      if (librarian && action === "wiki_list") return wikiFor().list(input);
      if (librarian && action === "wiki_read") return wikiFor().read(input);
      if (librarian && action === "wiki_write") return wikiFor().write(input);
      throw new Error("Action unavailable to the librarian: originals are read-only and it writes only its wiki collection");
    }
    if (action==="read_project_progress" && ["producer","evaluator"].includes(role)) {
      const goalId=input?.goalId;
      if (goalId!==undefined && (!validArchiveReference(goalId) || !latestGoal(goalId))) throw Error("Unknown goal");
      const projectRef=goalId===undefined ? undefined : items.formalProjectFor(goalId);
      const revoked=db.prepare(`SELECT g.goal AS goalId,g.revision,g.value FROM core_goal g JOIN runtime_editions e
        ON e.scope=? AND e.goal=g.goal AND e.revision=g.revision AND e.revoked=1
        WHERE g.owner=? AND g.project=? AND NOT EXISTS (SELECT 1 FROM core_goal n WHERE n.owner=g.owner
          AND n.project=g.project AND n.goal=g.goal AND n.revision>g.revision)`).all(scope,ownerId,projectId);
      for (const goal of revoked) {
        if (items.formalProjectFor(goal.goalId)===projectRef)
          recordRevocationProgress(goal.goalId,goal.revision,JSON.parse(goal.value).objective);
      }
      return {projectId,...(projectRef && {projectRef}),brief:readProjectBrief(briefDirectory,ownerId,projectId,workNotes.canonical(projectRef))};
    }
    if (action==="record_project_progress") {
      if (role!=="producer") throw Error("Only the secretary can record project progress");
      const {goalId,revision,summary,next,evidence}=input;
      if (!validArchiveReference(goalId) || !Number.isSafeInteger(revision)
        || ![[summary,400],[next,260],[evidence,180]].every(([value,max])=>validArchiveReference(value) && Array.from(value).length<=max))
        throw Error("Specify the current goal, a summary, next action and evidence reference");
      return transaction(()=>{
        if (latestGoal(goalId)?.revision!==revision) throw Error("Use the latest registered goal revision");
        if (nativeSession && originFor(goalId,revision)?.chatId!==nativeSession) throw Error("Use the registered secretary chat");
        return {state:"recorded",goalId,revision,brief:writeProgress({goalId,revision,summary,next,evidence})};
      });
    }
    if (action==="assign_role" && role==="producer") {
      const {notRequested,...rest}=input;
      const held=items.requests.hold(items.itemOfGoal(scope,input.goalId),items.formalProjectFor(input.goalId),notRequested);
      if (held) return {...held,assignmentId:input.assignmentId};
      input=rest;
    }
    if (["assign_role","reassign_role","assign_rework"].includes(action) && role==="producer") {
      const held=items.trackHold(input.goalId,input.role) ?? await admitAssignment(input);
      if (held) return held;
    }
    if (action==="assign_role" && role==="producer") return sendAssignment({...input,defect:undefined,supersedes:undefined});
    if (action==="reassign_role" && role==="producer") {
      if (!validArchiveReference(input.supersedes)) throw Error("Specify the blocked assignment");
      return sendAssignment({...input,defect:undefined});
    }
    if (action==="assign_rework" && role==="producer") {
      const {goalId,revision,candidateSha256,evidenceId}=input;
      const failed=db.prepare(`SELECT e.value FROM core_candidate c JOIN core_evidence e ON e.candidate=c.sequence
        WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=? AND c.hash=? AND e.id=?`)
        .get(ownerId,projectId,goalId,revision,candidateSha256,evidenceId);
      const evidence=failed && JSON.parse(failed.value);
      if (evidence?.verdict!=="FAIL") throw Error("Rework requires a recorded failure");
      return sendAssignment({...input,defect:{candidate:candidateSha256,evidenceId,testId:evidence.testId,sourceRef:evidence.sourceRef}},evidence);
    }
    if (action==="link_followup" && role==="producer") return assignments.linkFollowup(input);
    if (["wait_role","collect_role"].includes(action) && role==="producer") {
      const result=await (action==="wait_role" ? assignments.wait(input) : assignments.collect(input));
      if (!assignments.isHistoricalStalePm(input)) await items.noteRepairCollected(input,result);
      const ownerScripts=result.reply ? nasScript.ownerScripts(result.reply) : [];
      if (result.reply) Object.assign(result,issueBoard.raisedBy(input.assignmentId),screenNext(result.reply),await workNotes.check(input.assignmentId,result.reply));
      return ownerScripts.length ? {...result,ownerScripts,
        ownerScriptsNext:"이 스크립트들은 소유자 승인이 필요합니다. 배포 승인을 물을 때 prerequisite에 함께 적어 한 번에 물으세요."} : result;
    }
    if (action==="list_experiences" && role==="producer") {
      const {botId}=assignments.binding(input.role);
      return {experiences:experiences.listCurrent(producer,{ownerId,roleId:input.role,botId})};
    }
    if (["propose_experience","verify_experience","withdraw_experience"].includes(action)) {
      const {botId}=assignments.binding(input.role);
      const identity={ownerId,roleId:input.role,botId};
      const key={...identity,id:input.id};
      if (action==="verify_experience" && role==="evaluator") experiences.verify(evaluator,key,input.evidenceId);
      else if (action==="withdraw_experience" && role==="producer") experiences.withdraw(producer,key,input.reason);
      else if (action==="propose_experience" && role==="producer") {
        const source={ownerId,goalId:input.goalId,revision:input.revision,candidateSha256:input.candidateSha256};
        if (!ledger.isCurrentArchiveCandidate(producer,source)) throw Error("Stale experience source");
        experiences.propose(producer,identity,{...key,state:"candidate",scope:{kind:"project",projectId},statement:input.statement,source});
      } else throw Error("Experience action unavailable");
      return {state:"recorded"};
    }
    if (action==="register_chat_goal" && role==="producer") {
      const {goalId,revision,objective,requiredTestIds,chatId}=input;
      const bot=assignments.binding("secretary").botId;
      if (!/^[a-z0-9-]{12,128}$/i.test(chatId)) throw Error("Invalid origin chat");
      if (nativeSession && chatId !== nativeSession) throw Error("Use the current authenticated secretary chat");
      if (!nativeSession) await assignments.verifyCoordinatorTerminal();
      const result=await callOrca(["bot","chats","--environment","local","--bot",bot,"--json"]);
      if (!result?.ok || !result.result.chats.some(chat=>chat.id===chatId)) throw Error("Chat outside secretary binding");
      const origin={botId:bot,chatId};
      // Item 묶기는 검사만 먼저 하고, 등록이 성공한 뒤에 쓴다. 실패한 호출이 링크를 남기면 다른 대화의 목표가 이 Item에 묶인다.
      let writeLink;
      if (input.projectRef!==undefined && !validArchiveReference(input.projectRef)) throw Error("Invalid projectRef");
      if (input.itemNumber!==undefined || input.projectRef!==undefined) {
        const latest=latestGoal(goalId);
        const first=latest && originFor(goalId,latest.revision);
        if (first && (first.botId!==bot || first.chatId!==chatId)) throw Error("Origin changed");
        if (input.itemNumber!==undefined) writeLink=await items.checkGoalLink({itemNumber:input.itemNumber,goalId,origin});
        // 이미 등록한 같은 판본에 Item만 나중에 묶는 경우다.
        const prior=originFor(goalId,revision);
        if (latest?.revision===revision && prior?.botId===bot && prior.chatId===chatId) {
          writeLink?.();
          return {goalId,revision,state:"linked",chatId,...(input.itemNumber!==undefined && {itemNumber:input.itemNumber}),...items.noteProject(goalId,workNotes.canonical(input.projectRef))};
        }
      }
      const registered=await registerChatBaseline({goalId,revision,objective,requiredTestIds},origin,input.approvalEventId);
      writeLink?.();
      const ownerProfile=sharedMemory.profileFor(input.projectRef);
      return {...registered,...(input.itemNumber!==undefined && {itemNumber:input.itemNumber}),...items.noteProject(goalId,workNotes.canonical(input.projectRef)),...(ownerProfile.length && {ownerProfile})};
    }
    if (action==="register_goal" && role==="producer") return registerGoal(input);
    if (action==="goal_status" && role==="producer") {
      const latest = latestGoal(input.goalId);
      if (!latest) throw new Error("Unknown goal");
      await collectArrived(input.goalId,latest.revision);
      const active = row(input.goalId,latest.revision);
      const candidate = active && JSON.parse(active.request).manifest.candidateSha256;
      const history = db.prepare(`SELECT c.hash,e.value FROM core_candidate c JOIN core_evidence e ON c.sequence=e.candidate
        WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=? ORDER BY c.sequence,e.id`)
        .all(ownerId,projectId,input.goalId,latest.revision).map(e=>({candidate:e.hash,evidence:JSON.parse(e.value)}));
      const decision=db.prepare(`SELECT a.reference AS acceptance,o.state AS delivery,o.receipt AS receipt
        FROM core_candidate c JOIN core_acceptance a ON a.candidate=c.sequence
        JOIN core_report_outbox o ON o.candidate=c.sequence
        WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=? AND c.hash=?`)
        .get(ownerId,projectId,input.goalId,latest.revision,candidate??"");
      const formalProof=decision && !active.revoked ? formalProofFor({goalId:input.goalId,revision:latest.revision,candidateSha256:candidate}) : null;
      const goal=JSON.parse(latest.value);
      const requiredTests=candidate ? requiredTestResults(goal.requiredTestIds,
        history.filter(entry=>entry.candidate===candidate).map(entry=>entry.evidence),Boolean(decision)) : null;
      const proposal=input.proposedRevision===undefined ? {} : {
        revisionProposal:proposeRevision({...input.proposedRevision,goalId:input.goalId})};
      return {goal, ...proposal, usage:usageMeter.summary(input.goalId,latest.revision), requiredTests, officialReport:decision??null, formalProof, assignments:assignments.list(input.goalId,latest.revision),
        unfinished:decision ? [] : assignments.unfinishedDetails(input.goalId,latest.revision), candidate, archived:Boolean(active?.receipt && !active.revoked), history};
    }
    if (action==="replace_candidate" && role==="producer") {
      if (!/^[a-f0-9]{64}$/.test(input.previousCandidateSha256)) throw new Error("Expected prior candidate hash");
      return submit(input,input.previousCandidateSha256);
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
      // OT 증거는 ot: 시험 ID로만 기록된다. 다른 ID는 권한 오류 대신 고칠 방법을 알려 준다.
      if (role==="evaluator" && !String(input.testId ?? "").startsWith("ot:"))
        throw new Error(`Independent OT evidence needs a testId starting with ot:. Record this check as ot:${input.testId} and cite its evidence.id in the verdict.`);
      const actor=role==="producer"?producer:evaluator;
      const observation={...candidate,id:input.id,testId:input.testId,submittedBy:actor.principalId,
        environment,verdict:input.verdict,expected:input.expected,observed:input.observed,sourceRef:input.sourceRef};
      if (role==="evaluator") {
        const assignment=await assignments.evaluatorAssignment(candidate);
        transaction(()=>{
          currentOt(candidate,assignment);
          ledger.recordEvidence(actor,observation);
          db.prepare("INSERT INTO runtime_ot_evidence VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING")
            .run(...candidateKey(candidate),assignment,input.id);
        });
      } else ledger.recordEvidence(actor,observation);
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
      const assignment=await assignments.evaluatorAssignment(candidate);
      const verdict={...candidate,evaluatorId,verdict:input.verdict,evidenceIds:input.evidenceIds};
      transaction(()=>{
        currentOt(candidate,assignment);
        const key=[...candidateKey(candidate),assignment];
        const value=JSON.stringify(verdict);
        const prior=db.prepare(`SELECT value FROM runtime_ot_verdict WHERE scope=? AND goal=? AND revision=? AND candidate=? AND assignment=?`)
          .get(...key);
        if (prior?.value===value) return;
        if (prior) throw Error("A different OT verdict is already registered for this assignment");
        ledger.checkOt(evaluator,verdict);
        const cited=db.prepare(`SELECT e.value FROM runtime_ot_evidence p JOIN core_candidate c
          ON c.owner=? AND c.project=? AND c.goal=p.goal AND c.revision=p.revision AND c.hash=p.candidate
          JOIN core_evidence e ON e.candidate=c.sequence AND e.id=p.evidence
          WHERE p.scope=? AND p.goal=? AND p.revision=? AND p.candidate=? AND p.assignment=? AND p.evidence=?`);
        const sources=verdict.evidenceIds.map(id=>cited.get(ownerId,projectId,...key,id));
        if (sources.some(source=>!source)) throw Error("Cite evidence recorded by this OT assignment");
        if (verdict.verdict==="PASS" && sources.some(source=>JSON.parse(source.value).verdict!=="PASS"))
          throw Error("A PASS verdict requires passing cited OT evidence");
        db.prepare("INSERT INTO runtime_ot_verdict VALUES(?,?,?,?,?,?)").run(...key,value);
      });
      return {state:"recorded"};
    }
    if (action==="finish" && role==="producer") {
      if (nativeSession && originFor(goalId,revision)?.chatId!==nativeSession) throw Error("Use the registered secretary chat");
      const expectedPm=items.formalPMFor(goalId);
      if (!ledger.readReport(producer,candidate)) {
        await collectArrived(goalId,revision);
        const unfinished=assignments.unfinished(goalId,revision);
        if (unfinished.length) return {state:"blocked",reason:"role-outputs",assignments:unfinished,
          details:assignments.unfinishedDetails(goalId,revision),...recordFinishProgress(candidate,"role-outputs")};
        if (!assignments.pmProof(candidate,expectedPm)) return {state:"blocked",reason:"formal-pm",...recordFinishProgress(candidate,"formal-pm")};
        ledger.recordDefectReview(producer,candidate,input.unresolved);
      }
      let ot;
      const decision=await ledger.evaluate(producer,candidate,{...current,port:archive},links(current.request),
        ()=>{
          const pm=assignments.pmProof(candidate,expectedPm);
          if (row(goalId,revision)?.revoked || !pm || !ot || assignments.unfinished(goalId,revision).length) return false;
          const projectRef=items.formalProjectFor(goalId);
          db.prepare("INSERT INTO runtime_formal_completion VALUES(?,?,?,?,?)")
            .run(...candidateKey(candidate),JSON.stringify({candidateSha256,projectRef,pm,ot:ot.proof}));
          return true;
        },
        ()=>{
          ot=registeredOt(candidate);
          return ot?.verdict;
        });
      if (decision.state!=="accepted") return {...decision,...recordFinishProgress(candidate,decision.reason)};
      const lessons=recordLessons(candidate);
      const origin=originFor(goalId,revision);
      const report=origin
        ? await recoverNativeChatReport(ledger,producer,candidate,origin.chatId,callOrca)
        : await recoverReportMail(ledger,producer,candidate,{...config.report,ownerId,projectId},callOrca);
      const progress=report.delivery==="verified" ? recordFinishProgress(candidate) : {};
      return {decision,report,links:links(current.request),formalProof:formalProofFor(candidate),...progress,...(lessons.length ? {lessons} : {}),
        ...libraryPromotion(goalId,revision)};
    }
    throw new Error("Action unavailable to this role");
  }
  const reconcileRegisteredReplies = watchRegisteredItemReplies(directory, db, callOrca, nasDeployment.replyRoutes,
    {routes:nasDeployment.trialRoutes,read:nasDeployment.trialStatus});
  async function reconcileWakes() {
    // These checks wake chats. They wait until the pending update is installed, then run again on the next tick.
    if (updatePending()) return;
    await assignments.reconcileWakes();
    await assignments.wakeUncollected().catch(() => console.error("Uncollected assignment replies could not be read"));
    // Observe already reserved chat reports on the existing viewer host, including after a restart.
    const waiting=db.prepare(`SELECT c.goal AS goalId,c.revision,c.hash AS candidateSha256,o.chat AS chatId
      FROM core_report_outbox r JOIN core_candidate c ON c.sequence=r.candidate
      JOIN runtime_origin o ON o.scope=? AND o.goal=c.goal AND o.revision=c.revision
      JOIN runtime_editions e ON e.scope=o.scope AND e.goal=o.goal AND e.revision=o.revision
      WHERE r.state='unknown' AND c.owner=? AND c.project=? AND e.revoked=0 AND e.receipt IS NOT NULL
      AND c.hash=json_extract(e.request,'$.manifest.candidateSha256')
      AND NOT EXISTS (SELECT 1 FROM core_goal newer WHERE newer.owner=c.owner AND newer.project=c.project
        AND newer.goal=c.goal AND newer.revision>c.revision)`).all(scope,ownerId,projectId);
    for (const {chatId,...pending} of waiting) {
      const candidate={...pending,ownerId};
      const report=await recoverNativeChatReport(ledger,producer,candidate,chatId,callOrca).catch(()=>{});
      if (report?.delivery==="verified") recordFinishProgress(candidate);
    }
    await items.reconcile().catch(() => console.error("Item recovery queue could not be read"));
    await items.sampleTime().catch(() => console.error("Item time could not be recorded"));
    await items.collectAnswers().catch(() => console.error("Owner answers could not be read"));
    await capacity.reconcile().catch(() => console.error("Assignment capacity waits could not be read"));
    await nasDeployment.reconcileQueue().catch(() => console.error("NAS deployment queue could not be read"));
    await reconcileRegisteredReplies().catch(() => console.error("Registered Item reply routes could not be read"));
    await itemArchive.sweep().catch(() => console.error("Closed Items could not be archived"));
    if (checkpointCapture && !libraryPaused()) await checkpoints.resend().catch(() => console.error("Waiting checkpoints could not be archived"));
    await usageMeter.measure().catch(() => console.error("Assignment token usage could not be read"));
    sharedMemory.refresh()?.catch(() => console.error("Library notes could not be read"));
    await libraryCuration.tick().catch(() => console.error("Library wiki curation could not be requested"));
    await decisionDigest.tick().catch(() => console.error("The secretary's decision digest could not be sent"));
  }
  // 비서가 오래 일하는 동안에는 자리 알림이 전달되지 않는다. 그 사이 부른 도구의 결과에 함께 알린다(2026-12-27 Item 286이 16분 늦게 받음).
  async function executeWithSlots(role, action, input) {
    const value = await execute(role, action, input);
    const assignments = role==="producer" && nativeSession && !updatePending() ? capacity.announced(nativeSession) : [];
    if (!assignments.length || !value || typeof value!=="object" || Array.isArray(value)) return value;
    return {...value,slotOpened:{assignments,next:"자리가 나서 보류했던 배정을 보낼 수 있습니다. 지금 하던 일보다 먼저 같은 배정 ID로 다시 보내세요. 이 알림은 승인이나 완료 근거가 아닙니다."}};
  }
  return {execute:executeWithSlots, checkpointCapture, hasLibrarian: Boolean(librarian), recordLoad:capacity.recordLoad, reconcileWakes,reconcileItemTurn:(...args)=>updatePending() ? [] : items.reconcileTurn(...args),
    close(){experiences.close();ledger.close();},
    revoke(goal, revision) {
      const revoked = transaction(() => {
        const latest=latestGoal(goal);
        const current=revision===latest?.revision;
        if (current) items.requireGoalOpenForChange(goal);
        const result = db.prepare("UPDATE runtime_editions SET revoked=1 WHERE scope=? AND goal=? AND revision=?")
          .run(scope, goal, revision);
        clearOriginals.run(scope, goal, revision);
        db.prepare("DELETE FROM runtime_search_text WHERE scope=? AND goal=? AND revision=?")
          .run(scope, goal, revision);
        return {count:result.changes + checkpoints.revoke(goal, revision),
          objective:result.changes && current ? JSON.parse(latest.value).objective : undefined};
      });
      if (revoked.objective) {
        try { recordRevocationProgress(goal,revision,revoked.objective); }
        catch { /* The ledger revocation remains in effect; reading project progress retries the brief update. */ }
      }
      return revoked.count;
    },
    viewer(authenticate){
      const itemPage=itemBoardPage({authenticate,read:items.readBoard,allows:actor=>actor.ownerId===ownerId && actor.projectId===projectId && actor.principalId===producerId});
      const original=createOriginalViewer({authenticate,resolve:async (_,loc)=>published(loc.sourceId,loc.revision,loc.manifestSha256),
      allowsRead:async (actor,e)=>actor.ownerId===ownerId && actor.projectId===projectId && actor.principalId===producerId && Boolean(published(e.sourceId,e.request.manifest.revision,e.request.manifest.manifestSha256)),
      sourceArchive:()=>archive});
      return request=>new URL(request.url).pathname==="/items" ? itemPage(request) : original(request);}};
}
