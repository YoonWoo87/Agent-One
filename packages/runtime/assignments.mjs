// Orca 역할 배정과 응답 유실 이후의 원래 요청을 추적한다.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sha256, validArchiveReference } from "../../contracts/archive-v1.mts";
import { createProfilePorts } from "../profile-binding/profile-ports.mts";
import { checkRoleOutputs, prepareRoleRun } from "../profile-binding/role-run.mts";
import { formatRoleSubject, formatSessionName, readProjectBrief } from "./project-session.mjs";
import { openAssignmentPurpose } from "../core/assignment-purpose.mts";
import { handoffFile, handoffRule, workspaceRule, tempRule, operationRule, releaseRule, releaseRunRule, itemRule, premiseRule, askRule, earlierWork, neverSent, openAssignmentFollowups, previousWork } from "../core/assignment-continuity.mts";
import { wakeChat } from "./work-capacity.mjs";
import { closest, libraryRule, recentWording } from "./shared-memory.mjs";
import { voiceRule } from "./issue-board.mjs";
import { compactTeamRule, teamRule } from "../profile-binding/team-agents.mts";
import { againCommitRule, againReviewRule, changedSinceReview, firstReviewRule, reviewedCommit, reviewedCommitRule } from "./review-scope.mjs";
import { allotTime, timeRule } from "./time-allotment.mjs";
// 회신이 온 뒤 이만큼 지나도 수집되지 않으면 비서를 깨운다. 수집은 보통 1분 안에 끝난다. 오래된 회신은 이미 다른 방법으로 끝난 일일 수 있어 깨우지 않는다.
const uncollectedAfter=10*60_000, uncollectedUntil=3*24*60*60_000;
// 한 PM 대화가 이어서 맡는 배정 수. 넘으면 새 대화가 인계 카드로 이어받는다.
export const assignmentsPerChat=5;

export const notedRoles=Object.freeze(["software_pm","ui_ux_pm","quant_pm"]);
export const formalPmRoles=Object.freeze(["software_pm","ui_ux_pm","quant_pm","audit_pm"]);

// 하위 팀원에게 일을 맡기거나 이어 시키는 도구 이름(Claude, Codex, Gemini).
const helperTool=/^(?:Agent|Task|SendMessage)$|(?:^|[._/])(?:spawn_agent|invoke_subagent)$/u;

// Orca는 메일 시각을 시간대 표시 없는 UTC로 적는다. 그대로 읽으면 PC의 시간대만큼 어긋난다.
export const mailTime=value=>Date.parse(/^\d{4}-\d\d-\d\d[ T][\d:.]+$/u.test(value ?? "") ? value.replace(" ","T")+"Z" : value);

export function validateAssignmentInput(a) {
  const instructions=a.instructions;
  if (!validArchiveReference(a.assignmentId) || typeof instructions!=="string" || !instructions.trim()
      || !instructions.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(instructions)
      || instructions.length>4000) throw Error("Invalid assignment");
  if ((a.taskTitle!==undefined && (typeof a.taskTitle!=="string" || !a.taskTitle.isWellFormed()
      || a.taskTitle.length>140 || !a.taskTitle.replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu," ").trim()))
      || (a.separateChat!==undefined && typeof a.separateChat!=="boolean")
      || (a.continueFrom!==undefined && (a.supersedes || !validArchiveReference(a.continueFrom))))
    throw Error("Invalid assignment chat options");
}

export function openAssignments({db, config, scope, call, producer, experiences, originFor, projectRefFor, nativeSession, terminalHandle,
  briefDirectory, beforeAssignmentSend, hasDocumentedOtEvidence, transaction, sendWake, memoryFor, libraryChat, shipsRelease,
  notesFor, projectNames=ref=>[ref].filter(Boolean)}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_assignment(
    scope TEXT, goal TEXT, revision INTEGER, assignment TEXT, role TEXT, bot TEXT, title TEXT, body TEXT,
    input TEXT, snapshot TEXT, run TEXT, sender TEXT, message TEXT, chat TEXT, reply TEXT, native_task TEXT, sending INTEGER DEFAULT 0, task_settled INTEGER DEFAULT 0, defect TEXT, supersedes TEXT,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_native_run(scope TEXT, chat TEXT, run TEXT, PRIMARY KEY(scope,chat)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_assignment_chat_name (
    scope TEXT,goal TEXT,revision INTEGER,assignment TEXT,chat TEXT,name TEXT,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_assignment_wake (
    scope TEXT,goal TEXT,revision INTEGER,assignment TEXT,receipt TEXT,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_uncollected_reply (
    scope TEXT,goal TEXT,revision INTEGER,assignment TEXT,tries INTEGER NOT NULL,accepted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_undelivered_assignment_link (
    scope TEXT,goal TEXT,revision INTEGER,assignment TEXT,successor TEXT,role TEXT,candidate TEXT,
    item TEXT,chat TEXT,receipt TEXT NOT NULL,
    PRIMARY KEY(scope,goal,revision,assignment), UNIQUE(scope,goal,revision,successor),
    UNIQUE(scope,goal,revision,candidate,role)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_stopped_repair_task (
    scope TEXT,goal TEXT,revision INTEGER,assignment TEXT,run TEXT NOT NULL,task TEXT NOT NULL,
    reason TEXT NOT NULL,stopped_at INTEGER NOT NULL,settled INTEGER NOT NULL DEFAULT 0,approval TEXT,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT`);
  transaction(()=>{
    if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_stopped_repair_task') WHERE name='settling_at'").get())
      db.exec("ALTER TABLE runtime_stopped_repair_task ADD COLUMN settling_at INTEGER");
    if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_assignment') WHERE name='sending_at'").get())
      db.exec("ALTER TABLE runtime_assignment ADD COLUMN sending_at INTEGER");
    // 회신 메일이 도착한 시각이다. 이 열이 생기기 전에 회신한 배정은 비어 있다.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_assignment') WHERE name='replied_at'").get())
      db.exec("ALTER TABLE runtime_assignment ADD COLUMN replied_at INTEGER");
    if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_assignment') WHERE name='earlier_replies'").get())
      db.exec("ALTER TABLE runtime_assignment ADD COLUMN earlier_replies TEXT");
  });
  const bindings = config.roleProfiles ?? [];
  if (new Set(bindings.map(b=>b.botId)).size!==bindings.length) throw Error("Each native bot must have one role binding");
  const ports = createProfilePorts({bindings,
    authorize: async () => ({roleReuse:false}),
    readExperiences: async (caller, identity) => experiences.listVerified({...caller,permissions:["read"]},identity),
  });
  function binding(role) {
    const found = bindings.filter(b=>b.roleId===role && b.ownerId===producer.ownerId);
    if (found.length !== 1 || !/^[a-z0-9-]{12,128}$/i.test(found[0].botId)) throw Error("Owner role binding unavailable");
    return found[0];
  }
  const key = a => [scope,a.goalId,a.revision,a.assignmentId];
  const followups=openAssignmentFollowups(db,scope);
  const purposeOf=openAssignmentPurpose({db,scope,producer});
  const checkPurpose=a=>purposeOf(a,baseline(a),true);
  const get = a => db.prepare("SELECT * FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?").get(...key(a));
  const stoppedTask=db.prepare("SELECT * FROM runtime_stopped_repair_task WHERE scope=? AND goal=? AND revision=? AND assignment=?");
  const linkedPrior=db.prepare("SELECT 1 FROM runtime_undelivered_assignment_link WHERE scope=? AND goal=? AND revision=? AND assignment=?");
  const linkedOt=db.prepare("SELECT * FROM runtime_undelivered_assignment_link WHERE scope=? AND goal=? AND revision=? AND role='ot' AND candidate=?");
  const sessionNameOf = row => JSON.parse(row.body).sessionName;
  const legacyUnsent = row => !row.sending && !sessionNameOf(row);
  function baseline(a) {
    const row=db.prepare("SELECT revision,value FROM core_goal WHERE owner=? AND project=? AND goal=? ORDER BY revision DESC LIMIT 1")
      .get(producer.ownerId,producer.projectId,a.goalId);
    if (!row || row.revision!==a.revision) throw Error("Register current goal before dispatch");
    return row.value;
  }
  function recentCandidates(a) {
    return db.prepare("SELECT hash FROM core_candidate WHERE owner=? AND project=? AND goal=? AND revision=? ORDER BY sequence DESC LIMIT 2")
      .all(producer.ownerId,producer.projectId,a.goalId,a.revision);
  }
  function anchor(a, goal) {
    return recentCandidates(a)[0]?.hash ?? sha256(Buffer.from(goal));
  }
  function onCurrentCandidate(row, goal) {
    const locked = JSON.parse(row.snapshot).lock.candidate.candidateSha256;
    const [current, previous] = recentCandidates({goalId:row.goal,revision:row.revision});
    // 첫 후보 전 이미 발송한 기준선 배정만 첫 후보와 함께 마칠 수 있다.
    const baselineStillCollectable = (!current || (row.sending && !previous)) && locked === sha256(Buffer.from(goal));
    return baselineStillCollectable || locked === current?.hash;
  }
  function currentAssignment(row, goal) {
    if (!onCurrentCandidate(row, goal)) return false;
    if (followups.successorOf(row)) return false;
    return !linkedPrior.get(scope,row.goal,row.revision,row.assignment) && !db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND supersedes=?")
      .get(scope,row.goal,row.revision,row.assignment);
  }
  function senderArgs(sender) {
    if (!nativeSession) {
      if (!terminalHandle || terminalHandle!==config.report.senderHandle || terminalHandle!==sender)
        throw Error("Use the authenticated original Orca chat or the registered coordinator terminal");
      return ["--from", sender];
    }
    if (sender !== "orca_session_id:" + nativeSession) throw Error("Assignment belongs to a different Orca caller");
    return [];
  }
  const nativeRun = db.prepare("SELECT run FROM runtime_native_run WHERE scope=? AND chat=?");
  async function verifyCoordinatorTerminal() {
    senderArgs(config.report.senderHandle);
    const current=await call(["orchestration","run-current","--environment","local","--full","--json"]);
    const run=current?.ok && current.result?.run;
    if (run?.id!==config.report.runId || run.coordinator_handle!==terminalHandle)
      throw Error("Cannot verify the registered coordinator terminal's current Run");
  }
  async function assignmentRoute(a) {
    if (!nativeSession) {
      await verifyCoordinatorTerminal();
      return config.report;
    }
    if (originFor(a.goalId, a.revision)?.chatId !== nativeSession) throw Error("Register this secretary chat before dispatch");
    const senderHandle = "orca_session_id:" + nativeSession;
    const saved = nativeRun.get(scope, nativeSession);
    const objective = "Agent-One " + producer.projectId;
    const args = ["--environment", "local", "--full", "--json"];
    const current = await call(["orchestration", "run-current", ...args]);
    if (!current?.ok) throw Error("Cannot verify the secretary's native Run");
    let run = current.result.run;
    if ((run?.coordinator_handle && run.coordinator_handle!==senderHandle) ||
        (run?.id===config.report.runId && run.coordinator_handle!==senderHandle) || (saved?.run && run?.id!==saved.run))
      throw Error("The registered secretary chat's Run changed; inspect its original assignments");
    if (run && run.objective !== objective) {
      // run-current resolves only the authenticated coordinator's bound Run.
      if (!/^run_[a-z0-9]+$/i.test(run.id) ||
          (run.coordinator_handle!==senderHandle && !await beforeAssignmentSend?.(a,{requireRepair:true})))
        throw Error("This Orca chat already has a different Run");
      // A different objective may belong to the original Item chat.
      return {runId:run.id,senderHandle};
    }
    if (!run) {
      const create = ["orchestration", "run-create", "--objective", objective, ...args];
      await call.prepare?.(create);
      const reserved = db.prepare("INSERT INTO runtime_native_run VALUES(?,?,NULL) ON CONFLICT DO NOTHING")
        .run(scope, nativeSession);
      if (!reserved.changes) throw Error("Original native Run creation is unresolved; inspect run-current");
      const reply = await call(create);
      run = reply?.ok && reply.result.run;
    }
    if (!/^run_[a-z0-9]+$/i.test(run?.id ?? "") || run.objective !== objective ||
        (run.coordinator_handle && run.coordinator_handle!==senderHandle)) throw Error("Native Run creation is unproven");
    db.prepare("INSERT INTO runtime_native_run VALUES(?,?,?) ON CONFLICT(scope,chat) DO UPDATE SET run=excluded.run")
      .run(scope, nativeSession, run.id);
    return { runId: run.id, senderHandle };
  }
  function unclaimedReportRoute(row) {
    if (row.sending || !row.sender?.startsWith("term_") || row.run!==config.report.runId ||
        row.sender!==config.report.senderHandle) return false;
    const spec=JSON.parse(row.body);
    return !spec.terminalCoordinator && spec.replyTo==="orca_session_id:"+originFor(row.goal,row.revision)?.chatId;
  }
  async function readRunHistory(run) {
    const args=["--environment","local","--run",run,"--full","--json"];
    const tasks=await call(["orchestration","task-list",...args]);
    const mail=await call(["orchestration","inbox","--limit","500",...args]);
    if (!tasks?.ok || !Array.isArray(tasks.result?.tasks) || !mail?.ok || !Array.isArray(mail.result?.messages) ||
        mail.result.messages.length>=500 || [tasks,mail,tasks.result,mail.result].some(page=>page.nextCursor || page.hasMore || page.truncated))
      throw Error("Original Run history is incomplete.");
    return {tasks:tasks.result.tasks,mail:mail.result.messages,receipts:[tasks.id,mail.id]};
  }
  const knownHandoff=db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND run=? AND title=? AND body=? LIMIT 1");
  function possibleOriginal(row,title,body) {
    if (body===row.body) return true;
    if (title!==row.title) return false;
    // Titles can repeat. Exclude a namesake only when its exact bytes belong to another recorded handoff.
    if (typeof body!=="string" || !knownHandoff.get(scope,row.run,title,body)) return true;
    const own=JSON.parse(row.body).correlationId, other=JSON.parse(body).correlationId;
    return !own || !other || own===other;
  }
  async function inspectReportRoute(row, history) {
    const blocked=reason=>({state:"blocked",assignmentId:row.assignment,runId:row.run,reason});
    if (!nativeSession || originFor(row.goal,row.revision)?.chatId!==nativeSession)
      return blocked("Inspect this prepared report-Run assignment in its authenticated original secretary chat.");
    try {
      const {tasks,mail}=history ?? await readRunHistory(row.run);
      const matches=tasks.filter(t=>possibleOriginal(row,t.task_title??t.title,t.spec) || t.id===row.native_task);
      const handoffs=mail.filter(m=>m.type==="handoff" && (possibleOriginal(row,m.subject,m.body) || m.id===row.message));
      if (matches.length || handoffs.length || row.native_task || row.message || row.chat || row.reply!==null) {
        const targets=new Set(["bot:"+row.bot]);
        if (handoffs.length) for (const chat of await botChats(row)) targets.add("orca_session_id:"+chat.id);
        return {...blocked("Original task or handoff found. Reconcile the original receipt before dispatch."),
          originalTasks:matches.filter(t=>t.run_id===row.run && (t.task_title??t.title)===row.title && t.spec===row.body &&
            /^task_[a-z0-9]+$/i.test(t.id)).map(t=>t.id),
          originalHandoffs:handoffs.filter(m=>m.run_id===row.run && m.subject===row.title && m.body===row.body &&
            m.from_handle===row.sender && targets.has(m.to_handle) && /^msg_[a-z0-9]+$/i.test(m.id)).map(m=>m.id)};
      }
      return {...blocked("No original task or handoff found. Use reassign_role with this assignment as supersedes in its original chat."),
        canSupersede:true};
    } catch (error) {
      return blocked(error.message==="Original Run history is incomplete." ? error.message : "Original Run history is unavailable.");
    }
  }
  const candidateOf=row=>JSON.parse(row.snapshot).lock.candidate.candidateSha256;
  const supersededBy=db.prepare("SELECT assignment FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND supersedes=?");
  function undelivered(row) {
    return row && unclaimedReportRoute(row) && row.sending===0 && row.task_settled===0 &&
      [row.native_task,row.message,row.chat,row.reply].every(value=>value===null) &&
      !linkedPrior.get(scope,row.goal,row.revision,row.assignment) && !supersededBy.get(scope,row.goal,row.revision,row.assignment);
  }
  function confirmedSuccessor(next,history,messageId,replyId) {
    const sent=history.mail.filter(m=>m.type==="handoff" && (m.id===next.message || possibleOriginal(next,m.subject,m.body)));
    const tasks=history.tasks.filter(t=>t.id===next.native_task);
    const replies=roleAnswers(next,history.mail,next.message);
    const status=reviewReply(next,next.reply).state==="present" ? "completed" : "blocked";
    return sent.length===1 && sent[0].id===messageId && sent[0].run_id===next.run && sent[0].from_handle===next.sender &&
      sent[0].to_handle==="orca_session_id:"+next.chat && sent[0].subject===next.title && sent[0].body===next.body &&
      tasks.length===1 && tasks[0].run_id===next.run && (tasks[0].task_title??tasks[0].title)===next.title &&
      tasks[0].spec===next.body && tasks[0].status===status && replies.length>0 && replies.every(m=>m.body===next.reply) &&
      (!replyId || replies.filter(m=>m.id===replyId).length===1);
  }
  async function recoverSettledHandoff(a) {
    const row=get(a), origin=originFor(a.goalId,a.revision);
    if (!row?.sending || !row.task_settled || !row.chat || !row.reply || !nativeSession ||
        origin?.chatId!==nativeSession || row.sender!=="orca_session_id:"+nativeSession || !currentAssignment(row,baseline(a))) return;
    const history=await readRunHistory(row.run);
    const sent=history.mail.filter(m=>m.type==="handoff" && m.run_id===row.run && m.subject===row.title &&
      m.body===row.body && m.from_handle===row.sender && m.to_handle==="orca_session_id:"+row.chat);
    const message=sent[0]?.id;
    if (sent.length!==1 || !/^msg_[a-z0-9]+$/iu.test(message ?? "") || (row.message && row.message!==message) ||
        !confirmedSuccessor({...row,message},history,message) || !currentAssignment(row,baseline(a))) return;
    return {message,chat:row.chat,reply:row.reply};
  }
  async function linkUndelivered(input, {item,itemVersion,bot,pmRole,verifyItem,assertScope}) {
    const {goalId,revision,candidateSha256,links}=input;
    const origin=originFor(goalId,revision);
    if (!nativeSession || origin?.chatId!==nativeSession || origin.botId!==bot ||
        anchor(input,baseline(input))!==candidateSha256)
      throw Error("Assignment reconciliation scope changed");
    const snapshot=links.map(link=>{
      const prior=get({...input,assignmentId:link.assignmentId});
      const next=get({...input,assignmentId:link.successorId});
      if (!undelivered(prior) || !next || !currentAssignment(next,baseline(input)) ||
          prior.role!==next.role || prior.bot!==next.bot || next.bot!==binding(next.role).botId ||
          candidateOf(prior)!==candidateSha256 || candidateOf(next)!==candidateSha256 ||
          next.sender!=="orca_session_id:"+nativeSession || next.sending!==1 || next.task_settled!==1 ||
          !next.native_task || !next.chat || next.message!==link.messageId || !next.reply ||
          (next.role==="ot" ? JSON.parse(next.reply).disposition!=="blocked" || reviewReply(next,next.reply).state!=="blocked"
            : !formalPmRoles.includes(next.role) || (pmRole && next.role!==pmRole) || !verifiedReply(next)))
        throw Error("Undelivered assignment or collected successor is unproven");
      return {link,prior,next};
    });
    if (new Set(snapshot.map(entry=>entry.next.role)).size!==2 || !snapshot.some(entry=>entry.next.role==="ot"))
      throw Error("Reconcile one formal PM and one blocked OT");
    const histories=new Map();
    for (const {prior,next} of snapshot)
      for (const run of [prior.run,next.run])
        if (!histories.has(run)) histories.set(run,await readRunHistory(run));
    const audits=[];
    for (const {link,prior,next} of snapshot) {
      const original=histories.get(prior.run), successor=histories.get(next.run);
      if (!(await inspectReportRoute(prior,original)).canSupersede)
        throw Error("Original Run contains an assignment receipt");
      if (!confirmedSuccessor(next,successor,link.messageId,link.replyId) ||
          [...original.receipts,...successor.receipts].some(id=>!validArchiveReference(id)))
        throw Error("Collected successor receipts are unproven or conflicting");
      const audit=history=>({requests:history.receipts,taskCount:history.tasks.length,messageCount:history.mail.length});
      audits.push({originalRun:prior.run,original:audit(original),successorRun:next.run,successor:audit(successor),
        taskId:next.native_task,messageId:link.messageId,replyId:link.replyId,replySha256:sha256(Buffer.from(next.reply)),
        originalSpecSha256:sha256(Buffer.from(prior.body)),successorSpecSha256:sha256(Buffer.from(next.body))});
    }
    if (!await verifyItem()) throw Error("Item changed before reconciliation");
    return transaction(()=>{
      assertScope();
      const insert=db.prepare("INSERT INTO runtime_undelivered_assignment_link VALUES(?,?,?,?,?,?,?,?,?,?)");
      return snapshot.map(({link,prior,next},index)=>{
        if (!undelivered(get({...input,assignmentId:prior.assignment})) ||
            JSON.stringify(prior)!==JSON.stringify(get({...input,assignmentId:prior.assignment})) ||
            JSON.stringify(next)!==JSON.stringify(get({...input,assignmentId:next.assignment})) ||
            !currentAssignment(next,baseline(input)) || (next.role==="ot" && forGoal(goalId,revision).some(row=>
              row.role==="ot" && row.assignment!==next.assignment && !unclaimedReportRoute(row) &&
              currentAssignment(row,baseline(input))))) throw Error("Assignment changed before reconciliation");
        insert.run(scope,goalId,revision,prior.assignment,next.assignment,next.role,candidateSha256,item,nativeSession,
          JSON.stringify({...audits[index],itemVersion,observedAt:Date.now()}));
        return {assignmentId:prior.assignment,successorId:link.successorId};
      });
    });
  }
  function linkedBlockedOt(a,item) {
    const row=get({...a,assignmentId:a.supersedes});
    const link=linkedOt.get(scope,a.goalId,a.revision,anchor(a,baseline(a)));
    if (!link || link.item!==item || link.chat!==nativeSession || !row?.reply || row.task_settled!==1 || row.sending!==1)
      return;
    const review=reviewReply(row,row.reply);
    let disposition;
    try { disposition=JSON.parse(row.reply)?.disposition; } catch { /* Incomplete replies are eligible for independent review. */ }
    const verdict=stagedVerdict(row);
    if (disposition==="needs_owner" ||
        (review.state==="present" && verdict?.verdict==="PASS" && hasDocumentedOtEvidence(verdict))) return;
    // 이전 배정과 같은 후보·역할·발신자를 따라 최초 대조 영수증까지 확인한다.
    const visited=new Set();
    for (let prior=row; prior && !visited.has(prior.assignment); prior=get({...a,assignmentId:prior.supersedes})) {
      if (prior.role!=="ot" || prior.bot!==row.bot || prior.sender!=="orca_session_id:"+nativeSession ||
          candidateOf(prior)!==link.candidate) return;
      if (prior.assignment===link.successor) return link.candidate;
      visited.add(prior.assignment);
      if (!prior.supersedes) return;
    }
  }
  async function verifyLinkedHistory(a,candidate) {
    const links=db.prepare("SELECT * FROM runtime_undelivered_assignment_link WHERE scope=? AND goal=? AND revision=? AND candidate=?")
      .all(scope,a.goalId,a.revision,candidate);
    const histories=new Map();
    async function history(run) {
      if (!histories.has(run)) histories.set(run,await readRunHistory(run));
      return histories.get(run);
    }
    for (const link of links) {
      const prior=get({...a,assignmentId:link.assignment}), next=get({...a,assignmentId:link.successor});
      const audit=JSON.parse(link.receipt);
      if (!(await inspectReportRoute(prior,await history(prior.run))).canSupersede ||
          !confirmedSuccessor(next,await history(next.run),audit.messageId,audit.replyId)) return false;
    }
    const previous=get({...a,assignmentId:a.supersedes});
    return previous && confirmedSuccessor(previous,await history(previous.run),previous.message);
  }
  // 보내는 도중 대화가 끊기면 sending만 남아, 전달되지 않았는데도 일하는 중으로 보인다(2026-12-23 Item 250).
  // Run의 메일 전체와 담당 봇의 대화에 이 배정이 없을 때만 보내지 않은 배정으로 본다. 확인하지 못하면 그대로 둔다.
  async function lostBeforeDelivery(row) {
    if (!row?.sending || row.role==="ot" || !row.native_task || row.message!==null || row.reply!==null ||
        Date.now()-(row.sending_at ?? 0)<60_000) return false;
    try {
      const limit=5000;
      // 본문을 뺀 목록이라 메일이 많은 Run도 읽기 한도를 넘지 않는다.
      const inbox=await call(["orchestration","inbox","--environment","local","--run",row.run,"--limit",String(limit),"--json"]);
      const mail=inbox?.ok && inbox.result?.messages;
      if (!Array.isArray(mail) || mail.length>=limit || [inbox,inbox.result].some(page=>page.nextCursor || page.hasMore || page.truncated) ||
          mail.some(m=>m.type==="handoff" && m.subject===row.title)) return false;
      return !(await botChats(row)).some(chat=>matchingTitle(chat,row.title));
    } catch { return false; }
  }
  const releaseLost=row=>db.prepare(`UPDATE runtime_assignment SET sending=0,sending_at=NULL,chat=NULL
    WHERE scope=? AND goal=? AND revision=? AND assignment=? AND sending=1 AND sending_at IS ? AND message IS NULL AND reply IS NULL`)
    .run(scope,row.goal,row.revision,row.assignment,row.sending_at);
  async function predecessor(a) {
    const sent=get({...a,assignmentId:a.supersedes});
    if (await lostBeforeDelivery(sent)) releaseLost(sent);
    const prior=get({...a,assignmentId:a.supersedes});
    if (!prior || prior.assignment===a.assignmentId || linkedPrior.get(scope,prior.goal,prior.revision,prior.assignment) ||
        followups.successorOf(prior) || ((a.defect || prior.role==="ot") && prior.role!==a.role))
      throw Error("Invalid predecessor");
    const stale=!currentAssignment(prior,baseline(a));
    const priorOt=prior.role==="ot" ? stagedVerdict(prior) : undefined;
    const requiresResolution=priorOt && (priorOt.verdict!=="PASS" || !hasDocumentedOtEvidence(priorOt));
    const misrouted=unclaimedReportRoute(prior);
    if (misrouted) {
      const priorRoute=await inspectReportRoute(prior);
      if (!priorRoute.canSupersede) throw Error(priorRoute.reason);
    }
    if (!a.defect && !stale && !legacyUnsent(prior) && !misrouted && !requiresResolution && !(prior.role!=="ot" && neverSent(prior)) &&
        (prior.reply ? reviewReply(prior,prior.reply).state==="present" : !await endedWithoutReply(prior)))
      throw Error("Collect a blocked or incomplete handoff before reassigning");
    if (db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND supersedes=?")
        .get(scope,a.goalId,a.revision,a.supersedes)) throw Error("Assignment already replaced");
  }
  async function assignmentTitle(a, origin, projectRef) {
    let project = projectRef ?? producer.projectId;
    if (origin && !projectRef) {
      const list = await call(["bot","chats","--environment","local","--bot",origin.botId,"--json"]).catch(()=>null);
      const chat = list?.ok && list.result.chats.find(c=>c.id===origin.chatId);
      if (chat && !chat.home && !chat.closed && chat.title) project = chat.title;
    }
    return formatSessionName(a.role,project,a.taskTitle,randomUUID());
  }
  function canContinue(a) {
    if (a.continueFrom===undefined) return true;
    const prior=get({...a,assignmentId:a.continueFrom});
    return Boolean(prior?.reply && prior.role===a.role && prior.bot===binding(a.role).botId);
  }
  const previousReworks=db.prepare(`SELECT a.*,e.value AS evidence FROM runtime_assignment a
    JOIN core_candidate c ON c.owner=? AND c.project=? AND c.goal=a.goal AND c.revision=a.revision
      AND c.hash=json_extract(a.defect,'$.candidate')
    JOIN core_evidence e ON e.candidate=c.sequence AND e.id=json_extract(a.defect,'$.evidenceId')
    WHERE a.scope=? AND a.goal=? AND a.revision=? AND a.role=? AND a.bot=? AND c.hash=?
    ORDER BY a.sending DESC,a.rowid`);
  const normalizeInstructions=value=>value.normalize("NFC").replace(/\r\n/g,"\n").trim();
  function previousRework(a, evidence, b, pin, unavailable) {
    if (!evidence) return;
    const rows=previousReworks.all(producer.ownerId,producer.projectId,scope,a.goalId,a.revision,a.role,b.botId,a.defect.candidate);
    return rows.find(row=>{
      if (row.assignment===unavailable?.assignment && row.native_task===unavailable.native_task &&
          !row.sending && !stoppedTask.get(scope,row.goal,row.revision,row.assignment) &&
          !linkedPrior.get(scope,row.goal,row.revision,row.assignment) &&
          !supersededBy.get(scope,row.goal,row.revision,row.assignment)) return false;
      const original=JSON.parse(row.evidence);
      const [,instructions,skill]=JSON.parse(row.input);
      const primary=JSON.parse(row.snapshot).lock.selected.find(({usage})=>usage==="primary");
      return original.verdict==="FAIL" && original.testId===evidence.testId && original.sourceRef===evidence.sourceRef &&
        original.expected===evidence.expected && original.observed===evidence.observed &&
        skill===a.skill && primary?.sha256===pin.sha256 &&
        normalizeInstructions(instructions)===normalizeInstructions(a.instructions);
    });
  }
  // The owner can change a bot's agent in Orca at any time, so record what it runs on now.
  async function observedProvider(b) {
    const listed=await call(["bot","list","--environment","local","--json"]).catch(()=>undefined);
    return (listed?.ok && listed.result?.bots?.find(bot=>bot.id===b.botId)?.agent) || null;
  }
  async function unavailableReworkChat(a,row) {
    if (a.separateChat!==true || a.supersedes!==row.assignment || row.sending || !row.native_task ||
        row.role==="ot" || stoppedTask.get(...key({...a,assignmentId:row.assignment}))) return false;
    const spec=JSON.parse(row.body);
    if (spec.separateChat) return false;
    const prior=continuationPredecessor({...a,assignmentId:row.assignment},row,spec);
    if (!prior?.sending) return false;
    const chat=await findChat(prior).catch(()=>undefined);
    if (!chat) return false;
    const list=await call(["bot","chats","--environment","local","--bot",row.bot,"--json"]).catch(()=>undefined);
    if (!list?.ok || !Array.isArray(list.result?.chats)) return false;
    const matches=list.result.chats.filter(candidate=>candidate.id===chat);
    return matches.length===1 && matches[0].closed===true;
  }
  function duplicateRework(row) {
    const duplicate={state:"duplicate",assignmentId:row.assignment};
    if (row.reply!==null) return {...duplicate,outcome:{state:"replied",chat:row.chat,reply:row.reply,
      outputReview:reviewReply(row,row.reply),taskSettled:Boolean(row.task_settled)}};
    const stopped=stoppedTask.get(scope,row.goal,row.revision,row.assignment);
    if (stopped) return {...duplicate,outcome:{state:stopped.settled ? "blocked" : "unknown",
      reason:stopped.reason,taskId:stopped.task,taskSettled:Boolean(stopped.settled)}};
    return {...duplicate,outcome:{state:row.message ? "sent" : "unknown",message:row.message}};
  }
  async function assign(a, evidence, recursed) {
    validateAssignmentInput(a);
    if (a.role==="technical_research" || a.role==="secretary") throw Error("Role requires direct owner interaction");
    const b=binding(a.role), goal=baseline(a);
    const inputValues=[a.role,a.instructions,a.skill,a.defect ?? null,a.supersedes ?? null];
    if (a.taskTitle!==undefined || a.separateChat===true || a.continueFrom!==undefined)
      inputValues.push(a.taskTitle ?? null,a.separateChat===true,a.continueFrom ?? null);
    const input=JSON.stringify(inputValues);
    if (evidence && nativeSession && originFor(a.goalId,a.revision)?.chatId!==nativeSession)
      throw Error("Register this secretary chat before dispatch");
    const old=get(a);
    if (old) {
      if (old.input!==input) throw Error("Assignment ID reused");
      if (evidence && !nativeSession) await verifyCoordinatorTerminal();
      if (!recursed && await lostBeforeDelivery(old)) releaseLost(old);
      // 재귀로 들어온 호출(동시 예약에서 진 쪽, 재작업 확인)은 다른 호출이 아직 Task를 만드는 중일 수 있으므로 만들지 않는다.
      return collect(a,!recursed);
    }
    const pin=b.skills?.[a.skill];
    if (!pin || !isAbsolute(pin.path)) throw Error("Select an approved skill for "+a.role+": "+Object.keys(b.skills??{}).join(", "));
    const candidateSha256=anchor(a,goal);
    if (a.defect && a.defect.candidate!==candidateSha256) throw Error("Defect assignment is stale");
    function requireCurrentInput() {
      if (baseline(a)!==goal || anchor(a,goal)!==candidateSha256) throw Error("Assignment input changed");
    }
    const previous=previousRework(a,evidence,b,pin);
    let unavailable;
    const recheckRework=()=>transaction(()=>{
      requireCurrentInput();
      return previousRework(a,evidence,b,pin,unavailable);
    });
    if (previous) {
      if (previous.assignment===a.assignmentId) return assign(a,evidence,true);
      if (!nativeSession) await verifyCoordinatorTerminal();
      if (await unavailableReworkChat(a,previous)) unavailable=previous;
      const duplicate=recheckRework();
      if (duplicate?.assignment===a.assignmentId) return assign(a,evidence,true);
      if (duplicate) return duplicateRework(duplicate);
    }
    if (a.supersedes) {
      try { await predecessor(a); }
      catch (error) {
        const duplicate=unavailable && recheckRework();
        if (duplicate?.assignment===a.assignmentId) return assign(a,evidence,true);
        if (duplicate) return duplicateRework(duplicate);
        throw error;
      }
    }
    const purpose=purposeOf(a,goal,Boolean(a.supersedes || a.defect || a.assignmentId.startsWith("item-repair-")));
    if (!canContinue(a)) throw Error("Continue from a replied assignment for the same goal and role");
    const successor=a.role==="ot" && linkedOt.get(scope,a.goalId,a.revision,candidateSha256)?.successor;
    if (successor && (!a.supersedes || !await beforeAssignmentSend?.(a,{requireRepair:true})))
      throw Error("Use the authorized Item repair for the linked blocked OT");
    // 후보에 실패한 독립 시험이 적혀 있으면 같은 후보로는 합격할 수 없다. 검수를 돌린 뒤가 아니라 보내기 전에 알린다.
    const failedHere=a.role==="ot" && !successor && candidateSha256 && db.prepare(`SELECT DISTINCT json_extract(e.value,'$.testId') AS testId
      FROM core_evidence e JOIN core_candidate c ON c.sequence=e.candidate WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=? AND c.hash=?
      AND json_extract(e.value,'$.verdict')='FAIL' AND json_extract(e.value,'$.testId') GLOB 'ot:*'`)
      .all(producer.ownerId,producer.projectId,a.goalId,a.revision,candidateSha256);
    if (failedHere?.length) throw Error("This candidate already failed "+failedHere.map(({testId})=>testId).join(", ")+
      ", so it cannot pass a retest. Register the corrected files, including changed tools and documents, with replace_candidate and then assign the review");
    const candidate={ownerId:producer.ownerId,goalId:a.goalId,revision:a.revision,candidateSha256};
    const identity={ownerId:producer.ownerId,roleId:a.role,botId:b.botId};
    const lock=await prepareRoleRun(ports.profiles,producer,{candidate,identity,
      projectRevision:b.projectRevision,permissionRef:b.permissionRef,primary:{source:a.skill,bytes:readFileSync(pin.path),sha256:pin.sha256},supporting:[]},
      new Set(Object.keys(b.skills)));
    const memories=await ports.experiences.listVerified(producer,identity);
    if (memories.kind!=="ok") throw Error("Verified experience lookup unavailable");
    // Orca reports the bot's provider here. The model and effort are unproven until a native receipt.
    const observed={provider:await observedProvider(b),model:null,effort:null};
    const wording=[a.taskTitle,JSON.parse(goal).objective,a.instructions].filter(Boolean).join(" ");
    // 계획의 기본값대로 검증 경험은 이 배정과 관련 있는 것부터 최대 5개, 글자 합 6000자(약 2000토큰) 안에서만 넣는다.
    let budget=6000;
    const injected=closest(memories.value,record=>record.statement,wording,{limit:5,background:recentWording(db,scope)}).filter(record=>(budget-=record.statement.length)>=0);
    const snapshot=JSON.stringify({lock,observed,experiences:injected});
    const origin=originFor(a.goalId,a.revision);
    const registered=JSON.parse(goal);
    const projectRef=projectRefFor(a.goalId);
    const title=a.taskTitle===undefined
      ? formatRoleSubject(a.role,registered.objective,a.role==="ot" ? undefined : b.displayName)
      : await assignmentTitle(a,origin,projectRef);
    const sessionName=a.taskTitle===undefined ? formatSessionName(a.role,projectRef??producer.projectId,registered.objective,randomUUID()) : title;
    const replyTo=origin && "orca_session_id:"+origin.chatId;
    const stageRecord=a.role==="wiki" ? {goal:registered,assignments:list(a.goalId,a.revision),
      candidate:db.prepare("SELECT hash FROM core_candidate WHERE owner=? AND project=? AND goal=? AND revision=? ORDER BY sequence DESC LIMIT 1")
        .get(producer.ownerId,producer.projectId,a.goalId,a.revision)?.hash ?? null} : undefined;
    const otEdition=a.role==="ot" && db.prepare(`SELECT request FROM runtime_editions
      WHERE scope=? AND goal=? AND revision=? AND receipt IS NOT NULL AND revoked=0`).get(scope,a.goalId,a.revision);
    const otManifest=otEdition ? JSON.parse(otEdition.request).manifest : undefined;
    let otEvaluation, sinceReview;
    if (otManifest?.candidateSha256===candidateSha256) {
      const failedOtTests=db.prepare(`SELECT DISTINCT json_extract(e.value,'$.testId') AS testId
        FROM core_evidence e JOIN core_candidate c ON c.sequence=e.candidate
        WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=?
        AND json_extract(e.value,'$.verdict')='FAIL'
        AND json_extract(e.value,'$.testId') GLOB 'ot:*' ORDER BY testId`)
        .all(producer.ownerId,producer.projectId,a.goalId,a.revision).map(({testId})=>testId);
      otEvaluation={
        target:{goalId:a.goalId,revision:a.revision,candidateSha256},
        testIds:[...new Set([...registered.requiredTestIds.filter(id=>id.startsWith("ot:")),...failedOtTests])],
        toolServer:"agent-one-ot",
      };
      sinceReview=changedSinceReview(db,scope,a,otManifest);
    }
    requireCurrentInput();
    const {runId,senderHandle}=await assignmentRoute(a);
    const carried=await carryOver(a,{role:a.role,bot:b.botId,run:runId,sender:senderHandle,supersedes:a.supersedes ?? null},
      {replyTo,anchor:candidateSha256,continueFrom:a.continueFrom},observed.provider);
    const jsonTransport=" Pass the UTF-8 JSON through Orca reply --body-file so shell quoting cannot alter it.";
    const returnFormat=(otEvaluation
      ? [
        "In this assigned Orca chat, use this installation's bot-owned evaluator endpoint, normally named agent-one-ot.",
        "The tool name alone does not identify the project or installation.",
        "Use read-only inspect with otEvaluation.target and otManifest and confirm the exact candidate before writing evidence.",
        "If the endpoint is unregistered, its project or assigned-chat context cannot be confirmed, or it reports a missing or different edition, use this installation's configured signed evaluator launcher from the current chat's native shell and repeat only the read-only check.",
        "Do not retry a rejected evidence or verdict write through another connector.",
        "For each listed ID, set evidence.testId to that exact value and evidence.id to a distinct observation identifier.",
        "If no test IDs are listed, choose an independent scenario, for example evidence.testId=ot:reopen and evidence.id=observation-reopen-1.",
        "Every evidence.testId you record must start with ot:. To check a goal criterion such as V3-169-01, record it as ot:V3-169-01.",
        "Set ot.evidenceIds to the actual recorded observation IDs.",
        "The target and test IDs in otEvaluation take precedence over field names and IDs in coordinator instructions.",
        "Answer the original Orca handoff with one JSON object containing disposition (ready, blocked or needs_owner) and requiredOutputs.",
        "Use ready once the evaluation verdict is registered, whatever the verdict, including UNPROVEN.",
        "In requiredOutputs set candidate_id to the exact 64-character candidate hash and nothing else, verdict to the registered verdict, and evidence_refs to an array including the cited evidence IDs. Describe the reviewed files in observed.",
        "Use blocked or needs_owner with a reason when no verdict could be registered because the correct endpoint or testing is unavailable.",
      ].join(" ")
      : "Answer the original Orca handoff with one JSON object containing disposition (ready, blocked or needs_owner), requiredOutputs, and reason for a blocker. For small deliverables return files as [{path,base64}] inline from the produced bytes; Do not guess a project or NAS write path. Wiki: record the supplied stage facts and query authorized originals; distinguish a pre-submission lookup from a verified post-archive source.")+jsonTransport;
    const reviewed=a.role==="ot" && !otEvaluation ? reviewedCommit(db,scope,a) : undefined;
    // 켜진 프로젝트에서는 짧은 분담과 기능 기록장을 쓴다. 감사와 독립 검수에는 앞선 판단이 섞이지 않게 싣지 않는다.
    const notes=notedRoles.includes(a.role) ? await notesFor?.({projectRef,text:wording}) : undefined;
    const team=notes ? compactTeamRule(a.role) : teamRule(a.role), timeAllotted=allotTime(db,scope,a);
    const earlier=formalPmRoles.includes(a.role) ? earlierWork(db,scope,a.goalId,projectNames(projectRef),a.role) : [];
    const library=formalPmRoles.includes(a.role) ? libraryChat?.() : undefined;
    const handoff=formalPmRoles.includes(a.role) ? {...(earlier.length && {earlierWork:earlier}),...((earlier.length || library) && {askRule}),...(library && {libraryChat:library,libraryRule}),handoffFile:handoffFile(a.assignmentId),handoffRule,workspaceRule,operationRule,releaseRule,...(shipsRelease?.(a.goalId) && {releaseRunRule}),...(team && {teamRule:team}),...(notes && {teamNote:handoffFile(a.assignmentId),...notes})} : {};
    const body=JSON.stringify({projectBrief:readProjectBrief(briefDirectory,producer.ownerId,producer.projectId,projectNames(projectRef)[0]),
      projectRef,goal:registered,assignment:a.assignmentId,correlationId:randomUUID(),instructions:a.instructions,...purpose,defect:a.defect,replyTo,stageRecord,sessionName,
      terminalCoordinator:!nativeSession && origin ? terminalHandle : undefined,itemRule,voiceRule,tempRule,
      ...(a.role!=="ot" && a.role!=="audit_pm" && {premiseRule}),
      ...memoryFor?.({role:a.role,goalId:a.goalId,projectRef,text:wording}),
      ...(timeAllotted && {timeAllotted,timeRule}),
      anchor:candidateSha256,separateChat:a.separateChat===true || undefined,continueFrom:a.continueFrom,...carried,...handoff,
      ...(a.role==="ot" && {reviewRule:sinceReview ? againReviewRule : (reviewed ? againCommitRule : firstReviewRule)+(otEvaluation ? "" : " "+reviewedCommitRule),...(reviewed && {reviewedCommit:reviewed})}),...(sinceReview && {changedSinceReview:sinceReview}),
      ...(otEvaluation && {otManifest,otEvaluation}),profile:JSON.parse(snapshot),returnFormat});
    requireCurrentInput();
    const createTask=["orchestration","task-create","--environment","local",...senderArgs(senderHandle),
      "--run",runId,"--task-title",title,"--spec-file","-","--full","--json"];
    await call.prepare?.(createTask);
    if (successor && (!await verifyLinkedHistory(a,candidateSha256) || !await beforeAssignmentSend(a,{requireRepair:true})))
      throw Error("The original assignment history changed before the independent retest");
    if (!successor && beforeAssignmentSend && !await beforeAssignmentSend(a)) throw Error("Item changed before task creation");
    const reserve=()=>{
      if (get(a)) return {existing:true};
      if (evidence) requireCurrentInput();
      const duplicate=previousRework(a,evidence,b,pin,unavailable);
      if (duplicate) return {duplicate};
      const fresh=db.prepare(`INSERT INTO runtime_assignment(scope,goal,revision,assignment,role,bot,title,body,input,snapshot,run,sender,defect,supersedes) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE (?='wiki' OR NOT EXISTS(
          SELECT 1 FROM core_candidate c JOIN core_acceptance ac ON ac.candidate=c.sequence
          WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=?))
          AND NOT EXISTS(SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND supersedes=?)
          AND NOT EXISTS(SELECT 1 FROM runtime_undelivered_assignment_link WHERE scope=? AND goal=? AND revision=? AND assignment=?)
          AND NOT EXISTS(SELECT 1 FROM runtime_undelivered_assignment_link
            WHERE scope=? AND goal=? AND revision=? AND candidate=? AND role='ot' AND ?='ot' AND successor IS NOT ?)
          AND (SELECT max(revision) FROM core_goal WHERE owner=? AND project=? AND goal=?)=?
          ON CONFLICT DO NOTHING`)
        .run(...key(a),a.role,b.botId,title,body,input,snapshot,runId,senderHandle,a.defect ? JSON.stringify(a.defect) : null,a.supersedes??null,a.role,producer.ownerId,producer.projectId,a.goalId,a.revision,
          scope,a.goalId,a.revision,a.supersedes??null,...key({...a,assignmentId:a.supersedes??null}),
          scope,a.goalId,a.revision,candidateSha256,a.role,successor || null,producer.ownerId,producer.projectId,a.goalId,a.revision);
      if (!fresh.changes) {
        if (get(a)) return {existing:true};
        throw Error("Goal is accepted or superseded");
      }
      return {};
    };
    const reservation=evidence ? transaction(reserve) : reserve();
    if (reservation.existing) return assign(a,evidence,true);
    if (reservation.duplicate) return duplicateRework(reservation.duplicate);
    try {
      const created=await call(createTask,Buffer.from(body));
      const task=created?.result?.task;
      if (created?.ok && task?.run_id===runId && /^task_[a-z0-9]+$/i.test(task.id)) {
        const saved=db.prepare("UPDATE runtime_assignment SET native_task=? WHERE scope=? AND goal=? AND revision=? AND assignment=? AND native_task IS NULL")
          .run(task.id,...key(a));
        // 다른 호출이 먼저 Task를 기록했으면 방금 만든 것은 보내지 않은 채 남지 않게 닫는다.
        if (!saved.changes) await writeNativeStatus({...get(a),native_task:task.id},"blocked","Agent-One: replaced before delivery by the same assignment's earlier Task").catch(()=>{});
      }
    } catch { /* Reconcile by immutable title and spec before any handoff. */ }
    if (a.supersedes) await retireUnsent(get({...a,assignmentId:a.supersedes}),a.assignmentId);
    // 방금 Task 생성을 시도했으므로 이 호출에서는 다시 만들지 않는다. 같은 ID로 assign_role을 다시 부를 때만 만든다.
    return collect(a);
  }
  // A handoff that never left Agent-One must not stay ready in Orca after its replacement.
  async function retireUnsent(row,successor) {
    if (row.role!=="ot" && neverSent(row) && row.native_task)
      await writeNativeStatus(row,"blocked","Agent-One: replaced before delivery by "+successor).catch(()=>{});
  }
  const earlierAssignment=db.prepare(`SELECT prior.* FROM runtime_assignment prior
    JOIN runtime_assignment current ON current.scope=prior.scope AND current.goal=prior.goal
    WHERE current.scope=? AND current.goal=? AND current.revision=? AND current.assignment=?
      AND prior.role=current.role AND prior.bot=current.bot AND prior.run=current.run AND prior.sender=current.sender
      AND prior.rowid<current.rowid AND json_extract(prior.body,'$.separateChat') IS NOT 1
      AND (prior.revision=current.revision OR prior.sending=1)
      AND json_extract(prior.body,'$.replyTo') IS json_extract(current.body,'$.replyTo')
      AND (prior.role!='audit_pm' OR json_extract(prior.body,'$.anchor')=json_extract(current.body,'$.anchor'))
    ORDER BY prior.rowid DESC LIMIT 1`);

  const latestPeer=db.prepare(`SELECT * FROM runtime_assignment WHERE scope=? AND goal=? AND role=? AND bot=? AND run=? AND sender=?
    AND json_extract(body,'$.separateChat') IS NOT 1 AND (revision=? OR sending=1) AND json_extract(body,'$.replyTo') IS ?
    AND (role!='audit_pm' OR json_extract(body,'$.anchor')=?) ORDER BY rowid DESC LIMIT 1`);
  async function endedWithoutReply(row) {
    if (!row.sending || row.reply!==null) return false;
    const chat=await findChat(row).catch(()=>undefined);
    if (!chat || await mailboxReply(row,chat)) return false;
    if (await closedChat(row,chat)) return true;
    // A final answer that was not collected yet is work, not an ending without reply.
    const trace=await readAssignmentTrace(row,chat);
    return Boolean(trace?.done && !trace.answer);
  }
  async function closedChat(row,chat) {
    const list=await call(["bot","chats","--environment","local","--bot",row.bot,"--json"]).catch(()=>undefined);
    return list?.ok && Array.isArray(list.result?.chats) && list.result.chats.some(one=>one.id===chat && one.closed===true);
  }
  // An assignment that ended without a reply carries the card of the last earlier one that answered.
  function lastAnswered(row) {
    for (let at=row; at; ) {
      if (at.reply!==null) return at;
      const earlier=at.supersedes ?? JSON.parse(at.body).continueFrom;
      at=earlier ? get({goalId:at.goal,revision:at.revision,assignmentId:earlier}) : undefined;
    }
    return row;
  }
  // 한 대화가 이어받는 배정이 쌓이면 매 호출마다 다시 읽는 문맥이 커진다. 회신한 배정이 이만큼 쌓인 대화는 인계 카드와 함께 새 대화로 넘긴다.
  const answeredInChat=db.prepare("SELECT count(*) AS n FROM runtime_assignment WHERE scope=? AND bot=? AND chat=? AND reply IS NOT NULL");
  // A closed chat, a changed provider, an unanswered ending or a long chat moves the work to a new chat with its handoff.
  async function carryOver(a,row,spec,provider) {
    if (a.role==="ot") return {};
    const named=a.supersedes ?? a.continueFrom;
    let prior=named ? get({...a,assignmentId:named}) : a.separateChat ? undefined :
      latestPeer.get(scope,a.goalId,row.role,row.bot,row.run,row.sender,a.revision,spec.replyTo ?? null,spec.anchor);
    if (a.supersedes && prior && prior.role!=="ot" && neverSent(prior)) {
      // The replaced handoff left no chat, so continue from the last work that was delivered.
      while (prior && neverSent(prior)) {
        const earlier=prior.supersedes ?? JSON.parse(prior.body).continueFrom;
        prior=earlier && get({...a,assignmentId:earlier});
      }
      return {newChat:"never_sent",...(prior && {previousWork:previousWork(lastAnswered(prior))})};
    }
    if (!prior?.sending || prior.role==="ot") return {};
    if (a.separateChat || (named && !continuationPredecessor(a,row,spec))) return {previousWork:previousWork(prior)};
    const chat=await findChat(prior).catch(()=>undefined);
    const before=JSON.parse(prior.snapshot).observed?.provider;
    const newChat=chat && prior.reply!==null && await closedChat(prior,chat) ? "closed"
      : prior.reply!==null && before && provider && before!==provider ? "provider_changed"
      : a.supersedes && await endedWithoutReply(prior) ? "ended_without_reply"
      : chat && prior.reply!==null && answeredInChat.get(scope,prior.bot,chat).n>=assignmentsPerChat ? "long_chat" : undefined;
    return newChat ? {newChat,previousWork:previousWork(lastAnswered(prior))} : {};
  }
  function continuationPredecessor(a,row,spec) {
    const previousAssignment=row.supersedes ?? spec.continueFrom;
    const prior=previousAssignment ? get({...a,assignmentId:previousAssignment}) : earlierAssignment.get(...key(a));
    if (prior && previousAssignment && (prior.role!==row.role || prior.bot!==row.bot || prior.run!==row.run ||
        prior.sender!==row.sender || JSON.parse(prior.body).replyTo!==spec.replyTo ||
        ((row.role==="audit_pm" || (row.supersedes && prior.reply===null)) && JSON.parse(prior.body).anchor!==spec.anchor))) return;
    return prior;
  }
  async function continuationChat(a,row) {
    const spec=JSON.parse(row.body);
    if (spec.separateChat || spec.newChat || row.role==="ot") return {chat:null};
    const prior=continuationPredecessor(a,row,spec);
    if (!prior) return {chat:null};
    if (!prior.sending) return row.supersedes && legacyUnsent(prior) ? {chat:null} : {state:"unknown"};

    const chat=await findChat(prior);
    if (!chat) return {state:"unknown"};
    const list=await call(["bot","chats","--environment","local","--bot",row.bot,"--json"]);
    if (!list?.ok || !Array.isArray(list.result?.chats)) return {state:"unknown"};
    const original=list.result.chats.find(candidate=>candidate.id===chat);
    if (!original || original.closed) return {state:"blocked",reason:"The original role chat closed before delivery. Use reassign_role with this assignment as supersedes to continue in a new chat."};
    if (prior.reply!==null) {
      if (!prior.task_settled) await response(prior,chat,prior.reply);
      return {chat};
    }
    const mail=await mailboxReply(prior,chat);
    if (mail?.conflict) return {state:"conflict",reason:"Different outcomes for the prior role handoff."};
    const trace=mail ? undefined : await readAssignmentTrace(prior,chat);
    const reply=mail?.body ?? (trace?.done ? trace.answer : null);
    if (reply) {
      const saved=await rememberChat({goalId:prior.goal,revision:prior.revision,assignmentId:prior.assignment},chat,reply,mail?.at,mail?.earlier);
      if (!saved || !(await response(saved,chat,saved.reply)).taskSettled) return {state:"unknown"};
      return {chat};
    }
    return trace?.done ? {state:"blocked",reason:"The original role chat ended without a verified reply."} : {state:"unknown"};
  }
  const stopReason="Original assignment history changed before handoff";
  const stopResult=row=>`Agent-One: ${stopReason} (${row.assignment})`;
  async function unsentNativeTask(row) {
    const {tasks,mail}=await readRunHistory(row.run);
    const matches=tasks.filter(task=>task.id===row.native_task || possibleOriginal(row,task.task_title??task.title,task.spec));
    const [task]=matches;
    if (matches.length!==1 || task.id!==row.native_task || task.run_id!==row.run ||
        (task.task_title??task.title)!==row.title || task.spec!==row.body ||
        task.dispatch_id || task.active_dispatch_id || mail.some(m=>m.task_id===task.id ||
          (m.type==="handoff" && possibleOriginal(row,m.subject,m.body)))) return;
    return task;
  }
  async function writeNativeStatus(row,status,result) {
    try {
      await call(["orchestration","task-update","--environment","local","--run",row.run,...senderArgs(row.sender),
        "--id",row.native_task,"--status",status,"--result",result,"--full","--json"]);
    } catch { /* Only an independent read can confirm a lost status response. */ }
    return unsentNativeTask(row);
  }
  async function settleStoppedTask(a,row,record) {
    senderArgs(row.sender);
    const current=get(a);
    if (!current || current.sending!==0 || current.native_task!==row.native_task ||
        current.message!==null || current.chat!==null || current.reply!==null ||
        (record && (record.run!==current.run || record.task!==current.native_task))) return false;
    let task=await unsentNativeTask(current);
    if (!record) {
      if (task?.status!=="ready" || !current.native_task) return false;
      const fence=db.prepare(`INSERT INTO runtime_stopped_repair_task(scope,goal,revision,assignment,run,task,reason,stopped_at)
        SELECT scope,goal,revision,assignment,run,native_task,?,? FROM runtime_assignment
        WHERE scope=? AND goal=? AND revision=? AND assignment=? AND sending=0 AND native_task=?
          AND message IS NULL AND chat IS NULL AND reply IS NULL ON CONFLICT DO NOTHING`)
        .run(stopReason,Date.now(),...key(a),row.native_task);
      if (!fence.changes) return false;
    }
    if (!record?.settled && !record?.approval && task?.status==="ready" && !task.result) {
      const now=Date.now();
      const claim=db.prepare(`UPDATE runtime_stopped_repair_task SET settling_at=?
        WHERE scope=? AND goal=? AND revision=? AND assignment=? AND settled=0 AND approval IS NULL
        AND (settling_at IS NULL OR settling_at<?)`).run(now,...key(a),now-120_000);
      if (!claim.changes) return false;
      try {
        task=await unsentNativeTask(current);
        if (task?.status==="ready" && !task.result) task=await writeNativeStatus(current,"blocked",stopResult(current));
      } finally {
        db.prepare(`UPDATE runtime_stopped_repair_task SET settling_at=NULL
          WHERE scope=? AND goal=? AND revision=? AND assignment=? AND settling_at=?`).run(...key(a),now);
      }
    }
    if (task?.status!=="blocked" || task.result!==stopResult(current)) return false;
    db.prepare(`UPDATE runtime_stopped_repair_task SET settled=1 WHERE scope=? AND goal=? AND revision=? AND assignment=?
      AND run=? AND task=? AND approval IS NULL`).run(...key(a),current.run,current.native_task);
    return true;
  }
  async function resumeStoppedTask(a,approval,verifyApproval) {
    const row=get(a), stopped=stoppedTask.get(...key(a));
    if (!row || !stopped || stopped.approval || row.sending!==0 || row.message!==null || row.chat!==null ||
        row.reply!==null || row.native_task!==stopped.task || row.run!==stopped.run) return {state:"unknown"};
    if (!stopped.settled && !await settleStoppedTask(a,row,stopped)) return {state:"unknown"};
    const delivered=await deliver(a,row,{approval,verifyApproval});
    if (delivered!==true) return delivered || {state:"unknown"};
    const sent=get(a);
    return sent.sending===1 && sent.message ? {state:"sent",message:sent.message} : {state:"unknown"};
  }
  async function recoverPreparedTask(a,row=get(a)) {
    if (!row || row.sending || row.role!=="ot" || !row.supersedes || !row.native_task || !nativeSession ||
        row.sender!=="orca_session_id:"+nativeSession || !linkedOt.get(scope,row.goal,row.revision,candidateOf(row)) ||
        !await beforeAssignmentSend?.(a,{settleOnly:true})) return;
    // 원래 이력이 완전히 읽힌 뒤에만 확정 미발신 Task의 차단 상태를 정산한다.
    await verifyLinkedHistory({...a,supersedes:row.supersedes},candidateOf(row));
    await settleStoppedTask(a,row,stoppedTask.get(...key(a)));
    return stoppedTask.get(...key(a));
  }
  async function deliver(a,row,recovery,mayCreate) {
    senderArgs(row.sender);
    const current=await call(["orchestration","run-current","--environment","local","--full","--json"]);
    const run=current?.ok && current.result?.run;
    if (run?.id!==row.run || ((recovery || run.coordinator_handle) && run.coordinator_handle!==row.sender) ||
        (nativeSession && run.id===config.report.runId && run.coordinator_handle!==row.sender) ||
        (!nativeSession && run.coordinator_handle!==terminalHandle)) return false;
    let task=row.native_task;
    let missingTask=false;
    if (!task) {
      const list=await call(["orchestration","task-list","--environment","local","--run",row.run,"--full","--json"]);
      const hits=list?.ok && list.result.tasks.filter(t=>(t.task_title??t.title)===row.title && t.spec===row.body
        && (!t.run_id || t.run_id===row.run) && /^task_[a-z0-9]+$/i.test(t.id));
      // 제목과 내용이 같은 Task가 Orca에 없을 때만 만든다. 있으면 그것을 쓰고, 둘 이상이면 멈춘다.
      if (hits?.length===0 && row.role!=="ot" && !recovery && mayCreate) missingTask=true;
      else if (hits?.length!==1) return false;
      else task=hits[0].id;
    }
    if (!currentAssignment(row,baseline(a))) return false;
    // 처음 Task 생성이 실패하거나 응답을 잃어 native_task 없이 남은 배정은, 같은 배정 ID로 다시 부르면 여기서 만들어 이어 보낸다.
    if (missingTask) {
      const create=["orchestration","task-create","--environment","local",...senderArgs(row.sender),
        "--run",row.run,"--task-title",row.title,"--spec-file","-","--full","--json"];
      await call.prepare?.(create);
      const created=await call(create,Buffer.from(row.body));
      const made=created?.ok && created.result?.task;
      if (!made || made.run_id!==row.run || !/^task_[a-z0-9]+$/i.test(made.id)) return false;
      // 같은 배정을 동시에 이어받은 호출이 먼저 Task를 기록했으면 그 Task를 쓴다. 방금 만든 것은 쓰지 않는다.
      const saved=db.prepare("UPDATE runtime_assignment SET native_task=? WHERE scope=? AND goal=? AND revision=? AND assignment=? AND native_task IS NULL")
        .run(made.id,...key(a));
      task=saved.changes ? made.id : get(a)?.native_task;
      // 진 호출이 만든 Task는 쓰지 않으므로 보내지 않은 채 남지 않게 blocked로 닫는다.
      if (!saved.changes) await writeNativeStatus({...row,native_task:made.id},"blocked","Agent-One: replaced before delivery by the same assignment's earlier Task").catch(()=>{});
      if (!task) return false;
    }
    const route=await continuationChat(a,row);
    if (route.state) return route;
    const {chat}=route;
    const send=["orchestration","send","--environment","local","--to","bot:"+row.bot,
      "--run",row.run,...senderArgs(row.sender),"--task-id",task,"--chat",chat ?? "new","--type","handoff",
      "--subject",row.title,"--body-file","-","--json"];
    await call.prepare?.(send);
    if (recovery && !await recovery.verifyApproval()) return false;
    if (row.role==="ot" && row.supersedes && linkedOt.get(scope,row.goal,row.revision,candidateOf(row)) &&
        !await verifyLinkedHistory({...a,supersedes:row.supersedes},candidateOf(row))) {
      if (!recovery) await settleStoppedTask(a,row,stoppedTask.get(...key(a)));
      return false;
    }
    if (recovery) {
      const confirmed=await unsentNativeTask(row);
      if (confirmed?.status!=="blocked" || confirmed.result!==stopResult(row) || !await recovery.verifyApproval()) return false;
      const reserved=db.prepare(`UPDATE runtime_stopped_repair_task SET approval=?
        WHERE scope=? AND goal=? AND revision=? AND assignment=? AND settled=1 AND approval IS NULL AND run=? AND task=?
        AND EXISTS (SELECT 1 FROM runtime_assignment a WHERE a.scope=runtime_stopped_repair_task.scope
          AND a.goal=runtime_stopped_repair_task.goal AND a.revision=runtime_stopped_repair_task.revision
          AND a.assignment=runtime_stopped_repair_task.assignment AND a.sending=0 AND a.native_task=runtime_stopped_repair_task.task
          AND a.message IS NULL AND a.chat IS NULL AND a.reply IS NULL)`)
        .run(recovery.approval,...key(a),row.run,task);
      if (!reserved.changes) return false;
      const releaseUnsent=task=>{
        if (task?.status==="blocked" && task.result===stopResult(row))
          db.prepare(`UPDATE runtime_stopped_repair_task SET approval=NULL WHERE scope=? AND goal=? AND revision=? AND assignment=?
            AND approval=? AND NOT EXISTS (SELECT 1 FROM runtime_assignment a WHERE a.scope=runtime_stopped_repair_task.scope
            AND a.goal=runtime_stopped_repair_task.goal AND a.revision=runtime_stopped_repair_task.revision
            AND a.assignment=runtime_stopped_repair_task.assignment AND a.sending<>0)`).run(...key(a),recovery.approval);
      };
      const readyLabel=`Agent-One: approved resume of ${row.assignment}`;
      const ready=await writeNativeStatus(row,"ready",readyLabel);
      if (ready?.status!=="ready" || ready.result!==readyLabel) {
        releaseUnsent(ready);
        return false;
      }
      let stillAuthorized=false;
      try {
        const intact=await verifyLinkedHistory({...a,supersedes:row.supersedes},candidateOf(row));
        const native=intact && await unsentNativeTask(row);
        stillAuthorized=native?.status==="ready" && native.result===readyLabel && await recovery.verifyApproval() &&
          currentAssignment(row,baseline(a));
      } catch { /* An uncertain final read never authorizes a handoff. */ }
      if (!stillAuthorized) {
        const native=await unsentNativeTask(row).catch(()=>null);
        if (native?.status==="ready" && native.result===readyLabel) releaseUnsent(await writeNativeStatus(row,"blocked",stopResult(row)));
        return false;
      }
    }
    if (!recovery && beforeAssignmentSend && !await beforeAssignmentSend(a)) return false;
    const repairGuard=beforeAssignmentSend && db.prepare("SELECT 1 FROM pragma_table_info('runtime_item_repair') WHERE name='superseded_by'").get()
      ? `AND NOT EXISTS (SELECT 1 FROM runtime_item_repair r WHERE r.scope=a.scope AND r.assignment=a.assignment
          AND json_extract(r.plan,'$.goalId')=a.goal AND json_extract(r.plan,'$.revision')=a.revision
          AND (r.superseded_by IS NOT NULL ${recovery ? "" : "OR json_extract(r.details,'$.assignmentFailure') IS NOT NULL"}))` : "";
    const admission=db.prepare(`UPDATE runtime_assignment AS a SET native_task=?,chat=?,sending=1,sending_at=? WHERE scope=? AND goal=? AND revision=? AND assignment=? AND sending=0
      AND NOT EXISTS (SELECT 1 FROM runtime_assignment n WHERE n.scope=a.scope AND n.goal=a.goal AND n.revision=a.revision AND n.supersedes=a.assignment)
      AND NOT EXISTS (SELECT 1 FROM runtime_undelivered_assignment_link l WHERE l.scope=a.scope AND l.goal=a.goal AND l.revision=a.revision AND l.assignment=a.assignment)
      AND ${recovery ? "" : "NOT "}EXISTS (SELECT 1 FROM runtime_stopped_repair_task t
        WHERE t.scope=a.scope AND t.goal=a.goal AND t.revision=a.revision AND t.assignment=a.assignment
        ${recovery ? "AND t.approval=? AND t.task=a.native_task AND t.run=a.run AND a.message IS NULL AND a.chat IS NULL AND a.reply IS NULL" : ""})
      ${repairGuard}`);
    const sent=transaction(()=>currentAssignment(row,baseline(a)) &&
      admission.run(task,chat,Date.now(),...key(a),...(recovery ? [recovery.approval] : [])).changes);
    if (sent) {
      const receipt=await call(send,Buffer.from(row.body));
      if (receipt?.ok && /^msg_[a-z0-9]+$/i.test(receipt.result?.messageId)) {
        db.prepare("UPDATE runtime_assignment SET message=? WHERE scope=? AND goal=? AND revision=? AND assignment=?")
          .run(receipt.result.messageId,...key(a));
      }
    }
    return true;
  }
  const stalePmReply=Object.freeze({state:"blocked",reason:"The PM reply identifies an earlier candidate. Review the candidate pinned to this assignment."});
  const olderPmCandidate=db.prepare(`SELECT 1 FROM core_candidate pinned
    JOIN core_candidate prior ON prior.owner=pinned.owner AND prior.project=pinned.project
      AND prior.goal=pinned.goal AND prior.sequence<pinned.sequence
    WHERE pinned.owner=? AND pinned.project=? AND pinned.goal=? AND pinned.revision=? AND pinned.hash=?
      AND prior.hash=? AND NOT EXISTS (
        SELECT 1 FROM runtime_formal_completion proof WHERE proof.scope=? AND proof.goal=pinned.goal
          AND proof.revision=pinned.revision AND proof.candidate=pinned.hash
          AND json_extract(proof.value,'$.pm.assignmentId')=?
      ) LIMIT 1`);
  function reviewReply(row, reply) {
    const {lock}=JSON.parse(row.snapshot);
    let outputs={};
    try { outputs=JSON.parse(reply); } catch { /* Free-form replies remain visible for rework. */ }
    // Native PMs may return a document inline instead of a string reference.
    // Presence is an intake check; independent evidence still decides acceptance.
    function hasContent(value) {
      if (typeof value==="string") return Boolean(value.trim());
      if (typeof value==="number" || typeof value==="boolean") return true;
      return value!==null && typeof value==="object" && Object.values(value).some(hasContent);
    }
    const wrapper=outputs?.requiredOutputs;
    const fields=wrapper && typeof wrapper==="object" && !Array.isArray(wrapper) ? wrapper : (outputs ?? {});
    // Older bots reported the outcome inside role-specific output documents.
    // Bots also report a finished result as completed.
    const disposition = outputs?.disposition === "completed" ? "ready" : outputs?.disposition;
    const blocker = disposition !== undefined && disposition !== "ready" ? (disposition === "blocked" || disposition === "needs_owner" ? disposition : "Invalid disposition")
      : [fields.subsystem_str?.status,fields.capture_status?.status].find(value=>typeof value==="string"
        && ["blocked","needs_owner","fail","failed","unproven","not_run"].includes(value.trim().toLowerCase()));
    if (blocker) return {state:"blocked",reason:outputs.reason ?? fields.subsystem_str?.blocker ?? blocker};
    const documents=Object.fromEntries(lock.requiredOutputs.map(name=>{
      const value=fields?.[name];
      if (value!==null && typeof value==="object" && hasContent(value)) return [name,JSON.stringify(value)];
      return [name,typeof value==="string"?value:""];
    }));
    const review=checkRoleOutputs(lock,lock.candidate,documents);
    if (review.state==="present" && row.role==="software_pm" && typeof fields.candidate_id==="string") {
      // Only a digest identifying an actual earlier candidate contradicts the pinned assignment.
      // Preserve the original task disposition when an already accepted handoff is collected again.
      const claimed=/^(?:sha256:)?([a-f0-9]{64})$/iu.exec(fields.candidate_id.trim())?.[1].toLowerCase();
      const pinned=lock.candidate.candidateSha256;
      if (claimed && claimed!==pinned && olderPmCandidate.get(producer.ownerId,producer.projectId,row.goal,row.revision,pinned,claimed,scope,row.assignment))
        return stalePmReply;
    }
    if (review.state==="present" && row.role==="ot" && JSON.parse(row.body).otManifest) {
      const verdict=stagedVerdict(row);
      if (!verdict || !matchesOtOutput(lock.candidate.candidateSha256,fields,verdict))
        return {state:"blocked",reason:"Reply must match the verdict and evidence registered by this OT assignment"};
    }
    return review;
  }
  function stagedVerdict(row) {
    const candidate=JSON.parse(row.snapshot).lock.candidate.candidateSha256;
    const saved=db.prepare(`SELECT value FROM runtime_ot_verdict WHERE scope=? AND goal=? AND revision=? AND candidate=? AND assignment=?`)
      .get(scope,row.goal,row.revision,candidate,row.assignment);
    return saved && JSON.parse(saved.value);
  }
  function matchesOtOutput(candidateSha256,fields,verdict) {
    // An evaluator sometimes notes the reviewed files after the hash. The hash itself must still match exactly.
    const text=typeof fields.candidate_id==="string" ? fields.candidate_id.trim() : "";
    const claimed=/^([a-f0-9]{64})(?:$|\s)/u.exec(text)?.[1];
    // A note may name files, but never a second candidate hash.
    return claimed===candidateSha256 && !/[a-f0-9]{64}/iu.test(text.slice(64)) && fields.verdict===verdict.verdict
      && Array.isArray(fields.evidence_refs) && verdict.evidenceIds.every(id=>fields.evidence_refs.includes(id));
  }
  const acceptedTaskCandidate=db.prepare(`SELECT 1 FROM core_candidate c JOIN core_acceptance a ON a.candidate=c.sequence
    WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=? AND c.hash=?`);
  function historicalStalePm(row,review) {
    return row?.role==="software_pm" && row.reply!==null && (review??reviewReply(row,row.reply))===stalePmReply &&
      Boolean(acceptedTaskCandidate.get(producer.ownerId,producer.projectId,row.goal,row.revision,candidateOf(row)));
  }
  async function response(row, chat, reply) {
    const review=reviewReply(row,reply);
    // 나중 회신을 결과로 받았으면 앞선 다른 회신이 있었다는 것도 함께 알린다. 큰 회신은 대화에 앞부분만 보이므로 결과의 맨 앞에 둔다.
    const earlier=row.earlier_replies ? {earlierReplies:JSON.parse(row.earlier_replies),
      earlierRepliesNext:"담당이 앞서 다른 내용으로 회신한 적이 있습니다. 결과는 나중 회신입니다. 앞선 회신의 원본을 Orca 메일에서 읽고, 물었던 것이나 막혔던 것이 나중 회신에서 풀렸는지 확인하세요. needs_owner였던 질문이 풀리지 않았으면 소유자에게 확인하세요."} : {};
    let taskSettled=Boolean(row.task_settled);
    const status=review.state==="present"?"completed":"blocked";
    const historical=historicalStalePm(row,review);
    if (taskSettled || historical) {
      try {
        const list=await call(["orchestration","task-list","--environment","local","--run",row.run,"--full","--json"]);
        const task=list?.ok && list.result.tasks.find(t=>t.id===row.native_task && (!t.run_id || t.run_id===row.run));
        if (historical) {
          // Native settlement may have succeeded before its local acknowledgement was saved.
          if (task?.status!=="completed" && task?.status!=="blocked") return {state:"unknown"};
          return {...earlier,state:"replied",chat,reply,outputReview:task.status==="completed"?{state:"present"}:review,taskSettled:true};
        }
        taskSettled=task?.status===status;
      } catch {
        return historical ? {state:"unknown"} : {...earlier,state:"replied",chat,reply,outputReview:review,taskSettled:false};
      }
    }
    if (!taskSettled) {
      try {
        const update=await call(["orchestration","task-update","--environment","local","--run",row.run,
          ...senderArgs(row.sender),"--id",row.native_task,"--status",status,"--result","Agent-One role output: "+review.state,"--full","--json"]);
        if (update?.ok && update.result?.task?.id===row.native_task && update.result.task.status===status) {
          db.prepare("UPDATE runtime_assignment SET task_settled=1 WHERE scope=? AND goal=? AND revision=? AND assignment=?")
            .run(scope,row.goal,row.revision,row.assignment);
          taskSettled=true;
        }
      } catch { /* Reconcile this idempotent status update when the secretary resumes. */ }
    }
    return {...earlier,state:"replied",chat,reply,outputReview:review,taskSettled};
  }
  async function botChats(row) {
    const list=await call(["bot","chats","--environment","local","--bot",row.bot,"--json"]);
    return list?.ok && Array.isArray(list.result?.chats) ? list.result.chats : [];
  }

  const matchingTitle = (chat, title) => chat.title===title || chat.title?.endsWith(": "+title);

  async function findChat(row) {
    if (row.chat) return row.chat;
    const chats=(await botChats(row)).filter(chat=>/^[a-z0-9-]{12,128}$/i.test(chat.id));
    const matches=chats.filter(chat=>matchingTitle(chat,row.title));
    if (matches.length===1 && ((!JSON.parse(row.body).correlationId && /^AO [a-f0-9]{32}$/u.test(row.title)) ||
        await outgoingHandoff(row,matches[0].id) ||
        (row.message && await mailboxReply(row,matches[0].id)) || await readAssignmentTrace(row,matches[0].id)))
      return matches[0].id;
    if (chats.length) {
      const destinations=new Set(chats.map(chat=>"orca_session_id:"+chat.id));
      const handoffs=await matchingMail(row.run,null,m=>m.run_id===row.run && m.type==="handoff" && m.from_handle===row.sender
        && destinations.has(m.to_handle) && m.subject===row.title && m.body===row.body && (!row.message || row.message===m.id));
      if (handoffs.length===1) return handoffs[0].to_handle.slice("orca_session_id:".length);
      const confirmed=[];
      for (const chat of matches) if (await readAssignmentTrace(row,chat.id)) confirmed.push(chat.id);
      if (confirmed.length===1) return confirmed[0];
    }
  }

  async function nameChat(row) {
    const sessionName=sessionNameOf(row);
    if (!row.chat || !sessionName) return;
    const params=[scope,row.goal,row.revision,row.assignment];
    if (db.prepare("SELECT 1 FROM runtime_assignment_chat_name WHERE scope=? AND goal=? AND revision=? AND assignment=? AND chat=? AND name=?")
      .get(...params,row.chat,sessionName)) return;
    const lookup=async ()=>(await botChats(row)).find(chat=>chat.id===row.chat);
    let chat=await lookup();
    if (!chat) return;
    if (!matchingTitle(chat,sessionName) && matchingTitle(chat,row.title)) {
      try {
        await call(["chat","rename","--environment","local","--session",row.chat,"--name",sessionName,"--json"]);
      } catch { /* Verify the observed title even when the rename response was lost. */ }
      chat=await lookup();
    }
    if (chat && matchingTitle(chat,sessionName)) db.prepare("INSERT INTO runtime_assignment_chat_name VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING")
      .run(...params,row.chat,sessionName);
  }

  // Orca는 최신 메일부터 돌려준다. 메일이 많은 Run은 500개 전체 응답이 읽기 한도(4MB)를 넘으므로,
  // 그때는 이미 읽은 최근 100개로 판단한다. 그러지 않으면 방금 온 회신도 영영 찾지 못한다.
  async function matchingMail(run, recipient, predicate) {
    let recent;
    for (const limit of [100,500]) {
      const data=await call(["orchestration","inbox","--environment","local","--run",run,...(recipient ? ["--terminal",recipient] : []),
        "--full","--limit",String(limit),"--json"]).catch(error=>{ if (!recent) throw error; });
      if (!data?.ok || !Array.isArray(data.result?.messages)) return recent ? recent.filter(predicate) : [];
      if (limit===500 || data.result.messages.length<limit) return data.result.messages.filter(predicate);
      recent=data.result.messages;
    }
    return [];
  }

  function isBotAnswer(message,request) {
    try {
      const payload=typeof message.payload==="string"?JSON.parse(message.payload):message.payload;
      return payload?.requestId===request && Boolean(payload.botAnswer);
    } catch { return false; }
  }
  function isReplyFor(row,request,m) {
    return m.run_id===row.run && m.type==="status" && m.from_handle==="orca_session_id:"+row.chat &&
      ["run:"+row.run,row.sender].includes(m.to_handle) && m.thread_id===request &&
      typeof m.body==="string" && Boolean(m.body.trim()) && isBotAnswer(m,request);
  }
  // 메일 경로와 trace 경로가 같은 기준으로 역할 결과(disposition 또는 requiredOutputs 키)만 인정한다.
  function isRoleResult(row,body) {
    const required=JSON.parse(row.snapshot).lock.requiredOutputs;
    try {
      const out=JSON.parse(body);
      return ["ready","completed","blocked","needs_owner"].includes(out.disposition)
        || required.some(name=>Object.hasOwn(out.requiredOutputs ?? out,name));
    } catch { return false; }
  }
  function roleAnswers(row,answers,request) {
    return answers.filter(m=>isReplyFor(row,request,m) && isRoleResult(row,m.body));
  }

  async function outgoingHandoff(row, chat) {
    const target="orca_session_id:"+chat;
    const matches=await matchingMail(row.run,target,m=>m.run_id===row.run && m.type==="handoff" && m.from_handle===row.sender
      && m.to_handle===target && m.subject===row.title && m.body===row.body && (!row.message || row.message===m.id));
    if (matches.length===1 && /^msg_[a-z0-9]+$/i.test(matches[0].id)) return matches[0].id;
  }

  async function mailboxReply(row, chat) {
    const request=row.message ?? await outgoingHandoff(row,chat);
    if (!request) return;
    // 비서 채팅 소유 Run의 정식 답변은 비서 세션이나 Run에 도착한다.
    const source={...row,chat};
    const answers=await matchingMail(row.run,row.sender.startsWith("orca_session_id:") ? null : "run:"+row.run,
      m=>isReplyFor(source,request,m));
    // Orca gives acknowledgements and results the same reply metadata. Only role output is actionable.
    const replies=roleAnswers(source,answers,request);
    if (!replies.length) return;
    const at=Math.max(...replies.map(m=>mailTime(m.created_at)));
    // 담당이 같은 지시에 다시 회신하면 나중 회신이 앞 회신을 고친 것이다. 독립 검수의 판정과 선후를 알 수 없는 회신은 고르지 않는다.
    const latest=row.role==="ot" || Number.isNaN(at) ? replies : replies.filter(m=>mailTime(m.created_at)===at);
    if (new Set(latest.map(m=>m.body)).size>1) return {conflict:true,at};
    const {body}=latest[0];
    const earlier=[...new Map(replies.filter(m=>m.body!==body).map(m=>[m.body,m])).values()]
      .sort((x,y)=>mailTime(x.created_at)-mailTime(y.created_at))
      .map(m=>({messageId:m.id,receivedAt:m.created_at,disposition:JSON.parse(m.body).disposition ?? null}));
    return {body,at,...(earlier.length ? {earlier} : {})};
  }
  async function rememberChat(a, chat, reply, at, earlier) {
    const repliedAt=typeof reply!=="string" ? null : Number.isFinite(at) ? at : Date.now();
    const updated=db.prepare(`UPDATE runtime_assignment AS a SET chat=?,reply=coalesce(reply,?),
      replied_at=CASE WHEN reply IS NULL THEN ? ELSE replied_at END,
      earlier_replies=CASE WHEN reply IS NULL THEN ? ELSE earlier_replies END
      WHERE scope=? AND goal=? AND revision=? AND assignment=? AND (chat IS NULL OR chat=?)
      AND NOT EXISTS (SELECT 1 FROM runtime_undelivered_assignment_link l WHERE l.scope=a.scope AND l.goal=a.goal AND l.revision=a.revision AND l.assignment=a.assignment)`)
      .run(chat,reply,repliedAt,earlier ? JSON.stringify(earlier) : null,...key(a),chat);
    if (!updated.changes) return;
    const stored=get(a);
    await nameChat(stored).catch(()=>{});
    return stored;
  }
  async function readAssignmentTrace(row,chat) {
    const trace=await call(["agent","read","--environment","local","orca_session_id:"+chat,"--limit","100","--json"]).catch(()=>undefined);
    const entries=trace?.result?.entries ?? [];
    const first=entries.findIndex(e=>e.role==="user" && e.text?.includes(row.title) && e.text.includes(row.body));
    if (!trace?.ok || first<0 || entries.slice(first+1).some(e=>e.role==="user")) return;
    const last=entries.slice(first+1).findLast(e=>e.kind==="message" && e.role==="assistant");
    return {done:trace.result.state==="done",answer:last?.text?.trim() && last.text.trim()!=="NO_REPLY" ? last.text : null};
  }
  async function observeRepair(a) {
    const row=get(a), origin=originFor(a.goalId,a.revision);
    if (!row?.sending || row.sender!=="orca_session_id:"+a.chatId || origin?.chatId!==a.chatId ||
        origin.botId!==a.botId || binding(row.role).botId!==row.bot) return;
    const currentGoal=()=>{
      try { return currentAssignment(row,baseline(a)); } catch { return false; }
    };
    if (!currentGoal()) return "stale";
    const chat=await findChat(row);
    if (!chat) return;
    const reply=await mailboxReply(row,chat);
    const trace=reply ? undefined : await readAssignmentTrace(row,chat);
    let state=reply?.body ? "replied" : reply?.conflict ? "conflict" : trace?.done ? "ended" : undefined;
    if (trace && !trace.done) {
      const view=await call(["agent","show","orca_session_id:"+chat,"--environment","local","--json"]).catch(()=>undefined);
      if (view?.ok && view.result?.orcaSessionId===chat && view.result.places?.some(
        place=>place.kind==="chat" && place.orcaSessionId===chat && place.state==="working"))
        state="active";
    }
    return currentGoal() ? state : "stale";
  }
  // 보냈지만 아직 회신 전인 배정 가운데 최근 것만 본다. 오래된 배정이 차례 종료 확인 시간을 쓰지 않게 한다.
  function pendingAssignments(goals,limit=3) {
    const rows=[];
    for (const {goal,revision} of goals) {
      const open=new Set(unfinished(goal,revision));
      rows.push(...db.prepare(`SELECT rowid,goal,revision,assignment FROM runtime_assignment
        WHERE scope=? AND goal=? AND revision=? AND sending=1 AND reply IS NULL`).all(scope,goal,revision)
        .filter(row=>open.has(row.assignment)));
    }
    return rows.sort((a,b)=>b.rowid-a.rowid).slice(0,limit)
      .map(row=>({goalId:row.goal,revision:row.revision,assignmentId:row.assignment}));
  }
  // 담당 본인의 말이 끝나도 팀원이 일하는 동안 Orca는 그 대화를 working으로 보여 준다.
  const chatWorking=(view,chat)=>Boolean(view?.ok && view.result?.orcaSessionId===chat && Array.isArray(view.result.places) &&
    view.result.places.some(place=>place.kind==="chat" && place.orcaSessionId===chat && place.state==="working"));
  // PM이 하위 팀원에게 일을 맡기고 차례를 끝내면 Orca는 done으로만 알려 준다. 맡긴 기록이 있고 마지막 활동이 1시간 안이면 일하는 중으로 본다(2026-12-22 Item 228).
  async function awaitsHelper(chat,places) {
    if (!places.some(place=>place.kind==="chat" && place.orcaSessionId===chat && place.state==="done" && Date.now()-place.updatedAt<60*60_000)) return false;
    const read=await call(["agent","read","--environment","local","orca_session_id:"+chat,"--limit","100","--json"]).catch(()=>undefined);
    return Boolean(read?.ok && read.result?.entries?.some(entry=>entry.kind==="tool" && helperTool.test(entry.name ?? "")));
  }
  // 담당 봇 대화가 실행 중이거나 회신이 도착했으면 그 배정은 아직 살아 있는 작업이다.
  async function observePending(a) {
    try {
      const row=get(a);
      if (!row?.sending || row.reply!==null || binding(row.role).botId!==row.bot) return "idle";
      try { if (!currentAssignment(row,baseline(a))) return "idle"; } catch { return "idle"; }
      const chat=await findChat(row);
      if (!chat) return "idle";
      const reply=await mailboxReply(row,chat);
      if (reply?.body) return "replied";
      if (reply?.conflict) return "conflict";
      const view=await call(["agent","show","orca_session_id:"+chat,"--environment","local","--json"]);
      // Orca가 그런 대화가 없다고 답한 것은 모르는 것이 아니라 일하는 담당이 없는 것이다.
      if (view?.ok===false && /_not_found$/u.test(view.error?.code ?? "")) return "idle";
      if (!view?.ok || view.result?.orcaSessionId!==chat || !Array.isArray(view.result.places)) return "unknown";
      if (chatWorking(view,chat)) return "active";
      if (await awaitsHelper(chat,view.result.places)) return "active";
      // 빌드·검사를 기다리며 자기 대화에 깨움 예약을 걸어 둔 담당 봇도 작업 중이다.
      const wakes=await call(["automations","list","--json"]);
      if (!wakes?.ok || !Array.isArray(wakes.result?.automations)) return "unknown";
      const now=Date.now();
      return wakes.result.automations.some(wake=>wake?.enabled===true && wake.bot?.botId===row.bot && wake.bot.runsIn==="chat" &&
        wake.bot.chat?.sessionId===chat && wake.once && (!Number.isFinite(wake.once.by) || wake.once.by>now)) ? "active" : "idle";
    } catch { return "unknown"; }
  }
  // 아직 아무것도 보내지 못한 배정이 왜 unknown인지 알려 준다. Orca Task가 없으면 같은 ID로 다시 부르면 된다.
  const unsentUnknown=row=>row.sending ? {state:"unknown",reason:"보내는 도중 끊겨 전달됐는지 확인하지 못했습니다. 1분 뒤 assign_role을 같은 배정 ID로 다시 부르세요. Orca 기록에 전달된 적이 없으면 다시 보냅니다. 다른 배정이 이미 이 일을 끝냈으면 다시 보내지 말고 link_followup으로 연결하세요."}
    : row.native_task ? {state:"unknown"}
    : {state:"unknown",reason:"배정을 보내지 못했고 Orca Task도 확인되지 않았습니다. assign_role을 같은 배정 ID로 한 번 더 부르세요(collect_role은 Task를 만들지 않습니다). 그래도 같으면 reassign_role(supersedes)로 새 배정 ID를 보내세요."};
  async function collect(a,mayCreate) {
    baseline(a);
    let row=get(a);
    if (!row || binding(row.role).botId!==row.bot) throw Error("Assignment binding unavailable");
    const fresh=()=>currentAssignment(row,baseline(a));
    if (!fresh()) {
      // A retained reply can settle its original native task, never a newer build.
      if (row.reply!==null) await response(row,row.chat,row.reply);
      return {state:"stale"};
    }
    if (unclaimedReportRoute(row)) return inspectReportRoute(row);
    if (row.reply!==null) {
      if (!historicalStalePm(row)) await nameChat(row).catch(()=>{});
      return response(row,row.chat,row.reply);
    }
    if (legacyUnsent(row)) return {state:"blocked",reason:"This prepared assignment predates project briefs. Use reassign_role with this assignment as supersedes and a new assignment ID."};
    if (!row.sending) {
      let stopped=stoppedTask.get(...key(a));
      if (!stopped) stopped=await recoverPreparedTask(a,row).catch(()=>undefined);
      if (stopped) {
        const settled=await settleStoppedTask(a,row,stopped).catch(()=>false);
        return {state:settled ? "blocked" : "unknown",reason:stopped.reason,taskId:stopped.task,taskSettled:settled};
      }
      try {
        const delivery=await deliver(a,row,undefined,mayCreate);
        if (delivery!==true) return delivery || unsentUnknown(get(a) ?? row);
      } catch { /* Inspect chat after an uncertain send. */ }
      row=get(a);
    }
    let chat=row.chat, mailUnread=false;
    try {
      chat=await findChat(row);
      if (chat) {
        const mail=await mailboxReply(row,chat).catch(()=>{ mailUnread=true; });
        if (mail?.conflict) return {state:"conflict",reason:"Different outcomes for the same handoff. Review the original replies before proceeding."};
        if (mail) {
          if (!fresh()) return {state:"stale"};
          const stored=await rememberChat(a,chat,mail.body,mail.at,mail.earlier);
          return stored ? response(stored,chat,stored.reply) : {state:"unknown"};
        }
        const trace=await readAssignmentTrace(row,chat);
        if (trace) {
          // 중간 안내 같은 자유 서술은 역할 결과가 아니므로 회신으로 저장하거나 작업을 닫지 않는다.
          const reply=trace.done && typeof trace.answer==="string" && isRoleResult(row,trace.answer) ? trace.answer : null;
          if (!fresh()) return {state:"stale"};
          const stored=await rememberChat(a,chat,reply);
          if (!stored) return {state:"unknown"};
          if (stored.reply!==null) return response(stored,chat,stored.reply);
          if (trace.done && !chatWorking(await call(["agent","show","orca_session_id:"+chat,"--environment","local","--json"]).catch(()=>undefined),chat))
            return {state:"blocked_no_wake",chat,
            reason:"The assigned chat ended without a verified role response.",
              ...(typeof trace.answer==="string" && trace.answer ? {lastMessage:trace.answer} : {})};
          return {state:"waiting",chat};
        }
        if (sessionNameOf(row) && (row.chat || await outgoingHandoff(row,chat)) && fresh())
          await rememberChat(a,chat,null);
      }
    } catch { /* Incomplete history is never proof of completion. */ }
    // 메일함을 읽지 못했으면 회신이 없다고 알릴 수 없다. 이미 온 회신을 놓친 것일 수 있다.
    if (mailUnread) return {state:"unknown",message:row.message,
      reason:"메일함 읽기에 실패해 회신이 왔는지 확인하지 못했습니다. 회신이 없다는 뜻이 아닙니다. 잠시 뒤 collect_role을 다시 부르세요."};
    return row.message ? {state:"sent",message:row.message} : {...unsentUnknown(get(a) ?? row),message:row.message};
  }
  function list(goalId,revision) {
    return db.prepare(`SELECT a.assignment,a.role,a.native_task,a.message,a.chat,a.defect,a.supersedes,a.reply IS NOT NULL AS replied,
      n.name AS chat_name,json_extract(a.body,'$.tier') AS tier,
      CASE WHEN w.receipt IS NOT NULL THEN 'verified' WHEN w.rowid IS NOT NULL THEN 'unknown' END AS wake
      FROM runtime_assignment a LEFT JOIN runtime_assignment_wake w USING(scope,goal,revision,assignment)
      LEFT JOIN runtime_assignment_chat_name n USING(scope,goal,revision,assignment)
      WHERE a.scope=? AND a.goal=? AND a.revision=?`)
      .all(scope,goalId,revision);
  }
  const forGoal=(goal,revision)=>db.prepare("SELECT * FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? ORDER BY assignment").all(scope,goal,revision);
  function active(candidate) {
    const {goalId,revision}=candidate;
    const goal=baseline(candidate);
    const projectRef=projectRefFor(goalId);
    return forGoal(goalId,revision).filter(row=>row.sending && /^task_[a-z0-9]+$/i.test(row.native_task ?? "")
      && bindings.some(binding=>binding.roleId===row.role && binding.ownerId===producer.ownerId && binding.botId===row.bot)
      && (!projectRef || (JSON.parse(row.body).projectRef ?? projectRef)===projectRef)
      && currentAssignment(row,goal));
  }
  function verifiedReply(row) {
    return row.chat && row.reply && reviewReply(row,row.reply).state==="present";
  }
  function replyProof(row) {
    return {assignmentId:row.assignment,role:row.role,botId:row.bot,chatId:row.chat,taskId:row.native_task,
      replySha256:sha256(Buffer.from(row.reply))};
  }
  function pmProof(candidate,expectedRole) {
    const row=active(candidate).find(row=>formalPmRoles.includes(row.role) && (!expectedRole || row.role===expectedRole) && verifiedReply(row));
    return row && replyProof(row);
  }
  function activeOt(candidate) {
    return active(candidate).filter(row=>row.role==="ot"
      && JSON.parse(row.snapshot).lock.candidate.candidateSha256===candidate.candidateSha256);
  }
  async function evaluatorAssignment(candidate) {
    if (!nativeSession) throw Error("Use the current formal OT assignment chat for this candidate");
    const rows=activeOt(candidate);
    const matches=[];
    for (const row of rows) {
      const chat=await findChat(row);
      if (chat===nativeSession && (row.message || await outgoingHandoff(row,chat))) matches.push(row.assignment);
    }
    if (matches.length!==1) throw Error("Use the current formal OT assignment chat for this candidate");
    return matches[0];
  }
  function hasOtAssignment(candidate,assignment) {
    return activeOt(candidate).some(row=>row.assignment===assignment);
  }
  function otProof(candidate,assignment,verdict) {
    const row=activeOt(candidate).find(row=>row.assignment===assignment);
    if (!row || !verifiedReply(row)) return;
    const reply=JSON.parse(row.reply);
    const fields=reply.requiredOutputs ?? reply;
    if (matchesOtOutput(candidate.candidateSha256,fields,verdict))
      return {...replyProof(row),evidenceIds:verdict.evidenceIds,verdict:verdict.verdict};
  }
  // Replies that already reached the mailbox count even when nobody called collect_role.
  async function collectArrived(goalId,revision) {
    const caller=nativeSession ? "orca_session_id:"+nativeSession : terminalHandle;
    const collected=[];
    for (const row of forGoal(goalId,revision)) {
      if (!row.sending || row.reply!==null || row.sender!==caller) continue;
      const a={goalId,revision,assignmentId:row.assignment};
      try {
        if (!currentAssignment(row,baseline(a))) continue;
        const chat=await findChat(row);
        if (chat && (await mailboxReply(row,chat))?.body) collected.push({a,result:await collect(a)});
      } catch { /* The assignment stays unfinished and can be collected by its ID. */ }
    }
    return collected;
  }
  async function linkFollowup({goalId,revision,assignmentId,successorId,reason}) {
    const a={goalId,revision,assignmentId};
    if (nativeSession ? originFor(goalId,revision)?.chatId!==nativeSession : !terminalHandle) throw Error("Use the registered secretary chat");
    const goal=baseline(a);
    const sent=get(a), lost=await lostBeforeDelivery(sent);
    const result=transaction(()=>{
      if (lost) releaseLost(sent);
      const prior=get(a), next=get({...a,assignmentId:successorId});
      if (prior && next && !currentAssignment(next,goal)) throw Error("The successor was replaced or belongs to an earlier candidate");
      if (prior && db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND supersedes=?")
          .get(...key(a))) throw Error("Assignment already replaced");
      return followups.link(prior,next,reason,row=>reviewReply(row,row.reply).state==="present",Boolean(prior) && !onCurrentCandidate(prior,goal));
    });
    await retireUnsent(get(a),successorId);
    return result;
  }
  function unfinishedDetails(goal,revision) {
    const open=new Set(unfinished(goal,revision));
    let current;
    try { current=baseline({goalId:goal,revision}); } catch { /* An earlier revision keeps the plain details. */ }
    return forGoal(goal,revision).filter(row=>open.has(row.assignment)).map(row=>{
      if (current!==undefined && !onCurrentCandidate(row,current)) return {assignmentId:row.assignment,role:row.role,state:"earlier_candidate",
        next:"Its work was for an earlier candidate. Record with link_followup the same role's finished assignment for the current candidate, or reassign_role with supersedes."};
      const review=row.reply===null ? undefined : reviewReply(row,row.reply);
      const replace=row.role==="ot" ? "Assign a retest with reassign_role and supersedes."
        : "If a later assignment finished this work, record it with link_followup. Otherwise use reassign_role with supersedes.";
      return {assignmentId:row.assignment,role:row.role,
        ...(review ? {state:review.state,reason:review.reason,next:replace}
          : neverSent(row) ? {state:"never_sent",next:replace}
          : {state:"no_reply",next:"Use collect_role. If its chat ended without a reply, use reassign_role with supersedes."})};
    });
  }
  function unfinished(goal,revision) {
    const rows=forGoal(goal,revision);
    const replaced=new Set(rows.map(r=>r.supersedes).filter(Boolean));
    for (const row of db.prepare("SELECT assignment FROM runtime_undelivered_assignment_link WHERE scope=? AND goal=? AND revision=?")
      .all(scope,goal,revision)) replaced.add(row.assignment);
    return rows.filter(r=>!replaced.has(r.assignment) && !followups.successorOf(r) && (!r.reply || reviewReply(r,r.reply).state!=="present"))
      .map(r=>r.assignment);
  }
  async function wait(a) {
    const deadline=Date.now()+20000;
    let result=await collect(a);
    while (["waiting","sent"].includes(result.state) && Date.now()<deadline) {
      await new Promise(resolve=>setTimeout(resolve,1500));
      result=await collect(a);
    }
    return result;
  }
  // The existing host process replays pending wakes. Never consume a bot's inbox.
  async function reconcileWakes() {
    const rows=db.prepare(`SELECT a.*,o.bot AS secretary,o.chat AS origin,w.rowid AS claimed FROM runtime_assignment a
      JOIN runtime_origin o USING(scope,goal,revision)
      LEFT JOIN runtime_assignment_wake w USING(scope,goal,revision,assignment)
      WHERE a.scope=? AND a.sending=1 AND substr(a.sender,1,5)='term_'
      AND json_extract(a.body,'$.replyTo') IS NOT NULL
      AND w.receipt IS NULL AND (a.reply IS NULL OR w.rowid IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM runtime_assignment newer WHERE newer.scope=a.scope AND newer.goal=a.goal
        AND newer.revision=a.revision AND newer.supersedes=a.assignment)
      AND NOT EXISTS (SELECT 1 FROM runtime_editions edition WHERE edition.scope=a.scope AND edition.goal=a.goal AND edition.revision=a.revision AND edition.revoked=1)
      AND NOT EXISTS (SELECT 1 FROM core_goal newer WHERE newer.owner=? AND newer.project=?
        AND newer.goal=a.goal AND newer.revision>a.revision)`).all(scope,producer.ownerId,producer.projectId);
    const coordinatorMail=new Map();
    for (const row of rows) {
      try {
        const origin={bot:row.secretary,chat:row.origin};
        if (origin.bot!==binding("secretary").botId || JSON.parse(row.body).replyTo!=="orca_session_id:"+origin.chat) continue;
        const subject="Resume "+row.title;
        const body=JSON.stringify({action:"collect_role",goalId:row.goal,revision:row.revision,assignmentId:row.assignment,
          instruction:"Resume this goal. Collect its authenticated reply, decide on repair, an owner question or independent verification. This notification is not completion evidence."});
        const params=[scope,row.goal,row.revision,row.assignment];
        const target="orca_session_id:"+origin.chat;
        if (!row.claimed) {
          const chat=await findChat(row);
          if (!chat || !await mailboxReply(row,chat) || !currentAssignment(row,baseline({goalId:row.goal,revision:row.revision}))) continue;
          const claim=db.prepare(`INSERT INTO runtime_assignment_wake SELECT ?,?,?,?,NULL WHERE EXISTS(
            SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=? AND reply IS NULL)
            ON CONFLICT DO NOTHING`).run(...params,...params);
          if (!claim.changes) continue;
          await call(["orchestration","send","--environment","local","--from",row.sender,"--to","bot:"+origin.bot,
            "--chat",origin.chat,"--run",row.run,"--type","handoff","--subject",subject,"--body-file","-","--json"],Buffer.from(body));
        }
        const hits=await matchingMail(row.run,target,m=>m.type==="handoff" && m.subject===subject && m.body===body &&
          m.from_handle===row.sender && m.run_id===row.run && m.to_handle===target && /^msg_[a-z0-9]+$/i.test(m.id));
        let receipt=hits.length===1 ? hits[0].id : undefined;
        // Orca may deliver the wake in the secretary's own Run and return its native answer to the caller's Run.
        if (!hits.length) {
          const mailbox="run:"+row.run;
          if (!coordinatorMail.has(row.run)) {
            const answers=await matchingMail(row.run,mailbox,m=>m.type==="status" && m.run_id===row.run && m.to_handle===mailbox
              && /^msg_[a-z0-9]+$/i.test(m.thread_id) && isBotAnswer(m,m.thread_id));
            coordinatorMail.set(row.run,answers);
          }
          const ids=new Set(coordinatorMail.get(row.run).filter(m=>m.from_handle===target && m.subject==="Re: "+subject)
            .map(m=>m.thread_id));
          if (ids.size===1) [receipt]=ids;
        }
        if (receipt) db.prepare("UPDATE runtime_assignment_wake SET receipt=? WHERE scope=? AND goal=? AND revision=? AND assignment=?")
          .run(receipt,...params);
      } catch { /* Later reconciliation looks up the original receipt after an uncertain send. */ }
    }
  }
  // 비서 대화에서 직접 보낸 배정의 회신은 그 대화로 바로 간다. 비서가 놓치면 아무도 다시 보지 않으므로, 도착했는데 수집되지 않은 회신을 찾아 알린다.
  const uncollected=db.prepare(`SELECT a.*,a.rowid AS position,o.bot AS secretary,o.chat AS origin FROM runtime_assignment a
    JOIN runtime_origin o USING(scope,goal,revision)
    WHERE a.scope=? AND a.sending=1 AND a.reply IS NULL AND substr(a.sender,1,16)='orca_session_id:'
    AND NOT EXISTS (SELECT 1 FROM runtime_uncollected_reply w WHERE w.scope=a.scope AND w.goal=a.goal AND w.revision=a.revision
      AND w.assignment=a.assignment AND (w.accepted=1 OR w.tries>=3))
    AND NOT EXISTS (SELECT 1 FROM runtime_assignment newer WHERE newer.scope=a.scope AND newer.goal=a.goal
      AND newer.revision=a.revision AND newer.supersedes=a.assignment)
    AND NOT EXISTS (SELECT 1 FROM core_goal newer WHERE newer.owner=? AND newer.project=?
      AND newer.goal=a.goal AND newer.revision>a.revision) AND a.rowid<? ORDER BY a.rowid DESC LIMIT 8`);
  // 한 번에 8건씩 확인하고 다음 확인은 그보다 오래된 배정부터 본다. 끝까지 보면 최신부터 다시 시작한다.
  let nextUncollected=0, uncollectedBelow=Number.MAX_SAFE_INTEGER;
  async function wakeUncollected(now=Date.now()) {
    if (now<nextUncollected) return;
    nextUncollected=now+uncollectedAfter;
    const rows=uncollected.all(scope,producer.ownerId,producer.projectId,uncollectedBelow);
    uncollectedBelow=rows.length===8 ? rows.at(-1).position : Number.MAX_SAFE_INTEGER;
    for (const row of rows) {
      try {
        if (row.secretary!==binding("secretary").botId) continue;
        const chat=await findChat(row), reply=chat && await mailboxReply(row,chat);
        if (!reply || !(reply.at<=now-uncollectedAfter && reply.at>=now-uncollectedUntil) ||
            !currentAssignment(row,baseline({goalId:row.goal,revision:row.revision}))) continue;
        const params=[scope,row.goal,row.revision,row.assignment];
        // 여러 호스트가 동시에 보내지 않게 먼저 적는다. 그사이 비서가 수집했으면 보내지 않는다.
        const begin=()=>db.prepare(`INSERT INTO runtime_uncollected_reply(scope,goal,revision,assignment,tries) SELECT ?,?,?,?,1 WHERE EXISTS(
          SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=? AND reply IS NULL)
          ON CONFLICT DO UPDATE SET tries=tries+1 WHERE accepted=0 AND tries<3`).run(...params,...params).changes===1;
        const text=[`Agent-One: 배정 ${row.assignment}(목표 ${row.goal} r${row.revision})의 회신이 ${new Date(reply.at).toISOString()}에 도착했지만 아직 수집되지 않았습니다.`,
          reply.conflict ? "서로 다른 회신이 둘 이상입니다. collect_role로 확인하고 원본 회신을 비교해 어느 결과로 이어갈지 정하세요."
            : "collect_role로 회신을 수집하고 이 목표를 이어가세요.",
          "이 알림은 승인이나 완료 근거가 아닙니다."].join("\n");
        if (await wakeChat({orca:call,send:sendWake},{chat:row.origin,text,begin}))
          db.prepare("UPDATE runtime_uncollected_reply SET accepted=1 WHERE scope=? AND goal=? AND revision=? AND assignment=?").run(...params);
      } catch { /* 읽지 못한 메일함은 다음 확인에서 다시 본다. */ }
    }
  }
  return {recorded:a=>Boolean(get(a)),wakeUncollected,assign,checkPurpose,collect,collectArrived,linkFollowup,wait,list,unfinished,unfinishedDetails,pmProof,evaluatorAssignment,hasOtAssignment,otProof,binding,reconcileWakes,observeRepair,
    pendingAssignments,observePending,isHistoricalStalePm:a=>historicalStalePm(get(a)),canContinue,verifyCoordinatorTerminal,linkUndelivered,linkedBlockedOt,recoverSettledHandoff,resumeStoppedTask,recoverPreparedTask};
}
