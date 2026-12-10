// Orca 역할 배정과 응답 유실 이후의 원래 요청을 추적한다.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sha256, validArchiveReference } from "../../contracts/archive-v1.mts";
import { createProfilePorts } from "../profile-binding/profile-ports.mts";
import { checkRoleOutputs, prepareRoleRun } from "../profile-binding/role-run.mts";
import { formatRoleSubject, formatSessionName, readProjectBrief } from "./project-session.mjs";

export const formalPmRoles=Object.freeze(["software_pm","ui_ux_pm","quant_pm","audit_pm"]);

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

export function openAssignments({db, config, scope, call, producer, experiences, originFor, projectRefFor, nativeSession,
  briefDirectory, beforeAssignmentSend}) {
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
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT`);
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
  const get = a => db.prepare("SELECT * FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?").get(...key(a));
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
  function currentAssignment(row, goal) {
    const locked = JSON.parse(row.snapshot).lock.candidate.candidateSha256;
    const [current, previous] = recentCandidates({goalId:row.goal,revision:row.revision});
    // 첫 후보 전 이미 발송한 기준선 배정만 첫 후보와 함께 마칠 수 있다.
    const baselineStillCollectable = (!current || (row.sending && !previous)) && locked === sha256(Buffer.from(goal));
    if (!baselineStillCollectable && locked !== current?.hash) return false;
    return !db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND supersedes=?")
      .get(scope,row.goal,row.revision,row.assignment);
  }
  function senderArgs(sender) {
    if (!nativeSession) return ["--from", sender];
    if (sender !== "orca_session_id:" + nativeSession) throw Error("Assignment belongs to a different Orca caller");
    return [];
  }
  const nativeRun = db.prepare("SELECT run FROM runtime_native_run WHERE scope=? AND chat=?");
  async function assignmentRoute(a) {
    if (!nativeSession) return config.report;
    if (originFor(a.goalId, a.revision)?.chatId !== nativeSession) throw Error("Register this secretary chat before dispatch");
    const senderHandle = "orca_session_id:" + nativeSession;
    const saved = nativeRun.get(scope, nativeSession);
    if (saved?.run) return { runId: saved.run, senderHandle };
    const objective = "Agent-One " + producer.projectId;
    const args = ["--environment", "local", "--full", "--json"];
    const current = await call(["orchestration", "run-current", ...args]);
    if (!current?.ok) throw Error("Cannot verify the secretary's native Run");
    let run = current.result.run;
    if (run && run.objective !== objective) {
      // run-current resolves only the authenticated coordinator's bound Run.
      if (!/^run_[a-z0-9]+$/i.test(run.id) || !await beforeAssignmentSend?.(a,{requireRepair:true}))
        throw Error("This Orca chat already has a different Run");
      // Keep this permitted reuse local to the Item repair.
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
    if (!/^run_[a-z0-9]+$/i.test(run?.id ?? "") || run.objective !== objective) throw Error("Native Run creation is unproven");
    db.prepare("INSERT INTO runtime_native_run VALUES(?,?,?) ON CONFLICT(scope,chat) DO UPDATE SET run=excluded.run")
      .run(scope, nativeSession, run.id);
    return { runId: run.id, senderHandle };
  }
  function predecessor(a) {
    const prior=get({...a,assignmentId:a.supersedes});
    if (!prior || prior.assignment===a.assignmentId || ((a.defect || prior.role==="ot") && prior.role!==a.role))
      throw Error("Invalid predecessor");
    const stale=!currentAssignment(prior,baseline(a));
    const priorOt=prior.role==="ot" ? stagedVerdict(prior) : undefined;
    const requiresResolution=priorOt && priorOt.verdict!=="PASS";
    if (!a.defect && !stale && !legacyUnsent(prior) && !requiresResolution && (!prior.reply || reviewReply(prior,prior.reply).state==="present"))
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
  async function assign(a) {
    validateAssignmentInput(a);
    if (a.role==="technical_research" || a.role==="secretary") throw Error("Role requires direct owner interaction");
    const b=binding(a.role), goal=baseline(a);
    const inputValues=[a.role,a.instructions,a.skill,a.defect ?? null,a.supersedes ?? null];
    if (a.taskTitle!==undefined || a.separateChat===true || a.continueFrom!==undefined)
      inputValues.push(a.taskTitle ?? null,a.separateChat===true,a.continueFrom ?? null);
    const input=JSON.stringify(inputValues);
    const old=get(a);
    if (old) {
      if (old.input!==input) throw Error("Assignment ID reused");
      return collect(a);
    }
    if (a.supersedes) predecessor(a);
    if (!canContinue(a)) throw Error("Continue from a replied assignment for the same goal and role");
    const pin=b.skills?.[a.skill];
    if (!pin || !isAbsolute(pin.path)) throw Error("Select an approved skill for "+a.role+": "+Object.keys(b.skills??{}).join(", "));
    const candidateSha256=anchor(a,goal);
    const candidate={ownerId:producer.ownerId,goalId:a.goalId,revision:a.revision,candidateSha256};
    const identity={ownerId:producer.ownerId,roleId:a.role,botId:b.botId};
    const lock=await prepareRoleRun(ports.profiles,producer,{candidate,identity,
      projectRevision:b.projectRevision,permissionRef:b.permissionRef,primary:{source:a.skill,bytes:readFileSync(pin.path),sha256:pin.sha256},supporting:[]},
      new Set(Object.keys(b.skills)));
    const memories=await ports.experiences.listVerified(producer,identity);
    if (memories.kind!=="ok") throw Error("Verified experience lookup unavailable");
    const snapshot=JSON.stringify({lock,experiences:memories.value});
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
    const jsonTransport=" Pass the UTF-8 JSON through Orca reply --body-file so shell quoting cannot alter it.";
    const returnFormat=(a.role==="ot" && otManifest?.candidateSha256===candidateSha256
      ? "In this assigned OT chat, use inspect to read the exact originals, evidence to record independent ot: test observations, and ot to register the verdict with their evidence IDs. Answer the original Orca handoff with one JSON object containing disposition and requiredOutputs. In requiredOutputs set candidate_id to the exact candidate hash, verdict to the registered verdict, and evidence_refs to an array including the cited evidence IDs. Use blocked or needs_owner with a reason when testing cannot proceed."
      : "Answer the original Orca handoff with one JSON object containing disposition (ready, blocked or needs_owner), requiredOutputs, and reason for a blocker. For small deliverables return files as [{path,base64}] inline from the produced bytes; use your own temporary workspace for local tests. Do not guess a project or NAS write path. Wiki: record the supplied stage facts and query authorized originals; distinguish a pre-submission lookup from a verified post-archive source.")+jsonTransport;
    const body=JSON.stringify({projectBrief:readProjectBrief(briefDirectory,producer.ownerId,producer.projectId,projectRef),
      projectRef,goal:registered,assignment:a.assignmentId,correlationId:randomUUID(),instructions:a.instructions,defect:a.defect,replyTo,stageRecord,sessionName,
      anchor:candidateSha256,separateChat:a.separateChat===true || undefined,continueFrom:a.continueFrom,
      ...(otManifest?.candidateSha256===candidateSha256 && {otManifest}),profile:JSON.parse(snapshot),returnFormat});
    if (a.defect && a.defect.candidate!==candidateSha256) throw Error("Defect assignment is stale");
    if (baseline(a)!==goal || anchor(a,goal)!==candidateSha256) throw Error("Assignment input changed");
    const {runId,senderHandle}=await assignmentRoute(a);
    const createTask=["orchestration","task-create","--environment","local",...senderArgs(senderHandle),
      "--run",runId,"--task-title",title,"--spec-file","-","--full","--json"];
    await call.prepare?.(createTask);
    const fresh=db.prepare(`INSERT INTO runtime_assignment(scope,goal,revision,assignment,role,bot,title,body,input,snapshot,run,sender,defect,supersedes) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(
        SELECT 1 FROM core_candidate c JOIN core_acceptance ac ON ac.candidate=c.sequence
        WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=?)
        AND NOT EXISTS(SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND supersedes=?)
        AND (SELECT max(revision) FROM core_goal WHERE owner=? AND project=? AND goal=?)=?
        ON CONFLICT DO NOTHING`)
      .run(...key(a),a.role,b.botId,title,body,input,snapshot,runId,senderHandle,a.defect ? JSON.stringify(a.defect) : null,a.supersedes??null,producer.ownerId,producer.projectId,a.goalId,a.revision,
        scope,a.goalId,a.revision,a.supersedes??null,producer.ownerId,producer.projectId,a.goalId,a.revision);
    if (!fresh.changes) {
      if (get(a)) return assign(a);
      throw Error("Goal is accepted or superseded");
    }
    try {
      const created=await call(createTask,Buffer.from(body));
      const task=created?.result?.task;
      if (created?.ok && task?.run_id===runId && /^task_[a-z0-9]+$/i.test(task.id)) {
        db.prepare("UPDATE runtime_assignment SET native_task=? WHERE scope=? AND goal=? AND revision=? AND assignment=?")
          .run(task.id,...key(a));
      }
    } catch { /* Reconcile by immutable title and spec before any handoff. */ }
    return collect(a);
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

  async function continuationChat(a,row) {
    const spec=JSON.parse(row.body);
    if (spec.separateChat || row.role==="ot") return {chat:null};
    const previousAssignment=row.supersedes ?? spec.continueFrom;
    const prior=previousAssignment ? get({...a,assignmentId:previousAssignment}) : earlierAssignment.get(...key(a));
    if (!prior) return {chat:null};
    if (previousAssignment && (prior.role!==row.role || prior.bot!==row.bot || prior.run!==row.run ||
        prior.sender!==row.sender || JSON.parse(prior.body).replyTo!==spec.replyTo ||
        ((row.role==="audit_pm" || (row.supersedes && prior.reply===null)) && JSON.parse(prior.body).anchor!==spec.anchor))) return {chat:null};
    if (!prior.sending) return row.supersedes && legacyUnsent(prior) ? {chat:null} : {state:"unknown"};

    const chat=await findChat(prior);
    if (!chat) return {state:"unknown"};
    const list=await call(["bot","chats","--environment","local","--bot",row.bot,"--json"]);
    if (!list?.ok || !Array.isArray(list.result?.chats)) return {state:"unknown"};
    const original=list.result.chats.find(candidate=>candidate.id===chat);
    if (!original || original.closed) return {state:"blocked",reason:"Reopen the original role chat or explicitly request a separate chat."};
    if (prior.reply!==null) {
      if (!prior.task_settled) await response(prior,chat,prior.reply);
      return {chat};
    }
    const mail=await mailboxReply(prior,chat);
    if (mail?.conflict) return {state:"conflict",reason:"Different outcomes for the prior role handoff."};
    const trace=mail ? undefined : await readAssignmentTrace(prior,chat);
    const reply=mail?.body ?? (trace?.done ? trace.answer : null);
    if (reply) {
      const saved=await rememberChat({goalId:prior.goal,revision:prior.revision,assignmentId:prior.assignment},chat,reply);
      if (!saved || !(await response(saved,chat,saved.reply)).taskSettled) return {state:"unknown"};
      return {chat};
    }
    return trace?.done ? {state:"blocked",reason:"The original role chat ended without a verified reply."} : {state:"unknown"};
  }
  async function deliver(a,row) {
    let task=row.native_task;
    if (!task) {
      const list=await call(["orchestration","task-list","--environment","local","--run",row.run,"--full","--json"]);
      const hits=list?.ok && list.result.tasks.filter(t=>(t.task_title??t.title)===row.title && t.spec===row.body
        && (!t.run_id || t.run_id===row.run) && /^task_[a-z0-9]+$/i.test(t.id));
      if (hits?.length!==1) return false;
      task=hits[0].id;
    }
    if (!currentAssignment(row,baseline(a))) return false;
    const route=await continuationChat(a,row);
    if (route.state) return route;
    const {chat}=route;
    const send=["orchestration","send","--environment","local","--to","bot:"+row.bot,
      "--run",row.run,...senderArgs(row.sender),"--task-id",task,"--chat",chat ?? "new","--type","handoff",
      "--subject",row.title,"--body-file","-","--json"];
    await call.prepare?.(send);
    if (beforeAssignmentSend && !await beforeAssignmentSend(a)) return false;
    if (!currentAssignment(row,baseline(a))) return false;
    const claim=db.prepare("UPDATE runtime_assignment SET native_task=?,chat=?,sending=1 WHERE scope=? AND goal=? AND revision=? AND assignment=? AND sending=0")
      .run(task,chat,...key(a));
    if (claim.changes) {
      const receipt=await call(send,Buffer.from(row.body));
      if (receipt?.ok && /^msg_[a-z0-9]+$/i.test(receipt.result?.messageId)) {
        db.prepare("UPDATE runtime_assignment SET message=? WHERE scope=? AND goal=? AND revision=? AND assignment=?")
          .run(receipt.result.messageId,...key(a));
      }
    }
    return true;
  }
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
    const disposition = outputs?.disposition;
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
    return fields.candidate_id===candidateSha256 && fields.verdict===verdict.verdict
      && Array.isArray(fields.evidence_refs) && verdict.evidenceIds.every(id=>fields.evidence_refs.includes(id));
  }
  async function response(row, chat, reply) {
    const review=reviewReply(row,reply);
    let taskSettled=Boolean(row.task_settled);
    const status=review.state==="present"?"completed":"blocked";
    if (taskSettled) {
      try {
        const list=await call(["orchestration","task-list","--environment","local","--run",row.run,"--full","--json"]);
        taskSettled=list?.ok && list.result.tasks.some(t=>t.id===row.native_task && t.status===status);
      } catch { return {state:"replied",chat,reply,outputReview:review,taskSettled:false}; }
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
    return {state:"replied",chat,reply,outputReview:review,taskSettled};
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

  async function matchingMail(run, recipient, predicate) {
    for (const limit of [100,500]) {
      const data=await call(["orchestration","inbox","--environment","local","--run",run,...(recipient ? ["--terminal",recipient] : []),
        "--full","--limit",String(limit),"--json"]);
      if (!data?.ok || !Array.isArray(data.result?.messages)) return [];
      if (limit===500 || data.result.messages.length<limit) return data.result.messages.filter(predicate);
    }
    return [];
  }

  function isBotAnswer(message,request) {
    try {
      const payload=typeof message.payload==="string"?JSON.parse(message.payload):message.payload;
      return payload?.requestId===request && Boolean(payload.botAnswer);
    } catch { return false; }
  }

  async function outgoingHandoff(row, chat) {
    const target="orca_session_id:"+chat;
    const matches=await matchingMail(row.run,target,m=>m.run_id===row.run && m.type==="handoff" && m.from_handle===row.sender
      && m.to_handle===target && m.subject===row.title && m.body===row.body && (!row.message || row.message===m.id));
    if (matches.length===1 && /^msg_[a-z0-9]+$/i.test(matches[0].id)) return matches[0].id;
  }

  async function mailboxReply(row, chat) {
    const worker="orca_session_id:"+chat, sender=row.sender, target="run:"+row.run;
    const request=row.message ?? await outgoingHandoff(row,chat);
    if (!request) return;
    // 비서 채팅 소유 Run의 정식 답변은 비서 세션이나 Run에 도착한다.
    const answers=await matchingMail(row.run,sender.startsWith("orca_session_id:") ? null : target,m=>{
      if (m.run_id!==row.run || m.type!=="status" || m.from_handle!==worker || ![target,sender].includes(m.to_handle)
        || m.thread_id!==request || typeof m.body!=="string" || !m.body.trim()) return false;
      return isBotAnswer(m,request);
    });
    const required=JSON.parse(row.snapshot).lock.requiredOutputs;
    // Orca gives acknowledgements and results the same reply metadata. Only role output is actionable.
    const replies=answers.filter(m=>{
      try {
        const out=JSON.parse(m.body);
        return ["ready","blocked","needs_owner"].includes(out.disposition)
          || required.some(name=>Object.hasOwn(out.requiredOutputs ?? out,name));
      } catch { return false; }
    });
    const distinct=new Set(replies.map(m=>m.body));
    if (distinct.size>1) return {conflict:true};
    if (distinct.size===1) return {body:replies[0].body};
  }
  async function rememberChat(a, chat, reply) {
    const updated=db.prepare(`UPDATE runtime_assignment SET chat=?,reply=coalesce(reply,?)
      WHERE scope=? AND goal=? AND revision=? AND assignment=? AND (chat IS NULL OR chat=?)`)
      .run(chat,reply,...key(a),chat);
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
  async function collect(a) {
    baseline(a);
    let row=get(a);
    if (!row || binding(row.role).botId!==row.bot) throw Error("Assignment binding unavailable");
    const fresh=()=>currentAssignment(row,baseline(a));
    if (!fresh()) {
      // A retained reply can settle its original native task, never a newer build.
      if (row.reply!==null) await response(row,row.chat,row.reply);
      return {state:"stale"};
    }
    if (row.reply!==null) {
      await nameChat(row).catch(()=>{});
      return response(row,row.chat,row.reply);
    }
    if (legacyUnsent(row)) return {state:"blocked",reason:"This prepared assignment predates project briefs. Use reassign_role with this assignment as supersedes and a new assignment ID."};
    if (!row.sending) {
      try {
        const delivery=await deliver(a,row);
        if (delivery!==true) return delivery || {state:"unknown"};
      } catch { /* Inspect chat after an uncertain send. */ }
      row=get(a);
    }
    let chat=row.chat;
    try {
      chat=await findChat(row);
      if (chat) {
        const mail=await mailboxReply(row,chat).catch(()=>undefined);
        if (mail?.conflict) return {state:"conflict",reason:"Different outcomes for the same handoff. Review the original replies before proceeding."};
        if (mail) {
          if (!fresh()) return {state:"stale"};
          const stored=await rememberChat(a,chat,mail.body);
          return stored ? response(stored,chat,stored.reply) : {state:"unknown"};
        }
        const trace=await readAssignmentTrace(row,chat);
        if (trace) {
          const reply=trace.done ? trace.answer : null;
          if (!fresh()) return {state:"stale"};
          const stored=await rememberChat(a,chat,reply);
          if (!stored) return {state:"unknown"};
          if (stored.reply!==null) return response(stored,chat,stored.reply);
          if (trace.done) return {state:"blocked_no_wake",chat,
            reason:"The assigned chat ended without a verified role response."};
          return {state:"waiting",chat};
        }
        if (sessionNameOf(row) && (row.chat || await outgoingHandoff(row,chat)) && fresh())
          await rememberChat(a,chat,null);
      }
    } catch { /* Incomplete history is never proof of completion. */ }
    return {state:row.message?"sent":"unknown",message:row.message};
  }
  function list(goalId,revision) {
    return db.prepare(`SELECT a.assignment,a.role,a.native_task,a.message,a.chat,a.defect,a.supersedes,a.reply IS NOT NULL AS replied,
      n.name AS chat_name,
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
      && (!projectRef || JSON.parse(row.body).projectRef===projectRef)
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
  function unfinished(goal,revision) {
    const rows=forGoal(goal,revision);
    const replaced=new Set(rows.map(r=>r.supersedes).filter(Boolean));
    return rows.filter(r=>!replaced.has(r.assignment) && (!r.reply || reviewReply(r,r.reply).state!=="present"))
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
  return {assign,collect,wait,list,unfinished,pmProof,evaluatorAssignment,hasOtAssignment,otProof,binding,reconcileWakes,observeRepair,canContinue};
}
