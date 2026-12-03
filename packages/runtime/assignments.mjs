// Orca 역할 배정과 응답 유실 이후의 원래 요청을 추적한다.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sha256, validArchiveReference } from "../../contracts/archive-v1.mts";
import { createProfilePorts, readRole } from "../profile-binding/profile-ports.mts";
import { checkRoleOutputs, prepareRoleRun } from "../profile-binding/role-run.mts";

const chatId = id => typeof id==="string" && /^[a-z0-9-]{12,128}$/i.test(id);
const messageId = id => typeof id==="string" && /^msg_[a-z0-9]+$/i.test(id);
const sessionPrefix = "orca_session_id:";
// Orca 1.4.287 caps the title at 80 and can prepend a 40-character sender followed by ": ".
const subjectLimit = 38;
const titleSeparator = " · ";

function titlePart(text, limit) {
  const clean=text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi," ")
    .replace(/[\p{Cc}\p{Cf}\s]+/gu," ").trim();
  if (clean.length<=limit) return clean;
  return clean.slice(0,limit-1).replace(/[\uD800-\uDBFF]$/u,"").trimEnd()+"…";
}

function assignmentTurn(trace, row) {
  const entries=trace?.result?.entries;
  if (!trace?.ok || !Array.isArray(entries)) return;
  const first=entries.findIndex(e=>e.role==="user" && e.text?.includes(row.title) && e.text.includes(row.body));
  if (first<0) return;
  const next=entries.findIndex((e,i)=>i>first && e.role==="user");
  const last=entries.slice(first+1,next<0?undefined:next).filter(e=>e.kind==="message" && e.role==="assistant").at(-1);
  const text=trace.result.state==="done" ? last?.text?.trim() : undefined;
  return {reply:text && text!=="NO_REPLY" ? last.text : null, silent:text==="NO_REPLY"};
}

export function openAssignments({db, config, scope, call, producer, experiences, originFor, nativeSession}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_assignment(
    scope TEXT, goal TEXT, revision INTEGER, assignment TEXT, role TEXT, bot TEXT, title TEXT, body TEXT,
    input TEXT, snapshot TEXT, run TEXT, sender TEXT, message TEXT, chat TEXT, reply TEXT, native_task TEXT, sending INTEGER DEFAULT 0, task_settled INTEGER DEFAULT 0, defect TEXT, supersedes TEXT,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_native_run(scope TEXT, chat TEXT, run TEXT, PRIMARY KEY(scope,chat)) STRICT;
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
  const lane = row => [scope,row.goal,row.role,row.bot];
  const laneWhere = "scope=? AND goal=? AND role=? AND bot=?";
  const mappedChat = `SELECT chat FROM runtime_assignment WHERE ${laneWhere} AND chat IS NOT NULL ORDER BY rowid DESC LIMIT 1`;
  const awaitingTurn = `FROM runtime_assignment WHERE ${laneWhere} AND sending=1 AND reply IS NULL`;
  const pending = row => db.prepare(`SELECT * ${awaitingTurn} ORDER BY rowid LIMIT 1`).get(...lane(row));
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
    if (run && run.objective !== objective) throw Error("This Orca chat already has a different Run");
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
    if (!prior || prior.assignment===a.assignmentId || (a.defect && prior.role!==a.role)) throw Error("Invalid predecessor");
    const stale=!currentAssignment(prior,baseline(a));
    if (!a.defect && !stale && (!prior.reply || reviewReply(prior,prior.reply).state==="present"))
      throw Error("Collect a blocked or incomplete handoff before reassigning");
    if (db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND supersedes=?")
        .get(scope,a.goalId,a.revision,a.supersedes)) throw Error("Assignment already replaced");
  }
  async function assign(a) {
    const instructions = a.instructions;
    if (!validArchiveReference(a.assignmentId) || typeof instructions !== "string" || !instructions.trim()
      || !instructions.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(instructions)
      || instructions.length > 4000)
      throw Error("Invalid assignment");
    if (a.role==="technical_research" || a.role==="secretary") throw Error("Role requires direct owner interaction");
    const b=binding(a.role), goal=baseline(a);
    const input=JSON.stringify([a.role,a.instructions,a.skill,a.defect ?? null,a.supersedes ?? null]);
    const old=get(a);
    if (old) {
      if (old.input!==input) throw Error("Assignment ID reused");
      return collect(a);
    }
    if (a.supersedes) predecessor(a);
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
    const registeredGoal=JSON.parse(goal);
    const label=titlePart(b.displayName,16) || readRole(a.role).displayName;
    const summaryLimit=subjectLimit-titleSeparator.length-label.length;
    const summary=titlePart(a.instructions,summaryLimit) || titlePart(registeredGoal.objective,summaryLimit) || "Agent-One";
    const title=summary+titleSeparator+label;
    const origin=db.prepare("SELECT chat FROM runtime_origin WHERE scope=? AND goal=? AND revision=?").get(scope,a.goalId,a.revision);
    const replyTo=origin && "orca_session_id:"+origin.chat;
    const stageRecord=a.role==="wiki" ? {goal:JSON.parse(goal),assignments:list(a.goalId,a.revision),
      candidate:db.prepare("SELECT hash FROM core_candidate WHERE owner=? AND project=? AND goal=? AND revision=? ORDER BY sequence DESC LIMIT 1")
        .get(producer.ownerId,producer.projectId,a.goalId,a.revision)?.hash ?? null} : undefined;
    const body=JSON.stringify({goal:registeredGoal,assignment:a.assignmentId,instructions:a.instructions,defect:a.defect,replyTo,stageRecord,
      correlationId:randomUUID(),
      anchor:candidateSha256,profile:JSON.parse(snapshot),returnFormat:"Answer the original Orca handoff with one JSON object containing disposition (ready, blocked or needs_owner), requiredOutputs, and reason for a blocker. For small deliverables return files as [{path,base64}] inline from the produced bytes; use your own temporary workspace for local tests. Do not guess a project or NAS write path. Wiki: record the supplied stage facts and query authorized originals; distinguish a pre-submission lookup from a verified post-archive source."});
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
  async function deliver(a,row) {
    let task=row.native_task;
    if (!task) {
      const list=await call(["orchestration","task-list","--environment","local","--run",row.run,"--full","--json"]);
      const hits=list?.ok && list.result.tasks.filter(t=>(t.task_title??t.title)===row.title && t.spec===row.body
        && (!t.run_id || t.run_id===row.run) && /^task_[a-z0-9]+$/i.test(t.id));
      if (hits?.length!==1) return {state:"unknown"};
      task=hits[0].id;
    }
    const previous=pending(row);
    if (previous && (previous.revision!==row.revision || previous.assignment!==row.assignment)) {
      await observe(previous);
      if (previous.sender===row.sender) {
        const recovered=get({goalId:previous.goal,revision:previous.revision,assignmentId:previous.assignment});
        if (recovered.reply!==null) await response(recovered,recovered.chat,recovered.reply);
      }
    }
    const target=db.prepare(mappedChat).get(...lane(row))?.chat ?? null;
    if (target) {
      const known=(await botChats(row)).find(c=>c.id===target);
      if (known?.closed || known?.archived) return {state:"blocked",reason:"mapped_chat_closed",chat:target};
      if (!known) return {state:"unknown"};
    }
    const send=["orchestration","send","--environment","local","--to","bot:"+row.bot,
      "--run",row.run,...senderArgs(row.sender),"--task-id",task,"--chat",target??"new","--type","handoff",
      "--subject",row.title,"--body-file","-","--full","--json"];
    await call.prepare?.(send);
    if (!currentAssignment(row,baseline(a))) return {state:"stale"};
    // Check again after preparing the native caller. Other processes use the same reservation.
    const claim=db.prepare(`UPDATE runtime_assignment SET native_task=?,chat=?,sending=1
      WHERE scope=? AND goal=? AND revision=? AND assignment=? AND sending=0
      AND NOT EXISTS(SELECT 1 ${awaitingTurn}) AND (${mappedChat}) IS ?`)
      .run(task,target,...key(a),...lane(row),...lane(row),target);
    if (!claim.changes) return {state:"unknown"};
    const receipt=await call(send,Buffer.from(row.body));
    if (receipt?.ok) {
      const delivered=outgoingMail(receipt.result?.message,{...row,chat:target});
      if (delivered) recordDelivery(row,delivered.chat,delivered.message);
      else if (messageId(receipt.result?.messageId)) recordDelivery(row,target,receipt.result.messageId);
    }
  }
  async function botChats(row) {
    const res=await call(["bot","chats","--environment","local","--bot",row.bot,"--all","--json"]);
    return res?.ok && Array.isArray(res.result?.chats) ? res.result.chats : [];
  }
  function outgoingMail(entry,row) {
    if (!messageId(entry?.id) || (row.message && row.message!==entry.id)
      || entry.type!=="handoff" || entry.subject!==row.title || entry.body!==row.body
      || entry.run_id!==row.run || entry.from_handle!==row.sender
      || typeof entry.to_handle!=="string" || !entry.to_handle.startsWith(sessionPrefix)) return;
    const chat=entry.to_handle.slice(sessionPrefix.length);
    if (chatId(chat) && (!row.chat || row.chat===chat)) return {chat,message:entry.id};
  }
  function recordDelivery(row,chat,message) {
    db.prepare(`UPDATE runtime_assignment SET chat=coalesce(chat,?),message=coalesce(message,?)
      WHERE scope=? AND goal=? AND revision=? AND assignment=? AND (chat IS NULL OR chat=?)`)
      .run(chat,message,scope,row.goal,row.revision,row.assignment,chat);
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
    return checkRoleOutputs(lock,lock.candidate,documents);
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
  async function candidateChats(row) {
    if (row.chat) return [row.chat];
    const outgoing=await matchingMail(row.run,null,m=>outgoingMail(m,row)).catch(()=>[]);
    if (outgoing.length===1) {
      const {chat,message}=outgoingMail(outgoing[0],row);
      recordDelivery(row,chat,message);
      return [chat];
    }
    return [...new Set((await botChats(row)).filter(c=>chatId(c.id)
      && (c.title===row.title || c.title?.endsWith(": "+row.title))).map(c=>c.id))];
  }
  async function findChat(row) {
    const chats=await candidateChats(row);
    if (chats.length===1) return chats[0];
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

  async function mailboxReply(row, chat) {
    const worker="orca_session_id:"+chat, sender=row.sender, target="run:"+row.run;
    let request=row.message;
    if (!request) {
      const outgoing=await matchingMail(row.run,worker,m=>m.run_id===row.run && m.type==="handoff" && m.from_handle===sender
        && m.to_handle===worker && m.subject===row.title && m.body===row.body);
      if (outgoing.length!==1 || !/^msg_[a-z0-9]+$/i.test(outgoing[0].id)) return;
      request=outgoing[0].id;
    }
    // 비서 채팅 소유 Run의 정식 답변은 비서 세션이나 Run에 도착한다.
    const answers=await matchingMail(row.run,sender.startsWith("orca_session_id:") ? null : target,m=>{
      if (m.run_id!==row.run || m.type!=="status" || m.from_handle!==worker || ![target,sender].includes(m.to_handle)
        || m.thread_id!==request || typeof m.body!=="string" || !m.body.trim()) return false;
      try {
        const payload=typeof m.payload==="string"?JSON.parse(m.payload):m.payload;
        return payload?.requestId===request && Boolean(payload.botAnswer);
      } catch { return false; }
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
  function canCollect(row) {
    const latest=db.prepare("SELECT revision,value FROM core_goal WHERE owner=? AND project=? AND goal=? ORDER BY revision DESC LIMIT 1")
      .get(producer.ownerId,producer.projectId,row.goal);
    return latest?.revision===row.revision && currentAssignment(row,latest.value);
  }
  async function observe(row) {
    const matches=[];
    for (const chat of await candidateChats(row)) {
      const mail=await mailboxReply(row,chat).catch(()=>undefined);
      if (mail?.conflict) return {conflict:true};
      if (mail) {
        matches.push({chat,reply:mail.body});
        continue;
      }
      const trace=await call(["agent","read","--environment","local",sessionPrefix+chat,"--limit","100","--json"]);
      const turn=assignmentTurn(trace,row);
      if (turn) matches.push({chat,...turn});
    }
    if (matches.length!==1) return;
    const turn=matches[0];
    const current=canCollect(row);
    db.prepare(`UPDATE runtime_assignment SET chat=?,reply=coalesce(reply,?),sending=CASE WHEN ? THEN 2 ELSE sending END
      WHERE scope=? AND goal=? AND revision=? AND assignment=? AND (chat IS NULL OR chat=?)`)
      .run(turn.chat,current?turn.reply:null,Number(Boolean(turn.silent || (!current && turn.reply))),
        scope,row.goal,row.revision,row.assignment,turn.chat);
    return turn;
  }
  async function collect(a) {
    baseline(a);
    let row=get(a);
    if (!row || binding(row.role).botId!==row.bot) throw Error("Assignment binding unavailable");
    if (!canCollect(row)) {
      // A retained reply can settle its original native task, never a newer build.
      if (row.reply!==null) await response(row,row.chat,row.reply);
      return {state:"stale"};
    }
    if (row.reply!==null) return response(row,row.chat,row.reply);
    if (!row.sending) {
      let deferred;
      try { deferred=await deliver(a,row); } catch { /* Inspect chat after an uncertain send. */ }
      row=get(a);
      if (!row.sending) return deferred ?? {state:"unknown"};
    }
    try {
      const observed=await observe(row);
      row=get(a);
      if (!canCollect(row)) return {state:"stale"};
      if (observed?.conflict) return {state:"conflict",reason:"Different outcomes for the same handoff. Review the original replies before proceeding."};
      if (row.reply!==null) return response(row,row.chat,row.reply);
      if (observed) return {state:"waiting",chat:row.chat};
    } catch { /* Incomplete history is never proof of completion. */ }
    return {state:row.message?"sent":"unknown",message:row.message};
  }
  function list(goalId,revision) {
    return db.prepare(`SELECT a.assignment,a.role,a.native_task,a.message,a.chat,a.defect,a.supersedes,a.reply IS NOT NULL AS replied,
      CASE WHEN w.receipt IS NOT NULL THEN 'verified' WHEN w.rowid IS NOT NULL THEN 'unknown' END AS wake
      FROM runtime_assignment a LEFT JOIN runtime_assignment_wake w USING(scope,goal,revision,assignment)
      WHERE a.scope=? AND a.goal=? AND a.revision=?`)
      .all(scope,goalId,revision);
  }
  function unfinished(goal,revision) {
    const rows=db.prepare("SELECT * FROM runtime_assignment WHERE scope=? AND goal=? AND revision=?").all(scope,goal,revision);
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
        if (hits.length===1) db.prepare("UPDATE runtime_assignment_wake SET receipt=? WHERE scope=? AND goal=? AND revision=? AND assignment=?")
          .run(hits[0].id,...params);
      } catch { /* Later reconciliation looks up the original receipt after an uncertain send. */ }
    }
  }
  return {assign,collect,wait,list,unfinished,binding,reconcileWakes};
}
