// Orca 역할 배정과 응답 유실 이후의 원래 요청을 추적한다.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sha256, validArchiveReference } from "../../contracts/archive-v1.mts";
import { createProfilePorts } from "../profile-binding/profile-ports.mts";
import { checkRoleOutputs, prepareRoleRun } from "../profile-binding/role-run.mts";

export function openAssignments({db, config, scope, call, producer, experiences, originFor, nativeSession}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_assignment(
    scope TEXT, goal TEXT, revision INTEGER, assignment TEXT, role TEXT, bot TEXT, title TEXT, body TEXT,
    input TEXT, snapshot TEXT, run TEXT, sender TEXT, message TEXT, chat TEXT, reply TEXT, native_task TEXT, sending INTEGER DEFAULT 0, task_settled INTEGER DEFAULT 0, defect TEXT, supersedes TEXT,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_native_run(scope TEXT, chat TEXT, run TEXT, PRIMARY KEY(scope,chat)) STRICT;`);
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
  function baseline(a) {
    const row=db.prepare("SELECT revision,value FROM core_goal WHERE owner=? AND project=? AND goal=? ORDER BY revision DESC LIMIT 1")
      .get(producer.ownerId,producer.projectId,a.goalId);
    if (!row || row.revision!==a.revision) throw Error("Register current goal before dispatch");
    return row.value;
  }
  function anchor(a, goal) {
    return db.prepare("SELECT hash FROM core_candidate WHERE owner=? AND project=? AND goal=? AND revision=? ORDER BY sequence DESC LIMIT 1")
      .get(producer.ownerId,producer.projectId,a.goalId,a.revision)?.hash ?? sha256(Buffer.from(goal));
  }
  function senderArgs(sender) {
    if (!nativeSession) return ["--from", sender];
    if (sender !== "orca_session_id:" + nativeSession) throw Error("Assignment belongs to a different Orca caller");
    return [];
  }
  const nativeRun = db.prepare("SELECT run FROM runtime_native_run WHERE scope=? AND chat=?");
  function isNativeGoal(goalId, revision) {
    const origin = originFor(goalId, revision);
    return Boolean(origin && (origin.chatId === nativeSession || nativeRun.get(scope, origin.chatId)));
  }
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
    if (a.supersedes) {
      const prior=get({...a,assignmentId:a.supersedes});
      if (!prior || prior.role!==a.role || prior.assignment===a.assignmentId) throw Error("Original assignment does not match repair role");
    }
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
    const title="Agent-One "+randomUUID();
    const body=JSON.stringify({goal:JSON.parse(goal),assignment:a.assignmentId,instructions:a.instructions,defect:a.defect,
      anchor:candidateSha256,profile:JSON.parse(snapshot),returnFormat:"Reply in this chat with one JSON object containing the requiredOutputs fields as meaningful strings or structured documents. Report missing evidence explicitly."});
    if (a.defect && a.defect.candidate!==candidateSha256) throw Error("Defect assignment is stale");
    if (baseline(a)!==goal || anchor(a,goal)!==candidateSha256) throw Error("Assignment input changed");
    const {runId,senderHandle}=await assignmentRoute(a);
    const createTask=["orchestration","task-create","--environment","local",...senderArgs(senderHandle),
      "--run",runId,"--task-title",title,"--spec-file","-","--full","--json"];
    await call.prepare?.(createTask);
    const fresh=db.prepare(`INSERT INTO runtime_assignment(scope,goal,revision,assignment,role,bot,title,body,input,snapshot,run,sender,defect,supersedes) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(
        SELECT 1 FROM core_candidate c JOIN core_acceptance ac ON ac.candidate=c.sequence
        WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=?)
        AND (SELECT max(revision) FROM core_goal WHERE owner=? AND project=? AND goal=?)=?
        ON CONFLICT DO NOTHING`)
      .run(...key(a),a.role,b.botId,title,body,input,snapshot,runId,senderHandle,a.defect ? JSON.stringify(a.defect) : null,a.supersedes??null,producer.ownerId,producer.projectId,a.goalId,a.revision,
        producer.ownerId,producer.projectId,a.goalId,a.revision);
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
      if (hits?.length!==1) return false;
      task=hits[0].id;
    }
    if (anchor(a,baseline(a))!==JSON.parse(row.snapshot).lock.candidate.candidateSha256) return false;
    const send=["orchestration","send","--environment","local","--to","bot:"+row.bot,
      "--run",row.run,...senderArgs(row.sender),"--task-id",task,"--chat","new","--type","handoff",
      "--subject",row.title,"--body-file","-","--json"];
    await call.prepare?.(send);
    const claim=db.prepare("UPDATE runtime_assignment SET native_task=?,sending=1 WHERE scope=? AND goal=? AND revision=? AND assignment=? AND sending=0")
      .run(task,...key(a));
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
    const fields=wrapper && typeof wrapper==="object" && !Array.isArray(wrapper) ? wrapper : outputs;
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
  async function mailReply(row, chat) {
    if (!row.message) return null;
    const mailbox = await call(["orchestration","inbox","--environment","local","--run",row.run,"--limit","100","--full","--json"]);
    const messages = mailbox?.ok && mailbox.result.messages;
    if (!Array.isArray(messages)) return null;
    const replies = messages.filter(message => {
      if (message.run_id !== row.run || message.from_handle !== "orca_session_id:" + chat
        || !["run:" + row.run, row.sender].includes(message.to_handle) || message.type !== "status"
        || typeof message.body !== "string" || !message.body.trim()) return false;
      let payload = message.payload;
      if (typeof payload === "string") {
        try { payload = JSON.parse(payload); } catch { return false; }
      }
      return payload?.requestId === row.message;
    });
    const complete = replies.filter(message => reviewReply(row, message.body).state === "present");
    const candidate = complete.length ? complete : replies;
    return candidate.length === 1 ? candidate[0].body : null;
  }
  async function collect(a) {
    baseline(a);
    let row=get(a);
    if (!row || binding(row.role).botId!==row.bot) throw Error("Assignment binding unavailable");
    const fresh=()=>anchor(a,baseline(a))===JSON.parse(row.snapshot).lock.candidate.candidateSha256;
    if (!fresh()) {
      // A retained reply can settle its original native task, never a newer build.
      if (row.reply!==null) await response(row,row.chat,row.reply);
      return {state:"stale"};
    }
    if (row.reply!==null) return response(row,row.chat,row.reply);
    if (!row.sending) {
      try { if (!await deliver(a,row)) return {state:"unknown"}; } catch { /* Inspect chat after an uncertain send. */ }
      row=get(a);
    }
    let chat=row.chat;
    try {
      if (!chat) {
        const list=await call(["bot","chats","--environment","local","--bot",row.bot,"--json"]);
        const matches=list.ok && list.result.chats.filter(c=>c.title===row.title || c.title?.endsWith(": "+row.title));
        if (matches?.length===1 && /^[a-z0-9-]{12,128}$/i.test(matches[0].id)) chat=matches[0].id;
      }
      if (chat) {
        const trace=await call(["agent","read","--environment","local","orca_session_id:"+chat,"--limit","100","--json"]);
        const entries=trace?.result?.entries ?? [];
        const first=entries.findIndex(e=>e.role==="user" && e.text?.includes(row.title) && e.text.includes(row.body));
        if (trace?.ok && first>=0 && !entries.slice(first+1).some(e=>e.role==="user")) {
          const last=entries.filter(e=>e.kind==="message" && e.role==="assistant").at(-1);
          let reply = null;
          if (trace.result.state === "done") {
            reply = last?.text?.trim() && last.text.trim() !== "NO_REPLY" ? last.text : await mailReply(row, chat);
          }
          if (!fresh()) return {state:"stale"};
          db.prepare("UPDATE runtime_assignment SET chat=?,reply=coalesce(reply,?) WHERE scope=? AND goal=? AND revision=? AND assignment=?")
            .run(chat,reply,...key(a));
          return reply ? response(row,chat,reply) : {state:"waiting",chat};
        }
      }
    } catch { /* Incomplete history is never proof of completion. */ }
    return {state:row.message?"sent":"unknown",message:row.message};
  }
  function list(goalId,revision) {
    return db.prepare("SELECT assignment,role,native_task,message,chat,defect,reply IS NOT NULL AS replied FROM runtime_assignment WHERE scope=? AND goal=? AND revision=?")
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
  return {assign,collect,wait,list,unfinished,binding,isNativeGoal};
}
