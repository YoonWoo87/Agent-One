// 합성 Orca Item과 등록 사건으로 비서의 운영 상태 전환을 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { GoalLedger } from "../../packages/core/goal-ledger.mts";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { receiveRegisteredItemReply } from "../../packages/runtime/registered-item-replies.mjs";
import { openRuntime } from "../../packages/runtime/runtime.mjs";
import { openItemProgress } from "../../packages/runtime/item-progress.mjs";

const itemNumber = 127, wakeId = "synthetic-deploy-001", chatId = "synthetic-secretary-chat";
const botId = "synthetic-secretary-bot";
const ok = result => ({ok:true,result});
const target = (goalId,pmRole="software_pm",projectRef=goalId) => ({goalId,pmRole,projectRef});
const workerBot="synthetic-repair-bot", workerChat="synthetic-repair-chat", nativeRun="run_repair";
const attempts = ["Official buying power and positions returned HTTP 200",
  "Official transactions returned their last page without an opening balance"];
const noWake = {itemNumber,expectedVersion:8,wakeId:"",nextActions:[],attempts,
  missing:"Settled cash at the reference time remains unproven",
  prerequisite:"An authorized record of the opening settled balance",
  waitResult:{result:"closed",what:"필요한 결과"},remainingWork:[{work:"결과를 대조한다",needsResult:true}],ownerSteps:["다음 단계 승인"]};

function ownerConfirmation(item,owner,request=noWake) {
  return JSON.stringify({state:"external_block_confirmed",itemUid:item.uid,owner,missing:request.missing,prerequisite:request.prerequisite});
}

function fixture(t,legacyItemCompletions,workerRole="software_pm",extra={}) {
  const root = mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-item-"));
  const item = {uid:"synthetic-item",number:itemNumber,version:8,lastEventId:"e8",status:"in_progress",
    owner:{botId},assignee:{kind:"bot",botId},chat:{id:chatId},links:[],wait:null};
  const automation = {id:wakeId,name:"Production deploy",enabled:true,once:{by:Date.now()+60_000},
    on:[{source:"github",event:"workflow_run.completed"}],bot:{botId,runsIn:"chat",chat:{sessionId:chatId}}};
  const state = {item,items:[item],automation,runs:[],events:[],calls:[],writes:[]};
  state.turn = "working";
  state.workers = new Map();
  state.deliveries = [];
  state.mail=[];
  let handoff;
  const replyTo = input => ok({receipt:{orcaSessionId:chatId,requestId:input.requestId}});
  const sendItemRecovery = async input => {
    assert.equal(input.target,"orca_session_id:"+chatId);
    await state.beforeRecovery?.();
    if (input.prepare && !await input.prepare()) return null;
    if (!input.begin()) return null;
    state.deliveries.push(input);
    if (state.loseDelivery) throw Error("response lost after delivery");
    return replyTo(input);
  };
  const callOrca = async (args, bytes) => {
    const arg = flag => args[args.indexOf(flag)+1];
    state.calls.push(args);
    switch (args.slice(0, args[0] === "bot" ? 3 : 2).join(" ")) {
      case "bot item show": {
        if (state.beforeShow) await state.beforeShow();
        const after=args.includes("--after") ? Number(arg("--after").slice(1)) : 0;
        if (after && state.historyUnavailable) throw Error("Orca Item history temporarily unavailable");
        const events=after ? state.events.filter(event=>Number(event.id?.slice(1))>after) : state.events;
        return ok(structuredClone({item:state.items.find(entry=>entry.number===Number(args[3]) || entry.uid===args[3]),events}));
      }
      case "bot item list": if (state.page) return ok(state.page(args));
        return ok({botId,items:structuredClone(state.items.filter(entry=>entry.status==="in_progress" || /^Agent-One 대기 · /u.test(entry.wait?.text ?? "")))});
      case "bot chats --environment": return ok({chats:arg("--bot")===botId ? [{id:chatId,title:"Demo"}] :
        handoff ? [{id:workerChat,title:handoff.subject}] : []});
      case "orchestration run-current": return ok({run:{id:nativeRun,objective:state.nativeObjective ?? "Agent-One project"}});
      case "orchestration task-create": return ok({task:{id:"task_repair",run_id:nativeRun}});
      case "orchestration send":
        assert.equal(arg("--to"),"bot:"+workerBot);
        handoff={id:"msg_repair",subject:arg("--subject"),body:bytes.toString()};
        if (state.loseRoleReceipt) throw Error("lost handoff receipt");
        return ok({messageId:handoff.id});
      case "orchestration inbox": return ok({messages:state.mail});
      case "orchestration task-update": return ok({task:{id:arg("--id"),status:arg("--status")}});
      case "agent read": return ok({state:"done",entries:state.trace ?? []});
      case "agent show": {
        const asked=args[2].replace("orca_session_id:","");
        if (asked!==chatId) {
          // 다른 대화는 시험이 chatStates에 적은 것만 안다. 적지 않은 대화는 조회가 실패한다.
          if (!state.chatStates || !(asked in state.chatStates)) return {ok:false,error:{code:"chat_not_found"}};
          return ok({orcaSessionId:asked,places:[{kind:"chat",orcaSessionId:asked,hostId:"local",state:state.chatStates[asked],...state.chatDetails?.[asked]}]});
        }
        return ok({orcaSessionId:chatId,places:[{kind:"chat",orcaSessionId:chatId,hostId:"local",state:state.secretaryState ?? state.turn}]});
      }
      case "orchestration worker-show": {
        const dispatchId=arg("--dispatch");
        if (state.workers.get(dispatchId)===null) return {ok:false,error:{code:"dispatch_not_found"}};
        return ok({dispatchId, state:"ready", liveness:"live", terminalState:"active",...state.workers.get(dispatchId)});
      }
      case "automations show":
        if (state.readError) throw Error("automation lookup failed");
        return ok({automation:structuredClone(automation)});
      case "automations list": return ok({automations:structuredClone(state.automationList ?? [])});
      case "automations runs": return ok({runs:structuredClone(state.runs),nextCursor:state.nextCursor});
      case "agent send":
        assert.equal(arg("--retry-request"),state.deliveries[0].requestId);
        assert.equal(args[3],state.deliveries[0].text);
        return replyTo(state.deliveries[0]);
      case "agent list": return ok({agents:(state.workingChats ?? []).map(orcaSessionId=>({orcaSessionId,state:"working"}))});
      case "agent wait": {
        const original=state.deliveries.find(delivery=>delivery.requestId===args[2]);
        assert.ok(original);
        return ok({requestId:original.requestId,orcaSessionId:chatId,status:"done",turn:"own",outcome:"success",
          ...state.recoveryOutcome?.(state.deliveries.indexOf(original))});
      }
      case "bot item set": {
        const item = state.items.find(entry=>entry.uid===args[3]);
        // Orca는 봇 대화 밖에서 온 Item 변경을 거절한다. 되풀이 확인은 봇 대화가 아닌 호스트에서 돈다.
        if (state.refuseHostWrites && state.reconciling) return {ok:false,error:{code:"invalid_argument"}};
        await state.beforeWrite?.(item);
        if (Number(arg("--expected-version")) !== item.version) return {ok:false,error:{code:"item_changed"}};
        const status = arg("--status");
        const from = item.status;
        item.status = status.replace("-", "_");
        item.wait = status === "waiting" ? {text:args.includes("--note") ? arg("--note") : bytes.toString(),at:Date.now()} : null;
        item.question=null;
        if (status==="in-progress" && bytes?.length) {
          // 상태를 바꾸지 않는 메모도 Orca는 코멘트 사건으로 남긴다.
          state.events.push({id:"e"+(item.version+1),kind:"commented",actor:{kind:"bot",botId,chatId},data:{text:bytes.toString()},at:Date.now()});
        }
        if (status==="needs-you" || status==="done") {
          const at=Date.now(), actor={kind:"bot",botId,chatId};
          const eventId="e"+(++item.version), context=status==="needs-you" ? bytes.toString().trim() : bytes.toString();
          const data={text:context};
          if (status==="needs-you") {
            const prompt=arg("--ask"), options=args.flatMap((flag,index)=>
              flag==="--option" ? [{label:args[index+1]}] : []);
            data.ask={context,questions:[{prompt,options}]};
            item.question={eventId,decisions:[{question:prompt,replies:options}]};
          }
          state.events.push({id:eventId,kind:"commented",actor,data,at});
          state.events.push({id:"e"+(item.version+1),kind:"status",actor,data:{from,to:item.status},at});
        }
        item.version++;
        item.lastEventId = "e"+item.version;
        state.writes.push({status,body:bytes?.toString()});
        state.afterWrite?.();
        if (state.loseWrite) throw Error("Item changed but the response was lost");
        return ok({item:structuredClone(item),eventId:item.lastEventId});
      }
      default: throw Error("Unexpected Orca operation: "+args.join(" "));
    }
  };
  callOrca.prepare=async args=>{
    if (args[0]==="orchestration" && args[1]==="task-create") await state.beforeTaskCreate?.();
    if (args[0]==="orchestration" && args[1]==="send") await state.beforeRoleSend?.();
  };
  const skill=Buffer.from("Synthetic repair test skill"), skillPath=join(root.path,"skill.md");
  writeFileSync(skillPath,skill);
  const profile={ownerId:"owner",provider:"codex",model:"fixture",effort:"fixture",memoryRef:"fixture",
    permissionRef:"fixture",projectRevision:"fixture"};
  const config = {ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",
    origin:"https://example.invalid",report:{runId:"run_fixture",senderHandle:"term_fixture"},legacyItemCompletions,
    roleProfiles:[{...profile,roleId:"secretary",botId,displayName:"Secretary"},
      {...profile,roleId:workerRole,botId:workerBot,displayName:"Repair",skills:{[workerRole==="wiki" ? "obsidian-markdown" : "tdd"]:{path:skillPath,sha256:sha256(skill)}}}]};
  const archive = createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:root.path},"owner");
  const deps = {archive,environment:"windows-native",nativeSession:chatId,callOrca,sendItemRecovery,updatePending:()=>state.update,...extra};
  let runtime = openRuntime(config,root.path,deps);
  t.after(() => { runtime.close(); root.remove(); });
  return Object.assign(state,{
    callOrca,
    openDatabase:() => new DatabaseSync(join(root.path,"runtime.sqlite")),
    call:(action,input) => runtime.execute("producer",action,input),
    revoke:(goal,revision) => runtime.revoke(goal,revision),
    reconcile:async () => {
      state.reconciling=true;
      try { await runtime.reconcileWakes(); } finally { state.reconciling=false; }
    },
    finishTurn:options => runtime.reconcileItemTurn(options),
    recoveryDue:() => {
      using db = new DatabaseSync(join(root.path,"runtime.sqlite"));
      db.exec("UPDATE runtime_item_recovery SET checked_at=0");
    },
    updateRecoveryDetails:details=>{
      using db=new DatabaseSync(join(root.path,"runtime.sqlite"));
      db.prepare("UPDATE runtime_item_recovery SET details=?").run(details);
    },
    registerReply:async (requestId,probe=false) => {
      using db = new DatabaseSync(join(root.path,"runtime.sqlite"));
      const candidate = "a".repeat(40);
      return await receiveRegisteredItemReply({source:"travel-local-direct",project:"travel",requestId,candidate,
        item:itemNumber,itemUid:item.uid,botId,chat:chatId,readerRoot:root.path},{
        db,orca:callOrca,probe,
        read:async()=>({kind:"travel-delivery",request_id:requestId,sha:candidate,state:"deployed",nonce:"d".repeat(32)}),
        send:async input=>replyTo(input)
      });
    },
    async establishGoal(goalId,{formal=true,verifiedReport=true,reportChat=chatId,pmRole="software_pm",projectRef=goalId}={}) {
      const goal={goalId,revision:1,objective:"Deliver a synthetic result for "+goalId,requiredTestIds:["bytes"]};
      await runtime.execute("producer","register_chat_goal",{...goal,chatId});
      const {candidate}=await runtime.execute("producer","submit",{...goal,files:[{path:"proof.txt",base64:"b2s="}]});
      const db = new DatabaseSync(join(root.path,"runtime.sqlite"));
      const ledger = new GoalLedger(db);
      const producer={ownerId:"owner",projectId:"project",principalId:"secretary",permissions:["manage","produce","accept","read"]};
      const evaluator={ownerId:"owner",projectId:"project",principalId:"ot",permissions:["evaluate","read"]};
      try {
        const evidence={...candidate,environment:"windows-native",verdict:"PASS",expected:"ok",observed:"ok",sourceRef:"proof.txt"};
        ledger.recordEvidence(producer,{...evidence,id:"observed",testId:"bytes",submittedBy:"secretary"});
        ledger.recordEvidence(evaluator,{...evidence,id:"independent",testId:"ot:bytes",submittedBy:"ot"});
        ledger.recordOt(evaluator,{...candidate,evaluatorId:"ot",verdict:"PASS",evidenceIds:["independent"]});
        ledger.recordDefectReview(producer,candidate,0);
        const edition=db.prepare("SELECT request,receipt FROM runtime_editions WHERE goal=? AND revision=1").get(goalId);
        const decision=await ledger.evaluate(producer,candidate,{request:JSON.parse(edition.request),receipt:JSON.parse(edition.receipt),port:archive});
        assert.equal(decision.state,"accepted");
        if (formal) {
          db.exec(`CREATE TABLE IF NOT EXISTS runtime_formal_completion (
            scope TEXT,goal TEXT,revision INTEGER,candidate TEXT,value TEXT,
            PRIMARY KEY(scope,goal,revision,candidate)) STRICT`);
          // Formal role provenance is written atomically by the independently tested role gate.
          db.prepare("INSERT INTO runtime_formal_completion(scope,goal,revision,candidate,value) VALUES(?,?,?,?,?)")
            .run(JSON.stringify(["owner","project","library"]),goalId,1,candidate.candidateSha256,
              JSON.stringify({candidateSha256:candidate.candidateSha256,
                projectRef,pm:{assignmentId:"pm",role:pmRole},ot:{assignmentId:"ot",verdict:"PASS",evidenceIds:["independent"]}}));
        }
        if (verifiedReport) {
          const route=JSON.stringify(["orca_session_id:"+reportChat,"assistant-reply"]);
          const report=ledger.claimReport(producer,candidate,route);
          ledger.confirmReport(producer,report.operationRef,route,"chat:"+reportChat+":"+"a".repeat(64));
        }
      } finally { ledger.close(); }
      return goal;
    },
    restart:({legacyRecovery=false,legacyPayload=false,legacyRetry=false}={}) => {
      runtime.close();
      if (legacyRecovery || legacyPayload || legacyRetry) {
        using db = new DatabaseSync(join(root.path,"runtime.sqlite"));
        if (legacyRetry) db.prepare(`UPDATE runtime_item_recovery SET checkpoint=checkpoint||':retry',
          turn_status='followup_failed' WHERE transport=?`).run(legacyRetry);
        for (const column of [legacyRecovery && "rearm_after",legacyPayload && "payload",legacyRetry && "not_before"].filter(Boolean)) {
          if (db.prepare("SELECT 1 FROM pragma_table_info('runtime_item_recovery') WHERE name=?").get(column))
            db.exec("ALTER TABLE runtime_item_recovery DROP COLUMN "+column);
        }
      }
      runtime=openRuntime(config,root.path,deps);
    },
    handoff:() => handoff,
    link:() => item.links.push({kind:"automation",ref:wakeId,active:true})
  });
}

// 확인된 막힘이 아니면 진행 중으로 두고 다시 볼 시각을 적어 둔다.
function assertQuiet(f) {
  assert.equal(f.item.status,"in_progress");
  assert.equal(f.item.wait ?? null,null);
  assert.ok(!f.writes.some(write=>/차단됨|막힘 ·/u.test(write.body ?? "")));
  using db=f.openDatabase();
  assert.ok(db.prepare("SELECT until FROM runtime_item_quiet WHERE item=?").get(f.item.uid)?.until>Date.now());
}
// 차례가 끝났는데 일하는 담당이 없으면 Orca에서는 막힘이 아닌 대기로 보인다.
function assertPaused(f,why=/지금 일하는 담당이 없음/u) {
  assert.equal(f.item.status,"waiting");
  assert.match(f.item.wait.text,/^Agent-One 대기 · /u);
  assert.match(f.item.wait.text,why);
  assert.ok(!f.writes.some(write=>/차단됨|막힘 ·/u.test(write.body ?? "")));
}
// 확인된 막힘만 Orca에서 Agent-One 막힘 메모가 달린 대기로 보인다.
function assertParked(item) {
  assert.equal(item.status,"waiting");
  assert.match(item.wait.text,/^Agent-One 막힘 · .+ · 소유자가 확인한 외부 문제$/u);
}

test("A finished idle Item stays in progress with a next check after restart even when its working link is stale",async t => {
  const f=fixture(t);
  f.turn="done";
  f.item.links=[{kind:"dispatch",ref:"old",latest:"last-dispatch",state:"working"}];
  f.workers.set("last-dispatch",{state:"succeeded",liveness:"exited",terminalState:"released"});
  f.item.links.push({kind:"dispatch",ref:"forgotten-dispatch",state:"working"});
  f.workers.set("forgotten-dispatch",null);
  f.restart();
  const status=await f.call("item_progress",{itemNumber});
  assert.equal(status.state,"in_progress");
  assertQuiet(f);
  assert.equal(f.item.links[0].latest,"last-dispatch");
  assert.deepEqual(f.writes,[]);
  assert.equal(f.deliveries.length,0);
});

test("An ending turn preserves a current worker and an open question",async t => {
  const f=fixture(t);
  f.item.links=[{kind:"dispatch",ref:"live",state:"working"}];
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  f.item.links=[];
  f.item.status="needs_you";
  f.item.question={eventId:"e8",decisions:[{question:"Continue?",replies:[{label:"Yes"}]}]};
  assert.equal((await f.finishTurn()).length,0);
  assert.equal(f.item.question.eventId,"e8");
  assert.deepEqual(f.writes,[]);
});

test("An ending turn shows as waiting an Item that a timed or event wake will resume",async t => {
  for (const on of [undefined,[{source:"github",event:"workflow_run.completed"}]]) {
    const f=fixture(t);
    f.link();
    f.automation.on=on;
    assert.equal((await f.finishTurn())[0].wakeId,wakeId);
    assertPaused(f,/예약해 둔 확인을 기다림/u);
    f.turn="done";
    assert.equal((await f.call("item_progress",{itemNumber})).wakeId,wakeId);
    await f.finishTurn();
    assert.equal(f.writes.length,1);
  }
});

for (const [name,change] of Object.entries({
  inactive:f=>{ f.item.links[0].active=false; },
  disabled:f=>{ f.automation.enabled=false; },
  recurring:f=>{ f.automation.once=undefined; },
  expired:f=>{ f.automation.once.by=Date.now()-1; },
  "for another chat":f=>{ f.automation.bot.chat.sessionId="another-chat"; },
  "for another bot":f=>{ f.automation.bot.botId="another-bot"; },
  "already used":f=>{ f.runs=[{automationId:wakeId,trigger:"schedule",status:"completed"}]; }
})) test("An ending turn keeps an Item in progress with a next check when its linked wake is "+name,async t => {
  const f=fixture(t);
  f.link();
  delete f.automation.on;
  change(f);
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  assertPaused(f);
});

// 비서가 배경 명령으로 NAS 회복을 기다리는데 "막힘"으로 표시됐다(2026-12-23 Item 225).
test("배경 작업을 돌려 두고 끝난 차례는 배경 작업으로, 없이 끝난 차례는 다시 볼 시각을 적어 둔다",async t => {
  const f=fixture(t);
  const [kept]=await f.finishTurn({background:true});
  assert.equal(kept.state,"in_progress");
  assert.equal(kept.backgroundWork,true);
  assert.deepEqual(f.writes,[]);
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  assertPaused(f);
});

test("An ending turn leaves the Item unchanged when its wake cannot be read",async t => {
  const f=fixture(t);
  f.link();
  f.readError=true;
  assert.equal((await f.finishTurn())[0].state,"activity_unverified");
  assert.deepEqual(f.writes,[]);
});

test("A pending protected deployment still moves an Item with a linked wake to waiting",async t => {
  const f=fixture(t);
  using db=f.openDatabase();
  f.link();
  const note="Agent-One [v2-local-direct:request] pending";
  const items=openItemProgress({db,scope:"synthetic",call:f.callOrca,nativeSession:chatId,secretary:()=>({botId}),
    transaction:change=>change(),observeProtectedWait:async()=>({note})});
  assert.equal((await items.reconcileTurn())[0].state,"waiting");
  assert.deepEqual(f.writes,[{status:"waiting",body:note}]);
});

test("A Stop process that runs out of time resumes at the next Item page and wraps after the last",async t=>{
  const f=fixture(t);
  const visited=[];
  f.page=args=>{
    assert.equal(args[args.indexOf("--limit")+1],"2");
    const cursor=args.includes("--cursor") ? args[args.indexOf("--cursor")+1] : null;
    visited.push(cursor);
    return cursor ? {items:[{number:itemNumber}]} : {items:[],nextCursor:"older"};
  };
  await f.finishTurn({budget:0});
  assert.deepEqual(visited,[null]);
  f.restart();
  assert.equal((await f.finishTurn({budget:0}))[0].state,"in_progress");
  await f.finishTurn({budget:0});
  assert.deepEqual(visited,[null,"older",null]);
});

test("A Stop process with time left checks at most four Item pages and saves the next one",async t=>{
  const f=fixture(t);
  const visited=[];
  f.page=args=>{
    const cursor=args.includes("--cursor") ? Number(args[args.indexOf("--cursor")+1]) : 0;
    visited.push(cursor);
    return {items:[],nextCursor:String(cursor+1)};
  };
  await f.finishTurn();
  assert.deepEqual(visited,[0,1,2,3]);
  f.restart();
  await f.finishTurn({budget:0});
  assert.deepEqual(visited,[0,1,2,3,4]);
});

test("An unconfirmed repair observation preserves its in-progress Item at turn end",async t=>{
  const f=fixture(t),goalId="repair-unobserved";
  await f.call("register_chat_goal",{goalId,revision:1,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision:1,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Recover evidence"};
  assert.equal((await f.call("advance_item",{...noWake,remediation})).state,"repair_assigned");
  assert.equal((await f.finishTurn())[0].state,"activity_unverified");
  assert.equal(f.item.status,"in_progress");
});

// PM에게 맡긴 일이 진행 중인데 비서 차례가 끝났다고 막힘으로 표시하면 안 된다.
for (const pm of ["working","waiting-on-own-wake","idle"]) test("An ending turn keeps a formal Item whose PM assignment is "+pm,async t => {
  const f=fixture(t), goalId="formal-pm-work", revision=1;
  assert.equal((await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]})).state,"bound");
  await f.call("register_chat_goal",{goalId,revision,objective:"Build and publish",requiredTestIds:["proof"],chatId});
  const sent=await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",
    criteria:["proof"],instructions:"Build the signed bundle"});
  assert.ok(["sent","waiting"].includes(sent.state),JSON.stringify(sent));
  // Orca 대화 기록에 배정문이 들어가 있어 담당 대화를 찾을 수 있다.
  const handoff=f.handoff();
  f.trace=[{role:"user",text:handoff.subject+"\n"+handoff.body}];
  f.turn="done";
  f.chatStates={[workerChat]:pm==="working" ? "working" : "done"};
  if (pm==="waiting-on-own-wake") f.automationList=[{id:"pm-build-wait",enabled:true,once:{by:Date.now()+600_000},
    bot:{botId:workerBot,runsIn:"chat",chat:{sessionId:workerChat}}}];
  const [result]=await f.finishTurn();
  if (pm==="idle") {
    assert.equal(result.state,"in_progress");
    assertPaused(f);
    return;
  }
  assert.equal(result.state,"in_progress");
  assert.deepEqual(result.activeWorkers,["build-1"]);
  assert.equal(f.item.status,"in_progress");
  assert.equal(f.writes.length,0);
});

test("Sending an assignment shows its planned Item as in progress, and a write Orca missed is retried when the turn ends",async t => {
  for (const slow of [false,true]) {
    const f=fixture(t), goalId="planned-start", revision=1;
    f.item.status="planned";
    await f.call("register_chat_goal",{goalId,revision,objective:"Fix small defects",requiredTestIds:["proof"],chatId,itemNumber});
    assert.equal(f.item.status,"planned");
    if (slow) f.beforeWrite=()=>{ throw Error("Orca request timed out"); };
    const sent=await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Fix"});
    assert.ok(["sent","waiting"].includes(sent.state),JSON.stringify(sent));
    assert.equal(f.item.status,slow ? "planned" : "in_progress");
    f.beforeWrite=undefined;
    const handoff=f.handoff();
    f.trace=[{role:"user",text:handoff.subject+"\n"+handoff.body}];
    f.chatStates={[workerChat]:"working"};
    f.turn="done";
    await f.finishTurn();
    assert.equal(f.item.status,"in_progress");
  }
});

// PM이 "팀원에게 맡겼다"는 중간 안내로 차례를 끝내도 회신이나 작업 종료로 처리하면 안 된다(이슈 246).
for (const [kind,text,expected] of [["interim note","팀원에게 맡겼고 진행 중입니다.","blocked_no_wake"],
  ["ready role result",JSON.stringify({disposition:"ready"}),"replied"]]) test("A trace answer that is an "+kind+" is collected as "+expected,async t=>{
  const f=fixture(t), goalId="trace-interim", revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Build",requiredTestIds:["proof"],chatId});
  const sent=await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"trace-1",skill:"tdd",
    criteria:["proof"],instructions:"Build the bundle"});
  assert.ok(["sent","waiting"].includes(sent.state),JSON.stringify(sent));
  const handoff=f.handoff();
  f.trace=[{role:"user",text:handoff.subject+"\n"+handoff.body},{role:"assistant",kind:"message",text}];
  f.chatStates={[workerChat]:"done"};
  const before=f.calls.length;
  const result=await f.call("collect_role",{goalId,revision,assignmentId:"trace-1"});
  assert.equal(result.state,expected,JSON.stringify(result));
  const updates=f.calls.slice(before).filter(args=>args[0]==="orchestration" && args[1]==="task-update");
  if (expected==="blocked_no_wake") {
    assert.equal(result.lastMessage,text);
    assert.equal(updates.length,0);
    assert.equal(result.reply,undefined);
    assert.equal((await f.call("collect_role",{goalId,revision,assignmentId:"trace-1"})).state,"blocked_no_wake");
  } else assert.equal(result.reply,text);
});

// 자리를 기다리는 배정은 자리가 나면 Agent-One이 이 대화를 깨운다. 그 사이를 막힘으로 표시하면 안 된다(Item 153).
// 정식 Item이 아니어도 목표를 Item에 묶으면, PM이 일하는 동안 막힘으로 표시하지 않는다(Item 184).
for (const link of ["at-registration","later","none"]) test("An ending turn keeps a plain Item whose linked goal has a working PM: "+link,async t => {
  const f=fixture(t), goalId="plain-pm-work", revision=1;
  const goal={goalId,revision,objective:"Review the model",requiredTestIds:["proof"],chatId};
  const registered=await f.call("register_chat_goal",link==="at-registration" ? {...goal,itemNumber} : goal);
  assert.equal(registered.state,"registered");
  if (link==="later") assert.equal((await f.call("register_chat_goal",{...goal,itemNumber})).state,"linked");
  const sent=await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"review-1",skill:"tdd",
    criteria:["proof"],instructions:"Review the model"});
  assert.ok(["sent","waiting"].includes(sent.state),JSON.stringify(sent));
  const handoff=f.handoff();
  f.trace=[{role:"user",text:handoff.subject+"\n"+handoff.body}];
  f.turn="done";
  f.chatStates={[workerChat]:"working"};
  const [result]=await f.finishTurn();
  if (link==="none") {
    assert.equal(result.state,"in_progress");
    return;
  }
  assert.equal(result.state,"in_progress");
  assert.deepEqual(result.activeWorkers,["review-1"]);
  assert.equal(f.writes.length,0);
});

// PM 본인의 말은 끝났어도 팀원이 일하는 동안 Orca는 그 대화를 working으로 보여 준다(Item 279). 팀원까지 끝났으면 맡긴 기록이 있어도 종료다.
for (const [name,state,expected] of [["its helper still works","working","waiting"],["everything ended","done","blocked_no_wake"]])
test("Collecting a finished PM turn without a reply: "+name,async t => {
  const f=fixture(t), goalId="helper-reply", revision=1, a={goalId,revision,assignmentId:"build-1"};
  await f.call("register_chat_goal",{goalId,revision,objective:"Build",requiredTestIds:["proof"],chatId,itemNumber});
  await f.call("assign_role",{...a,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Build"});
  const handoff=f.handoff(), text="수정 담당의 결과를 기다립니다.";
  f.trace=[{role:"user",text:handoff.subject+"\n"+handoff.body},{kind:"tool",name:"Agent",state:"completed"},
    {kind:"message",role:"assistant",text}];
  f.turn="done";
  f.chatStates={[workerChat]:state};
  f.chatDetails={[workerChat]:{updatedAt:Date.now()-60_000}};
  const result=await f.call("collect_role",a);
  assert.equal(result.state,expected);
  assert.equal(result.lastMessage,expected==="waiting" ? undefined : text);
});

// 하위 팀원에게 맡기고 차례를 끝낸 PM은 Orca에 done으로 보이지만 일하는 중이다(Item 228).
for (const [name,updatedAt,tool,working] of [["recently delegated",()=>Date.now()-60_000,"SendMessage",true],
  ["delegated long ago",()=>Date.now()-2*60*60_000,"SendMessage",false],["did not delegate",()=>Date.now()-60_000,"Bash",false]])
test("An ending turn checks whether a finished PM turn awaits its helper: "+name,async t => {
  const f=fixture(t), goalId="helper-work", revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Build",requiredTestIds:["proof"],chatId,itemNumber});
  const sent=await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build"});
  assert.ok(["sent","waiting"].includes(sent.state),JSON.stringify(sent));
  const handoff=f.handoff();
  f.trace=[{role:"user",text:handoff.subject+"\n"+handoff.body},{kind:"tool",name:tool,state:"completed"},
    {kind:"message",role:"assistant",text:"팀원의 결과를 기다립니다."}];
  f.turn="done";
  f.chatStates={[workerChat]:"done"};
  f.chatDetails={[workerChat]:{updatedAt:updatedAt()}};
  const [result]=await f.finishTurn();
  assert.equal(result.state,"in_progress");
  if (!working) { assertPaused(f); return; }
  assert.deepEqual(result.activeWorkers,["build-1"]);
  assert.equal(f.writes.length,0);
  // 쉬는 Item을 찾는 확인도 비서를 깨우지 않는다.
  f.page=()=>({botId,items:structuredClone(f.items)});
  for (const item of f.items) item.updatedAt=Date.now()-10*60_000;
  await f.reconcile();
  f.recoveryDue();
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
});

test("A goal links only to one open Item of this chat",async t => {
  const f=fixture(t), goal={goalId:"plain-link",revision:1,objective:"Review",requiredTestIds:["proof"],chatId};
  const other={...f.item,uid:"other-item",number:itemNumber+1,chat:{id:"ffffffff-0000-4000-8000-000000000000"}};
  f.items.push(other);
  await assert.rejects(f.call("register_chat_goal",{...goal,itemNumber:other.number}),/secretary chat/);
  assert.equal((await f.call("register_chat_goal",{...goal,itemNumber})).state,"registered");
  other.chat={id:chatId};
  await assert.rejects(f.call("register_chat_goal",{...goal,itemNumber:other.number}),/linked to another Item/);
});

// 실패한 등록은 아무 효과가 없어야 한다. 링크가 남으면 다른 대화의 PM 작업을 이 Item의 진행으로 세어 막힘을 숨긴다(PR 201 검수).
const goalLinks=f=>{ using db=f.openDatabase(); return db.prepare("SELECT goal,item FROM runtime_item_goal_link").all().map(row=>({...row})); };

test("A goal that began in another chat is not linked, and the failed call leaves no link",async t => {
  const f=fixture(t), goal={goalId:"foreign-goal",revision:1,objective:"Review",requiredTestIds:["proof"],chatId};
  assert.equal((await f.call("register_chat_goal",goal)).state,"registered");
  {
    using db=f.openDatabase();
    db.prepare("UPDATE runtime_origin SET chat=? WHERE goal=?").run("ffffffff-0000-4000-8000-000000000000","foreign-goal");
  }
  await assert.rejects(f.call("register_chat_goal",{...goal,itemNumber}),/Origin changed/);
  assert.deepEqual(goalLinks(f),[]);
});

// 2026-12-20 Item 224: 승인한 앱 서버 교체가 NAS 차례를 기다리는 동안 "차단됨"이 붙어 소유자 답이 막힌 것처럼 보였다.
test("An ending turn keeps an Item that waits in the NAS line in progress and does not wake it early",async t => {
  const f=fixture(t);
  f.turn="done";
  const db=f.openDatabase();
  db.prepare("INSERT INTO runtime_nas_queue(scope,project,item,item_uid,chat,candidate,nas,queued_at) VALUES(?,?,?,?,?,?,?,?)")
    .run("synthetic","travel",itemNumber,f.item.uid,chatId,"script:"+"9".repeat(64),"nas",Date.now());
  db.close();
  const [result]=await f.finishTurn();
  assert.equal(result.state,"in_progress");
  assert.equal(result.nasQueued,"travel");
  assertPaused(f,/NAS 차례가 오면/u);
  f.item.updatedAt=Date.now()-10*60_000;
  await f.reconcile();
  f.recoveryDue();
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
  // 줄에서 빠지면 전처럼 막힘으로 내린다.
  const again=f.openDatabase();
  again.exec("DELETE FROM runtime_nas_queue");
  again.close();
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  assertPaused(f);
});

test("A registration that fails on bad input leaves no link behind",async t => {
  const f=fixture(t), goal={goalId:"bad-input-goal",revision:1,objective:"Review",requiredTestIds:[],chatId};
  await assert.rejects(f.call("register_chat_goal",{...goal,itemNumber}),/Invalid goal baseline/);
  assert.deepEqual(goalLinks(f),[]);
  // 같은 ID를 바른 입력으로 등록하면 그때 묶인다.
  const good={...goal,requiredTestIds:["proof"]};
  assert.equal((await f.call("register_chat_goal",{...good,itemNumber})).state,"registered");
  assert.equal(goalLinks(f).length,1);
});

test("An ending turn keeps a formal Item whose next assignment waits for a slot",async t => {
  const f=fixture(t), goalId="formal-slot-wait", revision=1;
  assert.equal((await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]})).state,"bound");
  await f.call("register_chat_goal",{goalId,revision,objective:"Build and publish",requiredTestIds:["proof"],chatId});
  const request={goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build the signed bundle"};
  f.update={tag:"v9.9.9"};
  assert.equal((await f.call("assign_role",request)).state,"update_pending");
  f.update=undefined;
  f.turn="done";
  const [result]=await f.finishTurn();
  assert.equal(result.state,"in_progress");
  assert.deepEqual(result.waitingAssignments,["build-1"]);
  assertPaused(f,/동시 실행 자리가 나면/u);
  // 할 일이 없는 Item으로 보고 먼저 깨우지도 않는다.
  f.item.updatedAt=Date.now()-10*60_000;
  await f.reconcile();
  f.recoveryDue();
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
  // 기다리는 배정이 사라지면 전처럼 막힘으로 알린다.
  const db=f.openDatabase();
  db.exec("DELETE FROM runtime_capacity_wait");
  db.close();
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  assertPaused(f);
});

// 비서가 한 차례를 오래 이어가면 자리 알림이 전달되지 않는다. 그동안 부른 도구의 결과로 알린다(2026-12-27 Item 286).
test("A secretary still in its turn learns from any tool result that a held assignment can be sent",async t => {
  const f=fixture(t), goalId="formal-slot-opened", revision=1;
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]});
  await f.call("register_chat_goal",{goalId,revision,objective:"Build and publish",requiredTestIds:["proof"],chatId});
  f.update={tag:"v9.9.9"};
  await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build the signed bundle"});
  f.update=undefined;
  assert.equal((await f.call("item_progress",{itemNumber})).slotOpened,undefined);
  const db=f.openDatabase();
  db.prepare("UPDATE runtime_capacity_wait SET woken_at=?,wakes=1").run(Date.now());
  db.close();
  const seen=await f.call("item_progress",{itemNumber});
  assert.deepEqual(seen.slotOpened.assignments,[{goalId,revision,assignmentId:"build-1"}]);
  assert.match(seen.slotOpened.next,/같은 배정 ID/u);
  // 새 판본 설치를 기다리는 동안에는 보낼 수 없으므로 알리지 않는다.
  f.update={tag:"v9.9.9"};
  assert.equal((await f.call("item_progress",{itemNumber})).slotOpened,undefined);
});

// 자리 대기는 24시간만 인정한다. 그보다 오래된 행은 reconcile이 지우기 전에도 Item을 붙잡지 않는다(PR 185 검수 권고).
test("A slot wait older than twenty-four hours no longer keeps the Item in progress",async t => {
  const f=fixture(t), goalId="formal-slot-wait-aged", revision=1;
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]});
  await f.call("register_chat_goal",{goalId,revision,objective:"Build and publish",requiredTestIds:["proof"],chatId});
  f.update={tag:"v9.9.9"};
  assert.equal((await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build the signed bundle"})).state,"update_pending");
  f.update=undefined;
  f.turn="done";
  const age=milliseconds=>{
    const db=f.openDatabase();
    db.prepare("UPDATE runtime_capacity_wait SET requested_at=?").run(Date.now()-milliseconds);
    db.close();
  };
  age(24*60*60_000-60_000);
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  age(24*60*60_000+60_000);
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  assertPaused(f);
});

// Item이 다른 대화로 옮겨지면 이 대화는 그 Item을 판정하지 않는다. 옛 대화 앞으로 쌓인 자리 대기가 새 대화의 Item 판정에 끼어들지 않는다(PR 185 검수 권고).
// 정식 결속 Item은 대화 이전이 거절되고 이전된 Item은 정식 결속이 거절되므로, 자리 대기가 있는 Item이 이전되는 길은 Orca 쪽 대화 변경뿐이다.
test("A slot wait recorded for this chat does not touch an Item that now belongs to another chat",async t => {
  const f=fixture(t), goalId="formal-slot-wait-moved", revision=1;
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]});
  await f.call("register_chat_goal",{goalId,revision,objective:"Build and publish",requiredTestIds:["proof"],chatId});
  f.update={tag:"v9.9.9"};
  assert.equal((await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build the signed bundle"})).state,"update_pending");
  f.update=undefined;
  f.turn="done";
  assert.equal((await f.finishTurn())[0].waitingAssignments[0],"build-1");
  const before=f.writes.length;
  f.item.chat={id:"moved-chat"};
  assert.deepEqual(await f.finishTurn(),[]);
  assert.equal(f.writes.length,before);
  await assert.rejects(f.call("item_progress",{itemNumber}),/outside the authenticated secretary chat/);
  const db=f.openDatabase();
  assert.equal(db.prepare("SELECT count(*) AS n FROM runtime_capacity_wait WHERE chat=?").get(chatId).n,1);
  db.close();
});

// 목표가 새 판본으로 바뀌면 예전 판본이 기다리던 자리는 이 Item을 붙잡지 않는다(PR 185 검수 권고).
test("A slot wait left on an earlier goal revision does not keep the Item in progress",async t => {
  const f=fixture(t), goalId="formal-slot-wait-revised", revision=1;
  const goal={goalId,revision,objective:"Build and publish",requiredTestIds:["proof"]};
  const next={...goal,revision:2,objective:"Build, publish and verify",requiredTestIds:["proof","verify"]};
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]});
  await f.call("register_chat_goal",{...goal,chatId});
  f.update={tag:"v9.9.9"};
  assert.equal((await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build the signed bundle"})).state,"update_pending");
  f.update=undefined;
  f.turn="done";
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  const review=(await f.call("goal_status",{goalId,proposedRevision:next})).revisionProposal;
  f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:review.confirmation}});
  f.item.lastEventId="e8";
  await f.call("register_chat_goal",{...next,chatId,approvalEventId:"e8"});
  const db=f.openDatabase();
  assert.equal(db.prepare("SELECT count(*) AS n FROM runtime_capacity_wait WHERE revision=1").get().n,1);
  db.close();
  const [result]=await f.finishTurn();
  assert.equal(result.state,"in_progress");
  assert.equal(result.waitingAssignments,undefined);
  assertPaused(f);
});

test("An ending turn parks work mentioned only in a plan",async t => {
  const f=fixture(t);
  f.item.status="planned";
  assert.equal((await f.call("advance_item",{...noWake,nextActions:["Perform the authorized read"]})).state,"continue");
  assert.equal(f.item.status,"in_progress");
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  assertPaused(f);
});

for (const outcome of ["verified-reply","native-collection","ended-without-reply"]) test("The runtime reconciles a recovery assignment after "+outcome,async t => {
  const f=fixture(t);
  const goalId="repair-goal",revision=1,role="software_pm",skill="tdd";
  const remediation={goalId,revision,role,skill,criteria:["proof"],instructions:"Recover approved evidence."};
  const request={...noWake,remediation};
  f.item.status="planned";
  assert.equal((await f.call("advance_item",request)).reason,"repair_route_unverified");
  await f.call("register_chat_goal",{goalId,revision,objective:"Deliver approved evidence",requiredTestIds:["proof"],chatId});
  const result=await f.call("advance_item",request);
  assert.equal(result.state,"repair_assigned");
  assert.equal(f.item.status,"in_progress");
  const handoff=f.handoff();
  assert.equal(JSON.parse(handoff.body).assignment,result.assignmentId);
  assert.equal(JSON.parse(handoff.body).replyTo,"orca_session_id:"+chatId);
  assert.match(f.writes[0].body,/Settled cash/);
  assert.equal((await f.call("advance_item",{...request,expectedVersion:f.item.version})).assignmentId,result.assignmentId);
  assert.equal(f.calls.filter(args=>args[1]==="send" && args[0]==="orchestration").length,1);
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version})).state,"continue");
  const reply={id:"msg_answer",type:"status",run_id:nativeRun,from_handle:"orca_session_id:"+workerChat,
    to_handle:"orca_session_id:"+chatId,thread_id:handoff.id,payload:{requestId:handoff.id,botAnswer:true},
    body:JSON.stringify({disposition:"ready",requiredOutputs:Object.fromEntries(
      JSON.parse(handoff.body).profile.lock.requiredOutputs.map(name=>[name,"Verified original result"]))})};
  f.mail.push({...reply,thread_id:"msg_unrelated"});
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
  const assignment={goalId,revision,assignmentId:result.assignmentId};
  if (outcome==="ended-without-reply") {
    f.trace=[{role:"user",text:handoff.subject+"\n"+handoff.body},{role:"assistant",kind:"message",text:"NO_REPLY"}];
  } else {
    f.mail.push(reply);
    if (outcome==="native-collection") assert.equal((await f.call("collect_role",assignment)).state,"replied");
  }
  f.restart();
  await f.reconcile();
  await f.reconcile();
  assert.equal(f.deliveries.length,outcome==="native-collection" ? 0 : 1);
  if (outcome==="ended-without-reply") {
    assert.match(f.deliveries[0].text,/"outcome":"ended"/);
    assert.equal((await f.call("collect_role",assignment)).state,"blocked_no_wake");
    f.link();
    f.turn="done";
    const held=await f.call("item_progress",{itemNumber});
    assert.equal(held.state,"in_progress");
    assert.equal(held.wakeId,wakeId);
    assert.equal(held.activeWorkers,undefined);
    f.item.links.pop();
    f.turn="working";
    f.restart();
    await f.reconcile();
    assert.equal(f.deliveries.length,1);
    f.mail.push(reply);
    f.restart();
    await f.reconcile();
    assert.equal(f.deliveries.length,2);
    assert.match(f.deliveries[1].text,/"outcome":"replied"/);
  } else if (outcome==="verified-reply") {
    assert.match(f.deliveries[0].text,/"outcome":"replied"/);
    assert.match(f.deliveries[0].text,new RegExp(result.assignmentId));
    assert.equal((await f.call("collect_role",assignment)).outputReview.state,"present");
    const next=await f.call("advance_item",{...noWake,expectedVersion:f.item.version,nextActions:["Verify the recovered evidence"]});
    assert.equal(next.state,"continue");
    assert.deepEqual(next.activeWorkers,[]);
  }
});

test("An owner decision puts the original planned Item in Needs you exactly once",async t => {
  const f=fixture(t);
  f.item.status="planned";
  const approvalQuestion="별도 등록 경로의 판독 전용 슬롯 1회 사용을 승인하시겠습니까?";
  const request={...noWake,approvalKind:"cost",approvalQuestion};
  const {next,...asked}=await f.call("advance_item",request);
  assert.deepEqual(asked,{state:"needs_you",itemNumber,version:10,approvalQuestion});
  // 질문이 열려 있어도 답이 필요 없는 일을 이어가게 한다.
  assert.match(next,/답 없이 할 수 있는 일/u);
  assert.equal(f.item.chat.id,chatId);
  assert.equal(f.item.owner.botId,botId);
  assert.deepEqual(f.item.question.decisions[0].replies.map(reply=>reply.label),["승인","보류"]);
  assert.match(f.writes[0].body,/HTTP 200/);
  assert.ok(f.writes[0].body.includes(noWake.prerequisite));
  assert.equal((await f.call("item_progress",{itemNumber})).state,"needs_you");
  assert.equal((await f.call("advance_item",{...request,expectedVersion:10})).reason,"item_state_changed");
  await f.reconcile();
  assert.equal(f.writes.length,1);
  assert.equal(f.deliveries.length,0);
});

test("A second owner question on one Item needs a reason why the earlier answers do not cover it",async t => {
  const f=fixture(t);
  f.item.status="planned";
  const ask=(approvalQuestion,approvalReview)=>f.call("advance_item",{...noWake,expectedVersion:f.item.version,approvalKind:"cost",approvalQuestion,approvalReview});
  const answered=()=>{ f.item.question=undefined; f.item.status="in_progress"; f.item.lastEventId="e"+ ++f.item.version; };
  assert.equal((await ask("Deploy the release?")).state,"needs_you");
  answered();
  const refused=await ask("Deploy the corrected release?");
  assert.equal(refused.reason,"approval_review_required");
  assert.deepEqual(refused.previousQuestions,["Deploy the release?"]);
  // 빈 이유는 없는 것으로 보고 같은 거부를 돌려준다.
  assert.equal((await ask("Deploy the corrected release?"," ")).reason,"approval_review_required");
  assert.equal(f.writes.length,1);
  const review="The first answer covered the application only. This step changes the database schema.";
  assert.equal((await ask("Change the schema and deploy?",review)).state,"needs_you");
  assert.ok(f.writes[1].body.includes(review));
  answered();
  assert.equal((await ask("Restart the service?",review)).reason,"approval_review_required");
  assert.equal(f.writes.length,2);
});

// 2026-12-27 Item 270·279: 설치 승인을 받은 뒤 로그인과 값 입력을 카드로 또 물었다.
test("The first owner question lists everything the Item will need from the owner",async t => {
  const f=fixture(t);
  f.item.status="planned";
  const ask=ownerSteps=>f.call("advance_item",{...noWake,approvalKind:"permission",approvalQuestion:"새 NAS에 설치할까요?",ownerSteps});
  assert.equal((await ask(undefined)).reason,"owner_steps_required");
  assert.equal((await ask([])).reason,"owner_steps_required");
  assert.deepEqual(f.writes,[]);
  assert.equal((await ask(["설치 승인","GitHub 휴대폰 확인","비밀값 입력 창"])).state,"needs_you");
  assert.match(f.writes[0].body,/끝날 때까지 소유자께 필요한 것 전부\n- 설치 승인\n- GitHub 휴대폰 확인\n- 비밀값 입력 창/u);
});

test("A lost owner decision write is confirmed by its two native events without replay",async t => {
  const f=fixture(t);
  f.item.status="planned";
  f.loseWrite=true;
  const approvalQuestion="Approve the isolated run?";
  const {next,...asked}=await f.call("advance_item",{...noWake,approvalKind:"cost",approvalQuestion});
  assert.deepEqual(asked,{state:"needs_you",itemNumber,version:10,approvalQuestion});
  assert.equal(f.item.question.eventId,"e9");
  assert.equal(f.item.lastEventId,"e10");
  assert.equal(f.writes.length,1);
});

// 대부분의 결정은 추천안대로 갔다. 묻는 종류가 없는 질문은 올리지 않고 비서에게 직접 정하라고 돌려보낸다.
test("An owner question without an owner-only kind is sent back for the secretary to decide",async t => {
  const f=fixture(t);
  for (const approvalKind of [undefined,"deploy","close","ui"]) {
    const result=await f.call("advance_item",{...noWake,...(approvalKind && {approvalKind}),approvalQuestion:"운영에 배포할까요?"});
    assert.equal(result.reason,"decide_yourself");
    assert.ok(!result.askKinds.includes("ui"));
    assert.match(result.next,approvalKind==="ui" ? /추천안으로 먼저 만드세요/u : /비서가 추천안대로 정하세요/u);
  }
  assert.equal((await f.call("advance_item",{...noWake,approvalKind:"scope"})).reason,"invalid_approval_question");
  assert.deepEqual(f.writes,[]);
  assert.equal(f.item.question,undefined);
});

test("A decision the secretary made alone is noted on an in-progress Item and kept for the daily digest",async t => {
  const f=fixture(t);
  const input={itemNumber,expectedVersion:8,decision:"검수를 통과한 후보를 운영에 배포함",reason:"이전 판으로 복귀할 수 있음"};
  await assert.rejects(f.call("record_decision",{...input,reason:" "}),/one to 300 characters/u);
  const noted=await f.call("record_decision",input);
  assert.equal(noted.state,"recorded");
  assert.equal(noted.commented,true);
  assert.equal(f.writes.length,1);
  assert.equal(f.writes[0].body,"비서 결정 — 검수를 통과한 후보를 운영에 배포함 · 이유 — 이전 판으로 복귀할 수 있음");
  assert.equal((await f.call("record_decision",input)).reason,"item_changed");
  f.item.status="planned";
  const planned=await f.call("record_decision",{...input,expectedVersion:f.item.version});
  assert.equal(planned.commented,false);
  assert.equal(f.writes.length,1,"a planned Item keeps its status untouched");
  await f.call("record_decision",{...input,expectedVersion:f.item.version,whereToSee:"미리보기 첫 화면"});
  using db=f.openDatabase();
  assert.deepEqual(db.prepare("SELECT item,kind FROM runtime_self_decision ORDER BY rowid").all().map(row=>({...row})),
    [{item:itemNumber,kind:"decision"},{item:itemNumber,kind:"decision"},{item:itemNumber,kind:"screen"}]);
});

test("An owner choice can offer its own options, and only for scope or owner_action",async t => {
  const f=fixture(t);
  f.item.status="planned";
  const approvalQuestion="예약 기능을 어디까지 넓힐까요?";
  // 맞지 않는 선택지는 거부하지 않고 기본 선택지(승인·보류)로 올린다.
  for (const [approvalKind,approvalOptions] of [["cost",["A","B"]],["scope",["A"]],["scope",["A","A"]],["scope",["A","B","C","D","E"]],["scope",["A",""]]]) {
    const g=fixture(t);
    g.item.status="planned";
    const posted=await g.call("advance_item",{...noWake,approvalKind,approvalQuestion,approvalOptions});
    assert.equal(posted.state,"needs_you");
    assert.deepEqual(posted.normalized,["approvalOptions"]);
    assert.deepEqual(g.item.question.decisions[0].replies.map(reply=>reply.label),["승인","보류"]);
  }
  const result=await f.call("advance_item",{...noWake,nextActions:["조회 화면부터 만든다"],approvalKind:"scope",approvalQuestion,approvalOptions:["시안 A","시안 B","시안 C"]});
  assert.equal(result.state,"needs_you");
  assert.deepEqual(f.item.question.decisions[0].replies.map(reply=>reply.label),["시안 A","시안 B","시안 C"]);
  assert.match(f.writes[0].body,/질문 종류 — 목표·범위 변경/u);
  assert.match(f.writes[0].body,/답을 기다리는 동안 할 일 — 조회 화면부터 만든다/u);
  assert.match(result.next,/nextActions에 적은 일을 이번 차례에 배정하세요/u);
  const check=fixture(t);
  check.item.status="planned";
  const posted=await check.call("advance_item",{...noWake,approvalKind:"owner_action",approvalQuestion:"휴대폰에서 알림이 왔나요?",approvalOptions:["됨","안 됨"]});
  assert.equal(posted.normalized,undefined);
  assert.deepEqual(check.item.question.decisions[0].replies.map(reply=>reply.label),["됨","안 됨"]);
});

test("A question the owner already answered on another Item comes back with that answer before it is posted",async t => {
  const f=fixture(t);
  f.item.status="planned";
  const db=f.openDatabase();
  const {scope}=db.prepare("SELECT scope FROM runtime_decision_digest").get();
  const saved=(item,kind,question,answer)=>db.prepare("INSERT INTO runtime_owner_answer VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(scope,item,1,question,1,77,kind,"e1",answer,Date.UTC(2026,11,20));
  saved("item_other","owner_action","휴대폰에서 알림이 오는지 봐 주실 수 있나요?","네가 직접 확인해");
  saved("item_cost","cost","지도 API 유료 구독을 시작할까요?","승인");
  db.close();
  const ask={...noWake,approvalKind:"owner_action",approvalQuestion:"휴대폰에서 알림이 오는지 봐 주실래요?"};
  const back=await f.call("advance_item",ask);
  assert.equal(back.reason,"precedent_review");
  assert.deepEqual(back.precedents.map(({itemNumber,answer})=>[itemNumber,answer]),[[77,"네가 직접 확인해"]]);
  assert.equal(f.writes.length,0);
  assert.equal((await f.call("owner_answers",{query:"휴대폰 알림 확인"})).answers[0].itemNumber,77);
  // 까닭을 적으면 올라가고, 비용처럼 매번 승인이 필요한 종류는 지난 답과 관계없이 묻는다.
  assert.equal((await f.call("advance_item",{...ask,approvalReview:"이번에는 소유자 휴대폰에만 있는 설정을 봐야 함"})).state,"needs_you");
  const g=fixture(t);
  g.item.status="planned";
  const other=g.openDatabase();
  other.prepare("INSERT INTO runtime_owner_answer VALUES(?,?,?,?,?,?,?,?,?,?)").run(scope,"item_cost",1,"지도 API 유료 구독을 시작할까요?",1,78,"cost","e1","승인",1);
  other.close();
  assert.equal((await g.call("advance_item",{...noWake,approvalKind:"cost",approvalQuestion:"지도 API 유료 구독을 시작할까요?"})).state,"needs_you");
});

test("A scope question can offer the goal revision confirmation line as a choice despite its length",async t => {
  const f=fixture(t);
  const goal={goalId:"scope-choice",revision:1,objective:"Save a draft",requiredTestIds:["save"]};
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goal.goalId)]});
  await f.call("register_chat_goal",{...goal,chatId});
  const {confirmation}=(await f.call("goal_status",{goalId:goal.goalId,proposedRevision:{...goal,revision:2,objective:"Save only"}})).revisionProposal;
  f.item.status="planned";
  const approvalQuestion="목표 범위를 rev2로 바꿀까요?";
  const digest=JSON.parse(confirmation).digest;
  const bad=[
    ["scope",confirmation+" "],["scope",JSON.stringify({decision:"approve_goal_revision",digest:digest.toUpperCase()})],
    ["scope",JSON.stringify({decision:"approve_goal_revision",digest:digest.slice(1)})],
    ["scope",JSON.stringify({digest,decision:"approve_goal_revision"})],
    ["scope",JSON.stringify({decision:"approve_goal_revision",digest,extra:1})]];
  for (const [approvalKind,label] of bad)
    assert.equal((await f.call("advance_item",{...noWake,approvalKind,approvalQuestion,approvalOptions:[label,"보류"]})).reason,"invalid_approval_options");
  assert.deepEqual(f.writes,[]);
  const result=await f.call("advance_item",{...noWake,approvalKind:"scope",approvalQuestion,approvalOptions:[confirmation,"보류"]});
  assert.equal(result.state,"needs_you");
  // 긴 확인 문구는 본문에 싣고 버튼은 "승인"으로 단다.
  assert.deepEqual(f.item.question.decisions[0].replies.map(reply=>reply.label),["승인","보류"]);
  assert.ok(f.writes[0].body.endsWith("범위 변경 확인 값 — "+confirmation));
});

test("A goal revision approved by choosing the confirmation option on its scope question is verified",async t=>{
  const f=fixture(t);
  const goal={goalId:"card-choice",revision:1,objective:"Save a draft",requiredTestIds:["save"]};
  const next={...goal,revision:2,objective:"Save only"};
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goal.goalId)]});
  await f.call("register_chat_goal",{...goal,chatId});
  const {confirmation}=(await f.call("goal_status",{goalId:goal.goalId,proposedRevision:next})).revisionProposal;
  f.item.status="planned";
  const asked=await f.call("advance_item",{...noWake,approvalKind:"scope",approvalQuestion:"목표 범위를 rev2로 바꿀까요?",approvalOptions:[confirmation,"보류"]});
  assert.equal(asked.state,"needs_you");
  const other=JSON.stringify({decision:"approve_goal_revision",digest:"0".repeat(64)});
  const answer=(data,id)=>{
    const n=Number(f.item.lastEventId.slice(1));
    f.item.question=undefined; f.item.status="in_progress";
    f.events.push({id:"e"+(n+1),kind:"commented",actor:{kind:"owner"},data,at:Date.now()},
      {id:"e"+(n+2),kind:"status",actor:{kind:"owner"},data:{from:"needs_you",to:"in_progress",cause:"answer"},at:Date.now()});
    f.item.version=n+2; f.item.lastEventId="e"+(n+2);
    return "e"+(n+1);
  };
  const apply=id=>f.call("register_chat_goal",{...next,chatId,approvalEventId:id});
  for (const data of [{requestId:"r1",answers:["보류"]},{requestId:"r1",answers:[other]},{requestId:"r1",answers:[confirmation,"보류"]},{answers:[confirmation]}])
    await assert.rejects(apply(answer(data)),/not verified/);
  const id=answer({requestId:"r1",answers:[confirmation]});
  assert.equal((await apply(id)).state,"registered");
  assert.equal((await f.call("goal_status",next)).goal.revision,2);
});

test("A goal revision approved with the real Orca answer shape (text is the chosen label) is verified by text",async t=>{
  const f=fixture(t);
  const goal={goalId:"card-real",revision:1,objective:"Save a draft",requiredTestIds:["save"]};
  const next={...goal,revision:2,objective:"Save only"};
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goal.goalId)]});
  await f.call("register_chat_goal",{...goal,chatId});
  const {confirmation}=(await f.call("goal_status",{goalId:goal.goalId,proposedRevision:next})).revisionProposal;
  f.item.status="planned";
  await f.call("advance_item",{...noWake,approvalKind:"scope",approvalQuestion:"목표 범위를 rev2로 바꿀까요?",approvalOptions:[confirmation,"보류"]});
  const askId=f.item.question.eventId;
  const other=JSON.stringify({decision:"approve_goal_revision",digest:"0".repeat(64)});
  const answer=text=>{
    const n=Number(f.item.lastEventId.slice(1));
    f.item.question=undefined; f.item.status="in_progress";
    f.events.push({id:"e"+(n+1),kind:"commented",actor:{kind:"owner"},data:{text,requestId:"r-"+n,answers:askId},at:Date.now()},
      {id:"e"+(n+2),kind:"status",actor:{kind:"owner"},data:{from:"needs_you",to:"in_progress",cause:"answer"},at:Date.now()});
    f.item.version=n+2; f.item.lastEventId="e"+(n+2);
    return "e"+(n+1);
  };
  const apply=id=>f.call("register_chat_goal",{...next,chatId,approvalEventId:id});
  for (const text of ["보류",other]) await assert.rejects(apply(answer(text)),/not verified/);
  assert.equal((await apply(answer(confirmation))).state,"registered");
  assert.equal((await f.call("goal_status",next)).goal.revision,2);
});

test("The owner's 승인 button on a scope question that carries the confirmation registers the revision",async t=>{
  const f=fixture(t);
  const goal={goalId:"card-button",revision:1,objective:"Save a draft",requiredTestIds:["save"]};
  const next={...goal,revision:2,objective:"Save only"};
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goal.goalId)]});
  await f.call("register_chat_goal",{...goal,chatId});
  const {confirmation}=(await f.call("goal_status",{goalId:goal.goalId,proposedRevision:next})).revisionProposal;
  f.item.status="planned";
  await f.call("advance_item",{...noWake,approvalKind:"scope",approvalQuestion:"목표 범위를 rev2로 바꿀까요?",approvalOptions:[confirmation,"보류"]});
  const askId=f.item.question.eventId;
  const answer=(text,answers=askId,actor={kind:"owner"})=>{
    const n=Number(f.item.lastEventId.slice(1));
    f.item.question=undefined; f.item.status="in_progress";
    f.events.push({id:"e"+(n+1),kind:"commented",actor,data:{text,requestId:"r-"+n,answers},at:Date.now()},
      {id:"e"+(n+2),kind:"status",actor:{kind:"owner"},data:{from:"needs_you",to:"in_progress",cause:"answer"},at:Date.now()});
    f.item.version=n+2; f.item.lastEventId="e"+(n+2);
    return "e"+(n+1);
  };
  const apply=id=>f.call("register_chat_goal",{...next,chatId,approvalEventId:id});
  // 다른 선택지, 다른 질문에 단 답, 소유자가 아닌 답은 인정하지 않는다.
  await assert.rejects(apply(answer("보류")),/not verified/);
  await assert.rejects(apply(answer("승인","e1")),/not verified/);
  await assert.rejects(apply(answer("승인",askId,{kind:"bot",botId,chatId})),/not verified/);
  const id=answer("승인");
  // 승인 뒤 소유자의 다른 댓글은 승인을 무효로 한다.
  const n=Number(f.item.lastEventId.slice(1));
  f.events.push({id:"e"+(n+1),kind:"commented",actor:{kind:"owner"},data:{text:"잠깐 멈춰"},at:Date.now()});
  f.item.version=n+1; f.item.lastEventId="e"+(n+1);
  await assert.rejects(apply(id),/not verified/);
  f.events.pop(); f.item.version=n; f.item.lastEventId="e"+n;
  // 비서의 안내 댓글이 뒤따라도 같은 승인이다.
  f.events.push({id:"e"+(n+1),kind:"commented",actor:{kind:"bot",botId,chatId},data:{text:"승인 확인했습니다."},at:Date.now()});
  f.item.version=n+1; f.item.lastEventId="e"+(n+1);
  assert.equal((await apply(id)).state,"registered");
  assert.equal((await f.call("goal_status",next)).goal.revision,2);
});

test("A scope question the secretary wrote with its own 승인 label and the confirmation in the text is honored",async t=>{
  const f=fixture(t);
  const goal={goalId:"card-legacy",revision:1,objective:"Save a draft",requiredTestIds:["save"]};
  const next={...goal,revision:2,objective:"Save only"};
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goal.goalId)]});
  await f.call("register_chat_goal",{...goal,chatId});
  const {confirmation}=(await f.call("goal_status",{goalId:goal.goalId,proposedRevision:next})).revisionProposal;
  const add=(...events)=>{ for (const e of events) { const n=Number(f.item.lastEventId.slice(1))+1; f.events.push({...e,id:"e"+n,at:Date.now()}); f.item.version=n; f.item.lastEventId="e"+n; } return f.item.lastEventId; };
  const askText=text=>({kind:"commented",actor:{kind:"bot",botId,chatId},data:{text,ask:{context:text,questions:[{prompt:"줄일까요?",options:[{label:"승인(추천)"},{label:"보류"}]}]}}});
  const reply=(ask,text)=>[{kind:"commented",actor:{kind:"owner"},data:{text,requestId:"r-"+ask,answers:ask}},
    {kind:"status",actor:{kind:"owner"},data:{from:"needs_you",to:"in_progress",cause:"answer"}}];
  const apply=id=>f.call("register_chat_goal",{...next,chatId,approvalEventId:id});
  // 질문 본문에 확인 문구가 없으면 인정하지 않는다.
  let ask=add(askText("완료 기준을 줄입니다."));
  add(...reply(ask,"승인(추천)"));
  await assert.rejects(apply("e"+(Number(ask.slice(1))+1)),/not verified/);
  ask=add(askText("완료 기준을 줄입니다. 확인 값 "+confirmation));
  add(...reply(ask,"승인(추천)"));
  assert.equal((await apply("e"+(Number(ask.slice(1))+1))).state,"registered");
});

test("A lost owner decision write is recovered when Orca trims the approval context",async t => {
  const f=fixture(t);
  f.item.status="planned";
  f.loseWrite=true;
  const approvalQuestion="Approve the isolated run?";
  const prerequisite=noWake.prerequisite+"  \n\t";
  const {next,...asked}=await f.call("advance_item",{...noWake,approvalKind:"cost",approvalQuestion,prerequisite});
  assert.deepEqual(asked,{state:"needs_you",itemNumber,version:10,approvalQuestion});
  assert.equal(f.writes.length,1);
  assert.ok(f.writes[0].body.endsWith(noWake.prerequisite));
  assert.equal(f.events[0].data.ask.context,f.writes[0].body);
});

test("An ambiguous owner decision requires matching fresh history and approval scope",async t => {
  for (const [label,change] of [
    ["different scope",f=>{f.events[0].data.ask.context+=" changed";}],
    ["older question",f=>{f.events[0].id=f.item.question.eventId="e7";}],
    ["missing history",f=>{f.historyUnavailable=true;}],
    ["different options",f=>{f.events[0].data.ask.questions[0].options[0].label="다시 확인";}],
  ]) await t.test(label,async t => {
    const f=fixture(t);
    f.loseWrite=true;
    f.afterWrite=()=>change(f);
    const result=await f.call("advance_item",{...noWake,approvalKind:"cost",approvalQuestion:"Approve the isolated run?"});
    assert.equal(result.reason,"write_unconfirmed");
    assert.equal(f.writes.length,1);
  });
});

test("An operation question accepts a long scope with every script's full sha256",async t => {
  const f=fixture(t);
  f.item.status="planned";
  const hashes=["a","b","c"].map(c=>c.repeat(64));
  const prerequisite=hashes.map((h,i)=>`스크립트 ${i+1} sha256 ${h} · 효과: 운영 DB에 새 표 17개와 빈 값 허용 열 21개, 인덱스 38개를 만들고 웹·앱 역할에 권한을 준다 · 되돌리기: 만든 것만 역순으로 지우고 새 표에 데이터가 있으면 멈춘다`).join("\n");
  assert.ok(prerequisite.length>500);
  const request={...noWake,prerequisite,approvalKind:"operation",approvalQuestion:"운영 DB 새 표 적용 스크립트 실행을 승인할까요?"};
  assert.deepEqual((await f.call("advance_item",{...request,prerequisite:"x".repeat(6001)})).missingFields,["prerequisite"]);
  assert.equal((await f.call("advance_item",request)).state,"needs_you");
  for (const h of hashes) assert.ok(f.writes[0].body.includes(h));
});

test("An owner decision requires evidence and is posted even while work is active",async t => {
  const f=fixture(t);
  const request={...noWake,approvalKind:"cost",approvalQuestion:"Approve the isolated run?"};
  assert.equal((await f.call("advance_item",{...request,wakeId})).reason,"approval_conflicting_route");
  assert.equal((await f.call("advance_item",{...request,approvalQuestion:" ? "})).reason,"invalid_approval_question");
  // 일하는 담당이 있어도 소유자 질문은 질문 카드로 올린다. 돌려보내면 비서가 댓글로 묻고 Item은 '대기'로 숨는다.
  f.item.links.push({kind:"dispatch",state:"working",ref:"worker-followup"});
  assert.equal((await f.call("advance_item",request)).state,"needs_you");
  assert.equal(f.writes.length,1);
  assert.equal(f.writes[0].status,"needs-you");
});

test("A malformed owner question is repaired and posted as a card instead of refused",async t => {
  const request={...noWake,approvalKind:"cost",approvalQuestion:"Approve the isolated run?"};
  const long="운영 서버를 새 판으로 바꾸고 작업기 수집을 켜고 앱 서버를 교체한 뒤 웹·앱 두 화면이 같은 기록을 보여 주는지 확인하는 순서로 진행해도 될까요 그리고 실패하면 이전 판으로 되돌리는 것도 포함합니다".repeat(2);
  for (const [change,fields,check] of [
    [{attempts:[]},["attempts"]],
    [{missing:""},["missing"]],
    [{prerequisite:""},["prerequisite"],f=>assert.ok(f.writes[0].body.endsWith("승인이 필요한 범위 — Approve the isolated run?"))],
    [{attempts:[],missing:"",prerequisite:""},["attempts","missing","prerequisite"]],
    [{approvalQuestion:"First line\nSecond line"},["approvalQuestion"],f=>assert.equal(f.item.question.decisions[0].question,"First line Second line?")],
    [{approvalQuestion:long},["approvalQuestion"],f=>{
      const asked=f.item.question.decisions[0].question;
      assert.ok(asked.length<140 && asked.endsWith("…?"));
      assert.ok(f.writes[0].body.includes("질문 전문 — "+long+"?"));
    }],
  ]) {
    const f=fixture(t);
    const result=await f.call("advance_item",{...request,...change});
    assert.equal(result.state,"needs_you");
    assert.deepEqual(result.normalized,fields);
    assert.equal(f.writes.length,1);
    check?.(f);
  }
});

test("Failed recovery turns retain their lineage across restarts and retry with capped backoff",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  await f.reconcile();
  const request={...noWake,failedFollowupId:"external-attempt-1"};
  assert.equal((await f.call("advance_item",request)).state,"recovery_queued");
  assert.equal((await f.call("advance_item",request)).state,"recovery_queued");
  // 성공이 사이에 끼어 실패가 네 번 연속되지 않고 차례마다 실질 변화가 있으면 계속 다시 시도한다.
  f.recoveryOutcome=index=>({status:index===1 ? "refused" : "done",outcome:index%3===0 ? "success" : "failure"});
  await f.reconcile();
  for (const [n,delay] of [30,60,120,240,480,960,1920,3600,3600].entries()) {
    // 판본은 그대로인 채 끝난 담당 작업이 늘어난다.
    f.item.links.push({kind:"dispatch",state:"completed",ref:"progress-"+n});
    t.mock.timers.tick(30_000);
    await f.reconcile();
    const pending=await f.call("advance_item",request);
    assert.equal(pending.state,"recovery_queued");
    f.restart();
    t.mock.timers.tick(delay*1000-1);
    await f.reconcile();
    assert.equal(f.deliveries.length,n+2);
    t.mock.timers.tick(1);
    await Promise.all([f.reconcile(),f.reconcile()]);
    assert.equal(f.deliveries.length,n+3);
    assert.equal(pending.requestId,f.deliveries.at(-1).requestId);
    assert.ok(f.deliveries.at(-1).text.includes(f.deliveries.at(-2).requestId));
  }
  assert.equal(new Set(f.deliveries.map(d=>d.requestId)).size,f.deliveries.length);
  assert.match(f.deliveries[1].text,/external-attempt-1/);
  assert.match(f.deliveries[2].text,/refused/);
  const status=await f.call("item_progress",{itemNumber});
  assert.equal(status.state,"followup_checking");
  assert.equal(status.failedFollowupId,"external-attempt-1");
  assert.equal(status.requestId,f.deliveries.at(-1).requestId);
});

// 되풀이 확인은 봇 대화 밖에서 돌아 Orca가 Item 변경을 거절한다. 그래도 실패 기록은 남아야 다른 대화가 찾아 옮길 수 있다(2026-12-22).
async function failFourTimes(t) {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  f.refuseHostWrites=true;
  f.page=()=>({botId,items:structuredClone(f.items)});
  await f.call("advance_item",noWake);
  await f.reconcile();
  f.recoveryOutcome=()=>({status:"done",outcome:"failure"});
  for (let step=0; step<12; step++) { t.mock.timers.tick(60*60_000); await f.reconcile(); }
  assert.equal(f.deliveries.length,4);
  assert.equal(f.item.status,"in_progress");
  // 다시 켜도 같은 대화를 다시 깨우지 않는다.
  f.restart();
  for (let step=0; step<4; step++) { t.mock.timers.tick(60*60_000); await f.reconcile(); }
  assert.equal(f.deliveries.length,4);
  return f;
}
// 이 시험의 대화를 멈춘 대화와 다른 같은 봇의 대화로 바꾼다.
function fromAnotherChat(f,state="done") { f.item.chat={id:originChat}; f.chatStates={[originChat]:state}; }

test("Four consecutive failed recovery turns in one chat stop the retries and another secretary chat leaves a visible blocker",async t => {
  const f=await failFourTimes(t);
  fromAnotherChat(f,"working");
  await f.finishTurn();
  assert.equal(f.item.status,"in_progress");
  fromAnotherChat(f);
  await f.finishTurn();
  assert.equal(f.item.status,"waiting");
  assert.match(f.item.wait.text,/^Agent-One 막힘 · 대화 실행이 연속 실패해/u);
  assert.match(f.writes.at(-1).body,/chat_turn_failed/u);
  assert.match(f.writes.at(-1).body,/list_stuck_item_chats로 이 Item을 찾아 transfer_item_chat으로 옮겨 이어간다/u);
  assert.match(f.writes.at(-1).body,/소유자에게 모델·공급자 변경을 묻지 않는다/u);
  assert.doesNotMatch(f.writes.at(-1).body,/Item을 옮겨 처리하기|남은 작업은 인계 카드/u);
  // 표시는 한 번만 남기고, 외부 막힘이라 같은 대화를 다시 깨우지 않는다.
  const writes=f.writes.length;
  await f.finishTurn();
  f.restart();
  for (let step=0; step<4; step++) { t.mock.timers.tick(60*60_000); await f.reconcile(); }
  assert.equal(f.writes.length,writes);
  assert.equal(f.deliveries.length,4);
  { using db=f.openDatabase(); assert.equal(db.prepare("SELECT count(*) n FROM runtime_item_recovery WHERE submitted=0").get().n,0); }
  assert.deepEqual((await f.call("list_stuck_item_chats",{})).items.map(item=>item.itemNumber),[itemNumber]);
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:f.item.version})).state,"transferred");
});

test("An Item whose chat failed four times can move to another chat before the blocker is visible",async t => {
  const f=await failFourTimes(t);
  fromAnotherChat(f);
  const [stuck]=(await f.call("list_stuck_item_chats",{})).items;
  assert.equal(stuck.fromChat,originChat);
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:stuck.version})).state,"transferred");
  // 옮긴 뒤에는 옛 기록으로 막힘을 남기지 않는다.
  await f.finishTurn();
  assert.ok(!f.writes.some(write=>/chat_turn_failed/u.test(write.body ?? "")));
});

for (const marked of [false,true]) test("A failed chat that runs again, for example after a usage limit clears, drops the failure record: "+(marked ? "visible blocker" : "ledger only"),async t => {
  const f=await failFourTimes(t);
  if (marked) { fromAnotherChat(f); await f.finishTurn(); assert.equal(f.item.status,"waiting"); }
  f.item.chat={id:chatId};
  f.turn="working";
  await f.call("item_progress",{itemNumber});
  assert.equal(f.item.status,"in_progress");
  fromAnotherChat(f);
  await f.finishTurn();
  assert.equal(f.item.status,"in_progress");
  assert.deepEqual((await f.call("list_stuck_item_chats",{})).items,[]);
});

// 예정 Item은 차례 끝에 훑는 목록(진행 중·대기)에 없어, 한도가 풀려 대화가 돌아온 뒤에도 실패 기록이 남았고 다른 대화가 막힘으로 표시했다(2026-12-31 Item 305).
for (const marked of [false,true]) test("A planned Item stays planned once its failed chat finishes a turn again: "+(marked ? "visible blocker" : "ledger only"),async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  f.item.status="planned"; f.item.updatedAt=Date.now()-25*60*60_000;
  f.page=()=>({botId,items:structuredClone(f.items)});
  f.recoveryOutcome=()=>({status:"done",outcome:"failure"});
  const pass=async()=>{ for (let step=0; step<12; step++) { t.mock.timers.tick(60*60_000); await f.reconcile(); } };
  await pass();
  const sent=f.deliveries.length;
  assert.equal(sent,4);
  if (marked) { fromAnotherChat(f); await f.finishTurn(); assert.match(f.item.wait.text,/^Agent-One 막힘/u); }
  // 이 Item을 읽지 않고 다른 일만 한 차례도 대화가 돌아왔다는 증거다.
  f.item.chat={id:chatId};
  await f.finishTurn();
  assert.equal(f.item.status,"planned");
  fromAnotherChat(f);
  await f.finishTurn();
  assert.equal(f.item.status,"planned");
  assert.deepEqual((await f.call("list_stuck_item_chats",{})).items,[]);
  // 실패해 보지 못한 안내를 한 번 더 받는다.
  f.item.chat={id:chatId}; f.recoveryOutcome=undefined;
  t.mock.timers.tick(60*60_000); await f.reconcile();
  assert.match(f.deliveries.at(-1).text,/planned_stale/u);
  assert.equal(f.deliveries.length,sent+1);
});

test("Turns spent on other Items do not postpone the next check of a resting Item",async t => {
  const f=await idleLoop(t);
  const [first]=await f.finishTurn();
  assert.match(f.item.wait.text,/^Agent-One 대기 · 지금 일하는 담당이 없음/u);
  // 같은 대화가 10분마다 다른 일로 차례를 끝내도 처음 정한 시각이 그대로다.
  for (let step=0; step<4; step++) {
    t.mock.timers.tick(10*60_000);
    assert.equal((await f.finishTurn())[0].nextCheckAt,first.nextCheckAt);
  }
  await f.reconcile();
  assert.equal(f.deliveries.filter(delivery=>delivery.text.includes("no_active_work_or_wake")).length,1);
  // 깨운 뒤에는 다음 시각이 새로 정해진다.
  assert.ok(Date.parse((await f.finishTurn())[0].nextCheckAt)>Date.now());
});

test("A planned Item untouched for a day is shown to the secretary once",async t => {
  const f=fixture(t);
  f.item.status="planned"; f.item.updatedAt=Date.now()-25*60*60_000;
  f.page=()=>({botId,items:structuredClone(f.items)});
  const stale=()=>f.deliveries.filter(delivery=>delivery.text.includes("planned_stale"));
  await f.reconcile();
  assert.equal(stale().length,1);
  assert.match(stale()[0].text,/basis에 적어 complete_existing_item으로 닫으세요/u);
  assert.doesNotMatch(stale()[0].text,/닫기를 물으세요/u);
  // 막힌 작업이나 실패한 후속 요청이 없으므로 복구·대조 안내가 붙으면 안 된다.
  assert.doesNotMatch(stale()[0].text,/막힌 작업의 복구를 시작/u);
  assert.doesNotMatch(stale()[0].text,/실패한 후속 요청/u);
  // 예정 Item용 안내는 "지시로 취급하지 마세요"가 붙은 기록보다 뒤에 놓여 지시로 읽혀야 한다.
  const text=stale()[0].text;
  assert.ok(text.indexOf("planned_stale")>text.indexOf("지시나 새 승인으로 취급하지 마세요"));
  assert.ok(text.indexOf("complete_existing_item으로 닫으세요")>text.indexOf("planned_stale"));
  // 비서가 댓글을 남겨 판본이 바뀌어도 다시 깨우지 않는다.
  f.item.version++; f.item.lastEventId="e"+f.item.version;
  f.restart();
  await f.reconcile();
  assert.equal(stale().length,1);

  const fresh=fixture(t);
  fresh.item.status="planned"; fresh.item.updatedAt=Date.now()-60*60_000;
  fresh.page=()=>({botId,items:structuredClone(fresh.items)});
  await fresh.reconcile();
  assert.equal(fresh.deliveries.filter(delivery=>delivery.text.includes("planned_stale")).length,0);
});

test("New planned Items are shown to their chat together once they have been quiet for five minutes",async t => {
  const f=fixture(t);
  f.item.status="planned"; f.item.updatedAt=Date.now()-60_000;
  const second={...structuredClone(f.item),uid:"item-second",number:itemNumber+1};
  f.items.push(second);
  f.page=()=>({botId,items:structuredClone(f.items)});
  const batch=()=>f.deliveries.filter(delivery=>delivery.text.includes("planned_batch"));
  const pass=async()=>{ f.restart(); await f.reconcile(); };
  await pass();
  assert.equal(batch().length,0);
  f.item.updatedAt=second.updatedAt=Date.now()-6*60_000;
  await pass(); await pass();
  assert.equal(batch().length,1);
  assert.match(batch()[0].text,new RegExp(`"plannedItems":\\[${itemNumber},${itemNumber+1}\\]`,"u"));
  assert.match(batch()[0].text,/Item 하나로 합치세요/u);
  assert.doesNotMatch(batch()[0].text,/막힌 작업의 복구를 시작|실패한 후속 요청/u);
  // 이미 보여 준 Item만 남으면 다시 깨우지 않고, 새 예정 Item이 생기면 함께 보여 준다.
  f.item.status="working";
  await pass();
  assert.equal(batch().length,1);
  f.items.push({...structuredClone(second),uid:"item-third",number:itemNumber+2});
  await pass();
  assert.equal(batch().length,2);
  assert.match(batch()[1].text,new RegExp(`"plannedItems":\\[${itemNumber+1},${itemNumber+2}\\]`,"u"));
});

test("A successful recovery with no Item progress remains tracked and uncertain admissions use only their original ID",async t => {
  for (const [outcome,expected,deliveries] of [
    [{status:"unproven",orcaSessionId:undefined},"followup_unconfirmed",1],
    [{status:"done",outcome:"success"},"recovery_queued",2],
    [{status:"done",outcome:"cancellation"},"followup_stopped",1]
  ]) await t.test(expected,async t => {
    t.mock.timers.enable({apis:["Date"],now:Date.now()});
    const f=fixture(t);
    const request={...noWake,failedFollowupId:"external-attempt-2"};
    await f.call("advance_item",request);
    f.recoveryOutcome=()=>outcome;
    for(let n=0;n<4;n++) {
      t.mock.timers.tick(30_000);
      await f.reconcile();
    }
    assert.equal(f.deliveries.length,deliveries);
    if (deliveries===2) assert.match(f.deliveries[1].text,/turn_finished_without_item_progress/);
    assert.equal((await f.call("item_progress",{itemNumber})).state,expected);
  });
});

test("A new Item action or active assignment suppresses a redundant follow-up recovery",async t => {
  for (const change of [
    f=>{f.item.version++;},
    f=>{f.item.links.push({kind:"dispatch",state:"working",ref:"existing-followup"});}
  ]) {
    const f=fixture(t);
    await f.call("advance_item",{...noWake,failedFollowupId:"external-attempt-3"});
    await f.reconcile();
    change(f);
    f.recoveryDue();
    await f.reconcile();
    assert.equal(f.deliveries.length,1);
  }
});

test("An unconfirmed recovery keeps observing the same ID until its terminal outcome is proven",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  await f.call("advance_item",{...noWake,failedFollowupId:"uncertain-original"});
  await f.reconcile();
  f.recoveryOutcome=()=>({status:"unproven",orcaSessionId:undefined});
  t.mock.timers.tick(30_000);
  await f.reconcile();
  assert.equal((await f.call("item_progress",{itemNumber})).state,"followup_unconfirmed");
  f.restart();
  f.recoveryOutcome=()=>({status:"done",outcome:"failure"});
  t.mock.timers.tick(30_000);
  await f.reconcile();
  const status=await f.call("item_progress",{itemNumber});
  assert.equal(status.priorRecoveryRequest,f.deliveries[0].requestId);
  assert.equal(status.priorRecoveryResult,"failure");
  assert.equal(status.nextAttemptAt,Date.now()+30_000);
  f.item.status="needs_you";
  t.mock.timers.tick(30_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
});

test("A proven failure of the ordinary blocker recovery wakes only the original Item",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  await f.call("advance_item",noWake);
  await f.reconcile();
  f.recoveryOutcome=()=>({status:"done",outcome:"interruption"});
  t.mock.timers.tick(30_000);
  await f.reconcile();
  t.mock.timers.tick(30_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
  assert.ok(f.deliveries[1].text.includes(f.deliveries[0].requestId));
  assert.match(f.deliveries[1].text,/interruption/);
  assert.equal(f.deliveries[1].target,"orca_session_id:"+chatId);
});

test("A missing receipt gets one read-only investigation after idle verification and never investigates its own diagnosis",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  const request={...noWake,failedFollowupId:"external-source"};
  await f.call("advance_item",request);
  await f.reconcile();
  const original=f.deliveries[0].requestId;
  f.recoveryOutcome=()=>({status:"receipt_unavailable",orcaSessionId:undefined});
  f.secretaryState="done";
  t.mock.timers.tick(299_999);
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  f.secretaryState="running";
  t.mock.timers.tick(30_000);
  await f.reconcile();
  const waiting=await f.call("item_progress",{itemNumber});
  assert.equal(waiting.investigateRequest,original);
  assert.equal(waiting.nextOwner,"BISEO");
  assert.equal(f.deliveries.length,1);
  f.secretaryState="done";
  f.restart();
  t.mock.timers.tick(30_000);
  await Promise.all([f.reconcile(),f.reconcile()]);
  assert.equal(f.deliveries.length,2);
  const diagnosis=f.deliveries[1];
  assert.ok(diagnosis.text.includes(original));
  assert.match(diagnosis.text,/외부 요청의 재발송은 금지/);
  assert.equal((await f.call("advance_item",{...request,failedFollowupId:diagnosis.requestId})).requestId,diagnosis.requestId);
  for (let n=0;n<3;n++) {
    t.mock.timers.tick(3600_000);
    f.restart();
    await f.reconcile();
  }
  const status=await f.call("item_progress",{itemNumber});
  assert.equal(status.state,"followup_unconfirmed");
  assert.equal(status.investigateRequest,original);
  assert.equal(status.requestId,diagnosis.requestId);
  assert.equal(status.diagnosisState,"followup_unconfirmed");
  assert.equal(f.deliveries.length,2);
  assert.equal(f.calls.filter(args=>args[0]==="agent" && args[1]==="send").length,0);
  assert.equal(f.calls.filter(args=>args[0]==="orchestration" && args[1]==="send").length,0);
});

test("A resolved original receipt or new owner question fences an investigation at admission",async t => {
  for (const terminal of ["cancellation","fenced","needs_you"]) await t.test(terminal,async t=>{
    t.mock.timers.enable({apis:["Date"],now:Date.now()});
    const f=fixture(t);
    await f.call("advance_item",{...noWake,failedFollowupId:"source"});
    await f.reconcile();
    f.recoveryOutcome=()=>({status:"unproven",orcaSessionId:undefined});
    f.secretaryState="done";
    f.beforeRecovery=()=>{
      if (terminal==="needs_you") {f.item.question={eventId:"e9"}; f.item.status="needs_you"; f.item.version++;}
      else f.recoveryOutcome=()=>terminal==="fenced" ? {status:"fenced"} : {status:"done",outcome:"cancellation"};
    };
    t.mock.timers.tick(300_000);
    await f.reconcile();
    t.mock.timers.tick(300_000);
    await f.reconcile();
    assert.equal(f.deliveries.length,1);
  });
});

test("A repair for a formal Item cannot use a different goal from the same BISEO chat",async t => {
  const f=fixture(t);
  assert.equal((await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target("formal-item-goal")]})).state,"bound");
  const goalId="unrelated-goal";
  await f.call("register_chat_goal",{goalId,revision:1,objective:"Unrelated work",requiredTestIds:["proof"],chatId});
  const result=await f.call("advance_item",{...noWake,remediation:{goalId,revision:1,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Recover evidence"}});
  assert.equal(result.reason,"repair_wrong_formal_item");
  assert.equal(f.handoff(),undefined);
});

test("An invalid repair title does not occupy the repair reservation",async t => {
  const f=fixture(t), goalId="repair-title",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Recover evidence",taskTitle:"x".repeat(141)};
  assert.equal((await f.call("advance_item",{...noWake,remediation})).reason,"invalid_repair");
  assert.equal(f.writes.length,0);
  remediation.taskTitle="Recover evidence";
  assert.equal((await f.call("advance_item",{...noWake,remediation})).state,"repair_assigned");
});

test("An unknown continuation can be removed and the same repair is assigned exactly once",async t => {
  const f=fixture(t),goalId="repair-unknown-predecessor",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Recover original evidence",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Recover evidence",continueFrom:"missing-predecessor"};
  const invalid=await f.call("advance_item",{...noWake,remediation});
  assert.equal(invalid.reason,"repair_predecessor_unverified");
  assert.equal(f.writes.length,0);
  assert.equal(f.handoff(),undefined);
  delete remediation.continueFrom;
  const assigned=await f.call("advance_item",{...noWake,remediation});
  assert.equal(assigned.state,"repair_assigned");
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version,remediation})).assignmentId,assigned.assignmentId);
  assert.equal(f.calls.filter(args=>args[0]==="orchestration" && args[1]==="send").length,1);
});

test("Only an Item-bound repair may reuse the authenticated BISEO chat's existing run",async t => {
  const f=fixture(t),goalId="repair-original-run",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Recover evidence"};
  f.nativeObjective="An earlier Item in the same chat";
  await assert.rejects(f.call("assign_role",{...remediation,assignmentId:"unbound"}),/different Run/);
  assert.equal((await f.call("advance_item",{...noWake,remediation})).state,"repair_assigned");
  assert.equal(f.calls.some(args=>args[1]==="run-create"),false);
  const send=f.calls.find(args=>args[0]==="orchestration" && args[1]==="send");
  assert.equal(send[send.indexOf("--run")+1],nativeRun);
  assert.equal(JSON.parse(f.handoff().body).replyTo,"orca_session_id:"+chatId);
  await assert.rejects(f.call("assign_role",{...remediation,assignmentId:"unbound-after-repair"}),/different Run/);
});

test("A confirmed same-version repair clears the blocker and unsent diagnostic recovery",async t => {
  const f=fixture(t),goalId="repair-after-block",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Recover evidence"};
  const advance=(extra={})=>f.call("advance_item",{...noWake,expectedVersion:f.item.version,...extra});
  f.beforeRoleSend=()=>{throw Error("Temporary failure before sending");};
  const failed=await advance({remediation});
  assert.equal(failed.state,"repair_unconfirmed");
  assert.equal(f.handoff(),undefined);
  f.beforeRoleSend=undefined;
  assert.equal((await advance()).state,"recovery_queued");
  await f.reconcile();
  assert.equal((await advance()).state,"next_check_scheduled");
  const version=f.item.version;
  assert.equal((await f.registerReply("c".repeat(32))).state,"accepted");
  assert.equal((await advance()).state,"recovery_queued");
  const confirmed=await advance({remediation});
  assert.equal(confirmed.state,"repair_assigned");
  assert.equal(confirmed.assignmentId,failed.assignmentId);
  assert.equal(f.item.version,version);
  f.restart();
  assert.deepEqual(await f.call("item_progress",{itemNumber}),
    {state:"repair_assigned",activeWorkers:[confirmed.assignmentId],itemNumber,version});
  await f.reconcile();
  assert.equal(f.deliveries.length,1,JSON.stringify(f.deliveries.map(x=>x.text.split("\n")[0])));
  assert.equal(f.calls.filter(args=>args[0]==="orchestration" && args[1]==="send").length,1);
});

test("An in-flight scan cannot queue recovery after the same Item's blocker is cleared",async t => {
  for (const resolution of ["assigned repair","continue work"]) await t.test(resolution,async t=>{
    t.mock.timers.enable({apis:["Date"],now:Date.now()});
    const f=fixture(t),goalId="repair-parked-race",revision=1;
    await f.call("register_chat_goal",{goalId,revision,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
    const advance=(extra={})=>f.call("advance_item",{...noWake,expectedVersion:f.item.version,...extra});
    assert.equal((await advance()).state,"recovery_queued");
    await f.reconcile();
    const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Recover evidence"};
    f.beforeRoleSend=()=>{f.item.version++;f.item.lastEventId="e"+f.item.version;};
    assert.equal((await advance({remediation})).state,"repair_unconfirmed");
    f.beforeRoleSend=undefined;
    assert.equal((await advance()).state,"next_check_scheduled");
    t.mock.timers.tick(31_000);
    f.item.links=[{kind:"dispatch",ref:"related-work",state:"completed",settledAt:Date.now(),
      report:{body:"Completed while recovery scans."}}];
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    f.beforeShow=async()=>{f.beforeShow=undefined;entered.resolve();await release.promise;};
    const pending=f.reconcile();
    const isRepair=resolution==="assigned repair";
    await entered.promise;
    try {
      const result=await advance(isRepair ? {remediation} : {nextActions:["Check the recovered evidence"]});
      assert.equal(result.state,isRepair ? "repair_assigned" : "continue");
    } finally { release.resolve(); }
    await pending;
    assert.equal(f.deliveries.length,1);
    assert.equal((await f.call("item_progress",{itemNumber})).state,isRepair ? "repair_assigned" : "in_progress");
  });
});

test("A repair cannot hand off after the original Item changes during send preparation",async t => {
  const f=fixture(t),goalId="repair-fence",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Recover evidence"};
  f.beforeRoleSend=()=>{f.item.status="needs_you";f.item.version++;};
  const held=await f.call("advance_item",{...noWake,remediation});
  assert.equal(held.state,"repair_unconfirmed");
  assert.equal(f.handoff(),undefined);
  f.beforeRoleSend=undefined;
  f.restart();
  await f.call("collect_role",{goalId,revision,assignmentId:held.assignmentId});
  assert.equal(f.handoff(),undefined);
});

test("A question opened during native task preparation blocks creation and handoff",async t=>{
  const f=fixture(t),goalId="repair-question",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
  f.beforeTaskCreate=()=>{f.item.question={decisions:["pending"]};};
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Recover evidence"};
  const result=await f.call("advance_item",{...noWake,remediation});
  assert.equal(result.state,"repair_unconfirmed");
  assert.equal(f.handoff(),undefined);
});

test("An unsent repair wakes its original chat and only a redesigned plan can create another assignment",async t => {
  const f=fixture(t),goalId="redesign",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Check the first source"};
  f.beforeTaskCreate=()=>{throw Error("source adapter unavailable");};
  const first=await f.call("advance_item",{...noWake,remediation});
  assert.equal(first.state,"repair_unconfirmed");
  assert.equal(first.assignmentState,"assignment_error");
  f.restart();
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  assert.match(f.deliveries[0].text,/source adapter unavailable/);
  assert.ok(f.deliveries[0].text.includes(first.assignmentId));
  f.beforeTaskCreate=undefined;
  const request={...noWake,expectedVersion:f.item.version,remediation};
  assert.equal((await f.call("advance_item",request)).assignmentId,first.assignmentId);
  assert.equal(f.handoff(),undefined);
  const changed={...remediation,instructions:"Recover from the verified secondary source"};
  const revised=await f.call("advance_item",{...request,remediation:changed});
  assert.equal(revised.state,"repair_assigned");
  assert.notEqual(revised.assignmentId,first.assignmentId);
  assert.equal((await f.call("advance_item",{...request,expectedVersion:f.item.version})).reason,"repair_superseded");
  assert.equal(JSON.parse(f.handoff().body).assignment,revised.assignmentId);
  f.restart();
  f.recoveryDue();
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
});

test("A lost specialist handoff receipt permits original-ID diagnosis and never a duplicate assignment",async t => {
  const f=fixture(t),goalId="missing-receipt",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Check receipt"};
  f.loseRoleReceipt=true;
  const first=await f.call("advance_item",{...noWake,remediation});
  assert.equal(first.state,"repair_unconfirmed");
  f.restart();
  await f.reconcile();
  assert.match(f.deliveries[0].text,/"notSent":false/);
  assert.ok(f.deliveries[0].text.includes(first.assignmentId));
  const request={...noWake,expectedVersion:f.item.version,remediation:{...remediation,instructions:"Retry"}};
  assert.equal((await f.call("advance_item",request)).reason,"repair_plan_changed");
  assert.equal(f.calls.filter(args=>args[0]==="orchestration" && args[1]==="send").length,1);
});

test("An unregistered operation has one repair across rewording and process restarts",async t => {
  const f=fixture(t),goalId="registration-proof",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Register settlement",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Install and verify the operation",
    registerOperation:{requestId:"request-129",operationId:"settlement"}};
  const first=await f.call("advance_item",{...noWake,remediation});
  assert.equal(first.state,"repair_assigned");
  f.restart();
  const request={...noWake,expectedVersion:f.item.version,missing:"Same capability, different description",
    remediation:{...remediation,instructions:"Ask about the operation once again"}};
  assert.equal((await f.call("advance_item",request)).reason,"registration_already_assigned");
  assert.equal(f.calls.filter(args=>args[0]==="orchestration" && args[1]==="send").length,1);
  const handoff=f.handoff();
  f.mail.push({id:"msg_registration_blocked",type:"status",run_id:nativeRun,from_handle:"orca_session_id:"+workerChat,
    to_handle:"orca_session_id:"+chatId,thread_id:handoff.id,payload:{requestId:handoff.id,botAnswer:true},
    body:JSON.stringify({disposition:"blocked",reason:"The release owner could not register the operation"})});
  await f.call("collect_role",{goalId,revision,assignmentId:first.assignmentId});
  const changed={...remediation,instructions:"Use the newly verified release owner",
    registerOperation:{...remediation.registerOperation,changeRef:"new-owner-receipt"}};
  const second=await f.call("advance_item",{...request,expectedVersion:f.item.version,remediation:changed});
  assert.equal(second.state,"repair_assigned");
  assert.notEqual(second.assignmentId,first.assignmentId);
});

test("A confirmed external blocker is visible without queuing another diagnostic",async t => {
  const f=fixture(t);
  f.turn="done";
  const externalBlock={evidenceId:"e8",owner:"Release owner"};
  f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:ownerConfirmation(f.item,externalBlock.owner)}});
  const result=await f.call("advance_item",{...noWake,externalBlock});
  assert.equal(result.state,"blocked_no_wake");
  assertParked(f.item);
  assert.deepEqual((await f.call("item_progress",{itemNumber})).externalBlock,externalBlock);
  const writes=f.writes.length;
  assert.deepEqual(await f.call("advance_item",{...noWake,expectedVersion:f.item.version,externalBlock}),result);
  assert.equal(f.writes.length,writes);
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
});

// 소유자가 확인 버튼으로 답하면 Orca가 그 뒤에 소유자 이름의 진행 중 전환을 남긴다(Item 179).
for (const [after,accepted] of [[{kind:"status",actor:{kind:"owner"},data:{from:"needs_you",to:"in_progress",cause:"answer"}},true],
  [{kind:"commented",actor:{kind:"bot",botId},data:{text:"later note"}},false]])
  test("An owner confirmation followed by "+(accepted ? "its answer status" : "another event")+(accepted ? " parks the Item" : " is not current"),async t => {
    const f=fixture(t);
    f.turn="done";
    const externalBlock={evidenceId:"e8",owner:"Agent-One"};
    f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:ownerConfirmation(f.item,externalBlock.owner)}},
      {id:"e9",...after});
    f.item.version=9; f.item.lastEventId="e9";
    const result=await f.call("advance_item",{...noWake,expectedVersion:9,externalBlock});
    if (accepted) {
      assert.equal(result.state,"blocked_no_wake");
      assertParked(f.item);
    } else assert.equal(result.reason,"external_block_unverified");
  });

test("A collected blocked repair wakes BISEO with the exact reason and remains redesignable",async t => {
  const f=fixture(t),goalId="blocked-report",revision=1;
  await f.call("register_chat_goal",{goalId,revision,objective:"Recover evidence",requiredTestIds:["proof"],chatId});
  const remediation={goalId,revision,role:"software_pm",skill:"tdd",criteria:["proof"],instructions:"Read evidence"};
  const first=await f.call("advance_item",{...noWake,remediation});
  const handoff=f.handoff();
  f.mail.push({id:"msg_blocked",type:"status",run_id:nativeRun,from_handle:"orca_session_id:"+workerChat,
    to_handle:"orca_session_id:"+chatId,thread_id:handoff.id,payload:{requestId:handoff.id,botAnswer:true},
    body:JSON.stringify({disposition:"blocked",reason:"Evidence source is offline"})});
  const result=await f.call("collect_role",{goalId,revision,assignmentId:first.assignmentId});
  assert.equal(result.outputReview.state,"blocked");
  f.restart();
  await f.reconcile();
  assert.match(f.deliveries[0].text,/Evidence source is offline/);
  const revised=await f.call("advance_item",{...noWake,expectedVersion:f.item.version,
    remediation:{...remediation,instructions:"Recover a verified copy from the approved archive"}});
  assert.equal(revised.state,"repair_assigned");
  assert.notEqual(revised.assignmentId,first.assignmentId);
});

test("An older terminal retry rechecks its own ID once and follows the new delay",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t),request={...noWake,failedFollowupId:"original-failed-request"};
  await f.call("advance_item",request);
  await f.reconcile();
  const first=f.deliveries[0].requestId;
  f.restart({legacyRetry:first});
  f.recoveryOutcome=()=>({status:"done",outcome:"failure"});
  t.mock.timers.tick(30_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  assert.ok(f.calls.some(args=>args[0]==="agent" && args[1]==="wait" && args[2]===first));
  t.mock.timers.tick(60_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
  assert.ok(f.deliveries[1].text.includes(first));
  assert.ok(f.deliveries[1].text.includes(request.failedFollowupId));
});

test("A submitted recovery from an older installation is observed by ID without sending again",async t => {
  const f=fixture(t);
  await f.call("advance_item",noWake);
  f.loseDelivery=true;
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  f.restart({legacyPayload:true});
  f.recoveryDue();
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  assert.equal(f.calls.filter(args=>args[0]==="agent" && args[1]==="send").length,0);
  assert.equal(f.calls.filter(args=>args[0]==="agent" && args[1]==="wait").length,1);
});

test("Reconciliation uses an admitted recovery's original message after its prompt inputs change",async t => {
  const f=fixture(t);
  await f.call("advance_item",noWake);
  f.loseDelivery=true;
  await f.reconcile();
  const first=f.deliveries[0];
  f.updateRecoveryDetails("New wording which was never submitted");
  f.restart();
  f.recoveryDue();
  await f.reconcile();
  const replays=f.calls.filter(args=>args[0]==="agent" && args[1]==="send");
  assert.equal(replays.length,1);
  assert.deepEqual(replays[0].slice(2,6),[first.target,first.text,"--retry-request",first.requestId]);
  assert.equal(f.deliveries.length,1);
  assert.equal((await f.call("advance_item",noWake)).state,"next_check_scheduled");
});

test("WAIT-01/02/05: continue authorized work and record unproven inputs without creating a wait",async t => {
  const f=fixture(t);
  assert.equal((await f.call("advance_item",{...noWake,attempts:[],missing:"Evidence may arrive",prerequisite:""})).reason,"missing_wake");
  assert.deepEqual(f.writes,[]);
  assert.equal((await f.call("advance_item",{...noWake,wakeId,nextActions:["Read the remaining official transaction history"]})).state,"continue");
  f.item.links=[{kind:"dispatch",ref:"worker-original",latest:"worker-followup",state:"working"}];
  assert.deepEqual((await f.call("advance_item",noWake)).activeWorkers,["worker-followup"]);
  f.item.links[0].state="completed";
  assert.equal(f.item.status,"in_progress");
  assert.deepEqual(f.writes,[]);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  assert.equal((await f.call("item_progress",{itemNumber})).state,"recovery_queued");
  assert.deepEqual(f.writes,[]);
  f.restart();
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  assert.match(f.deliveries[0].text,/원인 해결/);
  const result=await f.call("advance_item",noWake);
  assert.equal(result.state,"next_check_scheduled");
  assert.equal(result.missing,noWake.missing);
  assert.equal(result.userAction,"none");
  assert.equal(f.item.status,"in_progress");
  assert.match(f.writes[0].body,/^Agent-One 다음 조치 확인/u);
  f.restart();
  assert.deepEqual(await f.call("item_progress",{itemNumber}),result);
  assert.deepEqual(await f.call("advance_item",{...noWake,expectedVersion:f.item.version}),result);
  assert.equal(f.writes.length,1);
  await f.call("advance_item",{...noWake,expectedVersion:f.item.version,nextActions:["Read the newly authorized record"]});
  assert.equal((await f.call("item_progress",{itemNumber})).state,"in_progress");
  assert.ok(f.calls.every(args => !args.some(arg => ["create","--ask","needs-you"].includes(arg))));
});

test("A recovery starts one turn, recovers a lost receipt after restart, and does not loop on the same blocker",async t => {
  const f=fixture(t);
  f.loseDelivery=true;
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  await f.reconcile();
  assert.equal((await f.call("advance_item",{...noWake,nextActions:["Read the authorized record"]})).state,"continue");
  f.item.version++;
  f.restart();
  await f.reconcile();
  assert.equal(f.calls.filter(args=>args.includes("--retry-request")).length,0);
  f.recoveryDue();
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  assert.equal(f.calls.filter(args=>args.includes("--retry-request")).length,1);
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version,
    missing:"The same dependency still has no official read"})).state,"next_check_scheduled");
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
});

test("A recovery for a chat stopped by a usage limit waits unsent and goes out once the limit clears",async t => {
  let stopped=true;
  const f=fixture(t,undefined,undefined,{chatStopped:chat=>{ assert.equal(chat,f.item.chat.id); return stopped; }});
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  for (let n=0; n<3; n++) { f.recoveryDue(); await f.reconcile(); }
  assert.equal(f.deliveries.length,0);
  stopped=false;
  f.recoveryDue();
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
});

test("A queued recovery neither interrupts the existing worker nor wakes a user-input or reassigned item",async t => {
  const f=fixture(t);
  await f.call("advance_item",noWake);
  f.item.links=[{kind:"dispatch",ref:"active",state:"working"}];
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
  f.item.status="needs_you";
  f.recoveryDue();
  await f.reconcile();
  f.item.status="in_progress";
  f.item.links=[];
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
  await f.call("advance_item",noWake);
  f.item.assignee.botId="other-bot";
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
});

test("Only a recovery reservation for the current Item version can start a turn",async t => {
  const f=fixture(t);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  f.item.version++;
  await f.reconcile();
  assert.equal(f.deliveries.length,0);

  const fresh={...noWake,expectedVersion:f.item.version};
  assert.equal((await f.call("advance_item",fresh)).state,"recovery_queued");
  f.beforeRecovery=() => { f.item.version++; };
  await f.reconcile();
  assert.equal(f.deliveries.length,0);

  f.beforeRecovery=undefined;
  const current={...fresh,expectedVersion:f.item.version};
  assert.equal((await f.call("advance_item",current)).state,"recovery_queued");
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
});

test("A continue decision retires an unsent recovery even when the Item version stays unchanged",async t => {
  for (const nextActions of [["Read the authorized record"],[]]) {
    const f=fixture(t);
    assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
    f.beforeRecovery=async () => {
      if (!nextActions.length) f.item.links=[{kind:"dispatch",ref:"active",state:"working"}];
      assert.equal((await f.call("advance_item",{...noWake,nextActions})).state,"continue");
      f.item.links=[];
    };
    await f.reconcile();
    f.recoveryDue();
    await f.reconcile();
    assert.equal(f.deliveries.length,0);
    assert.deepEqual(await f.call("item_progress",{itemNumber}),
      {state:"in_progress",itemNumber,version:noWake.expectedVersion});
  }
});

test("A new authoritative Item receipt permits recovery of the next stalled step",async t => {
  const f=fixture(t);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  await f.reconcile();
  const requestId="e".repeat(32);
  assert.equal((await f.registerReply(requestId,true)).state,"accepted");
  assert.equal((await f.call("advance_item",noWake)).state,"next_check_scheduled");
  assert.equal((await f.registerReply(requestId)).state,"accepted");
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version})).state,"recovery_queued");
  await f.reconcile();
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
  assert.notEqual(f.deliveries[0].requestId,f.deliveries[1].requestId);
});

test("A new completed specialist report rearms a blocked Item after restarting the viewer",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  await f.reconcile();
  assert.equal((await f.call("advance_item",noWake)).state,"next_check_scheduled");
  assert.equal(f.item.status,"in_progress");
  t.mock.timers.tick(31_000);
  f.item.links=[{kind:"dispatch",ref:"original",latest:"result-2",state:"completed",settledAt:Date.now(),
    report:{body:"Recovered the original receipt and verified its hash."}}];
  f.restart();
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
  assert.notEqual(f.deliveries[0].requestId,f.deliveries[1].requestId);
  assert.match(f.deliveries[1].text,/전문 작업 결과/);
  f.item.links[0].latest="result-3";
  f.item.links[0].report.body=" Recovered the original receipt\n and verified its hash. ";
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version})).state,"next_check_scheduled");
  f.restart();
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
});

test("An unsent Item recovery cannot use the checkpoint from before a newly linked specialist report",async t => {
  const f=fixture(t);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  f.item.links=[{kind:"dispatch",ref:"original",state:"completed",settledAt:Date.now(),
    report:{body:"Recovered the missing report."}}];
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  f.beforeRecovery=() => {
    f.item.links[0].report.body="The specialist added a corrected receipt.";
  };
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  f.beforeRecovery=undefined;
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  assert.match(f.deliveries[0].text,/전문 작업 결과/);
});

test("Replaying an ambiguous receipt does not hide a specialist report settled after first admission",async t => {
  const admittedAt=Date.now();
  t.mock.timers.enable({apis:["Date"],now:admittedAt});
  const f=fixture(t);
  f.loseDelivery=true;
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  await f.reconcile();
  t.mock.timers.tick(31_000);
  await f.reconcile();
  assert.equal(f.calls.filter(args=>args.includes("--retry-request")).length,1);
  assert.equal((await f.call("advance_item",noWake)).state,"next_check_scheduled");
  f.item.links=[{kind:"dispatch",ref:"original",state:"completed",settledAt:admittedAt+20_000,
    report:{body:"The specialist result appeared after the receipt replay."}}];
  f.loseDelivery=false;
  f.restart();
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
  assert.match(f.deliveries[1].text,/전문 작업 결과/);
});

test("Migration preserves an ambiguous legacy receipt and rearms only from evidence newer than the upgrade",async t => {
  const originalTime=Date.now();
  t.mock.timers.enable({apis:["Date"],now:originalTime});
  const f=fixture(t);
  f.loseDelivery=true;
  await f.call("advance_item",noWake);
  await f.reconcile();
  t.mock.timers.tick(31_000);
  f.restart({legacyRecovery:true});
  await f.reconcile();
  assert.equal(f.calls.filter(args=>args.includes("--retry-request")).length,1);
  assert.equal((await f.call("advance_item",noWake)).state,"next_check_scheduled");
  f.item.links=[{kind:"dispatch",ref:"original",state:"completed",settledAt:originalTime+20_000,
    report:{body:"A report completed before the upgrade."}}];
  f.loseDelivery=false;
  t.mock.timers.tick(31_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,1);

  f.item.links.push({kind:"dispatch",ref:"newer",state:"completed",settledAt:Date.now(),
    report:{body:"A distinct report completed after the upgrade."}});
  t.mock.timers.tick(31_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
});

test("Specialist completions with no actual report or a closed or changed Item do not start recovery",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  await f.call("advance_item",noWake);
  await f.reconcile();
  await f.call("advance_item",noWake);
  t.mock.timers.tick(31_000);
  f.item.links=[{kind:"dispatch",ref:"original",latest:"result-2",state:"completed",settledAt:Date.now()}];
  f.restart();
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  f.item.links[0].report={body:"New evidence"};
  for (const status of ["needs_you","done","canceled"]) {
    f.item.status=status;
    f.restart();
    await f.reconcile();
    assert.equal(f.deliveries.length,1);
  }
  f.item.status="planned";
  f.item.version++;
  f.restart();
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
});

test("WAIT-03/04: an active same-item wake resumes only once for the correlated event",async t => {
  const f=fixture(t);
  assert.equal((await f.call("advance_item",{...noWake,wakeId})).reason,"wake_not_linked");
  f.link();
  assert.equal((await f.call("advance_item",{...noWake,wakeId})).state,"waiting");
  assert.match(f.writes[0].body,/Production deploy/);
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version})).reason,"existing_wait");
  const write=f.calls.find(args=>args[2]==="set");
  assert.equal(write[write.indexOf("--wake-id")+1],wakeId);
  const resume=() => f.call("resume_item_wait",{itemNumber,expectedVersion:f.item.version});
  const event={kind:"wait_ended",data:{id:wakeId,chatId,runId:"run_deploy",
    ending:{kind:"event",at:Date.now(),event:{source:"github",event:"workflow_run.completed"}}}};
  f.events.push({...event,data:{...event.data,id:"another-item-event"}});
  assert.equal((await resume()).reason,"no_matching_wake");
  f.events.push({...event,data:{...event.data,ending:{kind:"cancelled",at:Date.now()}}});
  assert.equal((await resume()).reason,"no_matching_wake");
  f.events.push(event);
  const duplicate=await Promise.all([resume(),resume()]);
  assert.equal(duplicate.filter(value=>value.state==="resumed").length,1);
  assert.equal(f.writes.length,2);
  assert.equal(f.item.status,"in_progress");
  assert.equal((await resume()).reason,"no_managed_wait");
});

test("WAIT-03: the original event's live run can resume before Orca records wait_ended",async t => {
  const f=fixture(t);
  f.link();
  f.automation.once={};
  f.automation.createdAt=Date.now();
  assert.equal((await f.call("advance_item",{...noWake,wakeId})).state,"waiting");
  const run={id:"run_live_deploy",automationId:wakeId,trigger:"event",status:"dispatched",
    chatSessionId:chatId,event:{occurredAt:f.item.wait.at}};
  f.runs=[{...run,chatSessionId:"another-chat"},{...run,trigger:"manual"},
    {...run,event:{occurredAt:f.item.wait.at-1}}];
  const resume=() => f.call("resume_item_wait",{itemNumber,expectedVersion:f.item.version});
  assert.equal((await resume()).reason,"no_matching_wake");
  f.runs.push(run);
  assert.equal((await resume()).runId,run.id);
  assert.equal(f.item.status,"in_progress");
});

test("WAIT-04/06: closed, wrong-chat, unknown and raced wake claims do not change the Item",async t => {
  const f=fixture(t);
  f.link();
  const request=() => f.call("advance_item",{...noWake,wakeId});
  f.automation.enabled=false;
  assert.equal((await request()).reason,"wake_inactive");
  f.automation.enabled=true;
  f.automation.bot.chat.sessionId="different-secretary-chat";
  assert.equal((await request()).reason,"wake_wrong_route");
  f.automation.bot.chat.sessionId=chatId;
  f.runs=[{automationId:wakeId,status:"completed",trigger:"event"}];
  assert.equal((await request()).reason,"wake_already_claimed");
  f.runs=[];
  f.readError=true;
  assert.equal((await request()).reason,"wake_lookup_failed");
  f.readError=false;
  f.beforeWrite=item=>{ item.version++; item.status="needs_you"; };
  const raced=await request();
  assert.deepEqual(raced,{state:"rejected",reason:"item_changed",itemNumber,version:9,itemStatus:"needs_you"});
  assert.equal((await request()).reason,"item_changed");
  assert.deepEqual(f.writes,[]);
});

test("Formal Item freezes four new goals at intake, then completes once all four reports are verified",async t => {
  const f=fixture(t);
  const key={itemNumber,expectedVersion:8};
  const goalIds=["results","diagnosis","fix","confirmation"];
  const goals=goalIds.map(id=>target(id));
  const bind=(entries=goals, item=key)=>f.call("bind_formal_item",{...item,goals:entries});
  const complete=(expectedVersion=f.item.version)=>f.call("complete_formal_item",{itemNumber,expectedVersion});
  assert.equal((await complete()).reason,"formal_binding_missing");
  assert.equal((await bind(goals,{...key,expectedVersion:7})).reason,"item_changed");
  await assert.rejects(bind([target("duplicate"),target("duplicate","ui_ux_pm")]),/distinct formal goal IDs/);
  await assert.rejects(bind([target("invalid","ot")]),/responsible PM roles/);
  const prior={goalId:"past-work",revision:1,objective:"Already registered outside this Item",requiredTestIds:["bytes"]};
  await f.call("register_goal",prior);
  assert.equal((await bind([target(prior.goalId),...goals])).reason,"formal_goal_already_used");
  f.item.chat.id="unrelated-secretary-chat";
  await assert.rejects(bind(),/outside the authenticated secretary chat/);
  f.item.chat.id=chatId;
  assert.deepEqual(await bind(),{state:"bound",itemNumber,version:8,goals:[...goalIds].sort().map(id=>target(id))});
  assert.equal((await bind([...goals].reverse())).state,"bound");
  assert.equal((await bind(goals.slice(0,3))).reason,"formal_binding_changed");
  assert.equal((await bind([target(goalIds[0],"ui_ux_pm","other-project"),...goals.slice(1)])).reason,"formal_binding_changed");
  f.items.push({...structuredClone(f.item),uid:"synthetic-other-item",number:itemNumber+1});
  assert.equal((await bind([goals[0]],{...key,itemNumber:itemNumber+1})).reason,"formal_goal_already_used");
  await assert.rejects(f.call("register_goal",{...prior,goalId:goalIds[0]}),/authenticated Item chat/);
  await assert.rejects(f.call("submit",{...prior,goalId:goalIds[0],files:[{path:"proof.txt",base64:"b2s="}]}),/authenticated Item chat/);

  for (const goal of goalIds.slice(0,3)) await f.establishGoal(goal);
  assert.deepEqual(await complete(),{state:"blocked",reason:"formal_goals_incomplete",itemNumber,version:8,
    missing:[{...goals[3],reason:"goal_unregistered"}]});
  assert.deepEqual(f.writes,[]);
  const finalGoal=await f.establishGoal(goalIds[3]);
  f.item.links.push({kind:"dispatch",state:"working",ref:"still-active"});
  assert.equal((await complete()).reason,"active_worker");
  f.item.links.length=0;
  f.beforeWrite=async ()=>{
    await assert.rejects(f.call("register_chat_goal",{...finalGoal,revision:2,chatId}),/native Item completion is being verified/);
    assert.throws(()=>f.revoke(finalGoal.goalId,1),/native Item completion is being verified/);
  };
  const results=await Promise.all([complete(8),complete(8)]);
  const verified=results.find(result=>result.state==="completed");
  assert.ok(results.every(result=>result.state==="completed" || result.reason==="item_changed"));
  assert.deepEqual(verified.goals.map(goal=>goal.goalId),[...goalIds].sort());
  assert.deepEqual(f.writes.map(write=>write.status),["done"]);
  assert.match(f.writes[0].body,/^Agent-One 공식 완료 [a-f0-9]{64}$/u);
  f.restart();
  assert.deepEqual(await complete(),verified);
  assert.equal(f.writes.length,1);
});

test("A ready formal completion supersedes an unsent specialist recovery for the same Item",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  assert.equal((await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target("finish-ready")]})).state,"bound");
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  await f.reconcile();
  assert.equal((await f.call("advance_item",noWake)).state,"next_check_scheduled");
  await f.establishGoal("finish-ready");
  t.mock.timers.tick(31_000);
  f.item.links=[{kind:"dispatch",ref:"specialist",state:"completed",settledAt:Date.now(),report:{body:"Finished."}}];
  f.restart();
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
  assert.match(f.deliveries[1].text,/complete_formal_item/);
});

test("Formal Item checks the latest unrevoked candidate, same-chat report, and recorded PM and OT proof",async t => {
  const f=fixture(t);
  const key={itemNumber,expectedVersion:8};
  const goalIds=["missing-proof","missing-report","wrong-report-route","revoked","revised","wrong-pm","wrong-project"];
  assert.equal((await f.call("bind_formal_item",{...key,goals:goalIds.map(id=>target(id))})).state,"bound");
  await f.establishGoal("missing-proof",{formal:false});
  await f.establishGoal("missing-report",{verifiedReport:false});
  await f.establishGoal("wrong-report-route",{reportChat:"unrelated-secretary-chat"});
  await f.establishGoal("wrong-pm",{pmRole:"ui_ux_pm"});
  await f.establishGoal("wrong-project",{projectRef:"different-project"});
  await f.establishGoal("revoked");
  f.revoke("revoked",1);
  const revised=await f.establishGoal("revised");
  const next={...revised,revision:2};
  const {revisionProposal}=await f.call("goal_status",{goalId:revised.goalId,proposedRevision:next});
  f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:revisionProposal.confirmation}});
  await f.call("register_chat_goal",{...next,chatId,approvalEventId:"e8"});
  const result=await f.call("complete_formal_item",key);
  assert.deepEqual(result.missing,[
    {...target("missing-proof"),revision:1,reason:"formal_role_proof_missing"},
    {...target("missing-report"),revision:1,reason:"official_report_unverified"},
    {...target("revised"),revision:2,reason:"candidate_archive_unverified"},
    {...target("revoked"),revision:1,reason:"candidate_archive_unverified"},
    {...target("wrong-pm"),revision:1,observedPMRole:"ui_ux_pm",reason:"formal_pm_mismatch"},
    {...target("wrong-project"),revision:1,reason:"formal_project_mismatch"},
    {...target("wrong-report-route"),revision:1,reason:"official_report_unverified"},
  ]);
  assert.deepEqual(f.writes,[]);
});

test("Only an operator-approved existing Item can close without a formal binding",async t => {
  const approval={itemUid:"synthetic-item",itemNumber,version:8,botId,chatId};
  const key={itemNumber,expectedVersion:8};
  for (const entry of [undefined,{...approval,version:7},{...approval,chatId:"other-secretary-chat"}]) {
    const f=fixture(t,entry ? [entry] : undefined);
    assert.equal((await f.call("complete_existing_item",{...key,approval})).reason,"legacy_completion_not_approved");
    assert.deepEqual(f.writes,[]);
  }

  const formal=fixture(t,[approval]);
  assert.equal((await formal.call("bind_formal_item",{...key,goals:[target("formal-project")]})).state,"bound");
  assert.equal((await formal.call("complete_existing_item",key)).reason,"formal_binding_exists");
  assert.deepEqual(formal.writes,[]);

  const existing=fixture(t,[approval]);
  const prior={goalId:"in-flight",revision:1,objective:"A registered pre-upgrade goal",requiredTestIds:["bytes"]};
  await existing.call("register_chat_goal",{...prior,chatId});
  assert.equal((await existing.call("bind_formal_item",{...key,goals:[target(prior.goalId)]})).reason,"formal_goal_already_used");
  existing.beforeWrite=async()=>{
    const raced=await existing.call("bind_formal_item",{...key,goals:[target("new-formal-goal")]});
    assert.equal(raced.reason,"legacy_completion_pending");
  };
  existing.loseWrite=true;
  existing.historyUnavailable=true;
  assert.equal((await existing.call("complete_existing_item",key)).reason,"legacy_completion_unverified");
  assert.equal(existing.item.status,"done");
  assert.equal(existing.writes.length,1);
  existing.restart();
  existing.historyUnavailable=false;
  const completed=await existing.call("complete_existing_item",{...key,expectedVersion:existing.item.version});
  assert.equal(completed.state,"completed");
  assert.equal(completed.eventId,existing.item.lastEventId);
  assert.equal(existing.writes.length,1);
});

test("The owner's own close answer on the Item closes an existing Item, and only as the owner's latest action",async t => {
  const owner=(id,text,answers="e1")=>({id,kind:"commented",actor:{kind:"owner"},data:{text,answers},at:Date.now()});
  const answered=id=>({id,kind:"status",actor:{kind:"owner"},data:{from:"needs_you",to:"in_progress",cause:"answer"},at:Date.now()});
  const bot=(id,text,ask)=>({id,kind:"commented",actor:{kind:"bot",botId,chatId},data:{text,...(ask && {ask:{questions:[{prompt:text}]}})},at:Date.now()});
  const question=bot("e1","이 Item을 완료로 닫을까요?",true);
  const both={...bot("e1","두 가지를 여쭙니다."),data:{text:"두 가지를 여쭙니다.",ask:{questions:[{prompt:"배포할까요?",options:[{label:"보류"},{label:"배포"}]},{prompt:"이 Item을 완료로 닫을까요?",options:[{label:"닫기"},{label:"열어 두기"}]}]}}};
  for (const [events,closes] of [
    [[question,owner("e2","닫기"),answered("e3"),bot("e4","확인했습니다.")],true],
    [[question,owner("e2","닫기 "),answered("e3"),owner("e4","열어 두기")],false],
    [[question,owner("e2","닫기",null)],false],
    [[bot("e1","메모"),owner("e2","닫기")],false],
    [[question,bot("e2","닫기")],false],
    [[question,owner("e2","닫기는 나중에"),answered("e3")],false],
    // 여러 질문에 한 번에 답하면 Orca는 줄마다 "질문 → 답"을 적는다(Item 184).
    [[both,owner("e2","배포할까요? → 보류\n이 Item을 완료로 닫을까요? → 닫기"),answered("e3")],true],
    [[both,owner("e2","배포할까요? → 닫기\n이 Item을 완료로 닫을까요? → 열어 두기"),answered("e3")],false],
    [[both,owner("e2","묻지 않은 질문? → 닫기"),answered("e3")],false],
  ]) {
    const f=fixture(t);
    f.events.push(...events);
    const result=await f.call("complete_existing_item",{itemNumber,expectedVersion:8});
    assert.equal(closes ? result.state : result.reason,closes ? "completed" : "legacy_completion_not_approved");
    assert.equal(f.writes.length,closes ? 1 : 0);
  }
});

// 대부분 추천대로 닫히므로 비서가 완료 기준을 확인한 근거로 직접 닫고, 소유자는 필요하면 다시 연다.
test("The secretary closes an existing Item on its own checked basis without asking the owner",async t => {
  const basis="완료 기준 3개를 확인함: PR 12 병합, 운영 헬스 정상, 남은 일은 Item 31로 옮김";
  const f=fixture(t);
  const result=await f.call("complete_existing_item",{itemNumber,expectedVersion:8,basis});
  assert.equal(result.state,"completed");
  assert.equal(f.item.status,"done");
  assert.equal(f.writes.length,1);
  assert.match(f.writes[0].body,/^Agent-One 기존 Item 완료 .+ · 비서가 완료 기준을 확인해 닫음 · 근거: 완료 기준 3개를 확인함/u);
  // 같은 판본을 다시 불러도 한 번만 닫는다.
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version,basis})).state,"completed");
  assert.equal(f.writes.length,1);
});

test("Closing an existing Item removes the assignments it still had waiting for a slot",async t => {
  const f=fixture(t);
  assert.equal((await f.call("register_chat_goal",{goalId:"held-goal",revision:1,objective:"Review the model",requiredTestIds:["proof"],chatId,itemNumber})).state,"registered");
  using db=f.openDatabase();
  const wait=db.prepare(`INSERT INTO runtime_capacity_wait(scope,goal,revision,assignment,chat,tier,requested_at)
    SELECT scope,?,1,'held-1',?,'standard',1 FROM runtime_origin LIMIT 1`);
  wait.run("held-goal",chatId);
  wait.run("other-goal",chatId);
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:8,basis:"완료 기준을 확인함"})).state,"completed");
  assert.deepEqual(db.prepare("SELECT goal FROM runtime_capacity_wait").all().map(row=>row.goal),["other-goal"]);
});

test("The secretary's own close stops at an owner's keep-open answer, an open question, unfinished work or an empty basis",async t => {
  const basis="완료 기준을 확인함";
  const ask={id:"e1",kind:"commented",actor:{kind:"bot",botId,chatId},
    data:{text:"닫을까요?",ask:{questions:[{prompt:"닫을까요?",options:[{label:"닫기"},{label:"열어 두기"}]}]}},at:Date.now()};
  const kept=fixture(t);
  kept.events.push(ask,{id:"e2",kind:"commented",actor:{kind:"owner"},data:{text:"열어 두기",answers:"e1"},at:Date.now()});
  assert.equal((await kept.call("complete_existing_item",{itemNumber,expectedVersion:8,basis})).reason,"owner_kept_open");
  assert.deepEqual(kept.writes,[]);
  // "열어 두기" 뒤에 다른 댓글을 남겨도 열어 두라는 답은 그대로다.
  const keptThenNote=fixture(t);
  keptThenNote.events.push(ask,{id:"e2",kind:"commented",actor:{kind:"owner"},data:{text:"열어 두기",answers:"e1"},at:Date.now()},
    {id:"e3",kind:"commented",actor:{kind:"owner"},data:{text:"참고 자료를 붙입니다"},at:Date.now()});
  assert.equal((await keptThenNote.call("complete_existing_item",{itemNumber,expectedVersion:8,basis})).reason,"owner_kept_open");
  assert.deepEqual(keptThenNote.writes,[]);
  // 열어 두라고 한 뒤 다시 닫기로 답했으면 닫는다.
  const reopenedThenClosed=fixture(t);
  reopenedThenClosed.events.push(ask,{id:"e2",kind:"commented",actor:{kind:"owner"},data:{text:"열어 두기",answers:"e1"},at:Date.now()},
    {...ask,id:"e3"},{id:"e4",kind:"commented",actor:{kind:"owner"},data:{text:"닫기",answers:"e3"},at:Date.now()},
    {id:"e5",kind:"commented",actor:{kind:"owner"},data:{text:"고마워요"},at:Date.now()});
  assert.equal((await reopenedThenClosed.call("complete_existing_item",{itemNumber,expectedVersion:8,basis})).state,"completed");

  const open=fixture(t);
  open.item.question={eventId:"e8",decisions:[{question:"이 화면 배치로 할까요?",replies:[{label:"A"},{label:"B"}]}]};
  assert.equal((await open.call("complete_existing_item",{itemNumber,expectedVersion:8,basis})).reason,"owner_question_open");
  assert.deepEqual(open.writes,[]);

  const busy=fixture(t);
  busy.item.links.push({kind:"dispatch",state:"working",ref:"still-active"});
  assert.equal((await busy.call("complete_existing_item",{itemNumber,expectedVersion:8,basis})).reason,"active_worker");
  assert.deepEqual(busy.writes,[]);

  const goalId="basis-close-goal";
  const pending=fixture(t);
  assert.equal((await pending.call("register_chat_goal",{goalId,revision:1,objective:"Review",requiredTestIds:["proof"],chatId,itemNumber})).state,"registered");
  const sent=await pending.call("assign_role",{goalId,revision:1,role:"software_pm",assignmentId:"review-1",skill:"tdd",criteria:["proof"],instructions:"Review"});
  assert.ok(["sent","waiting"].includes(sent.state),JSON.stringify(sent));
  const handoff=pending.handoff();
  pending.trace=[{role:"user",text:handoff.subject+"\n"+handoff.body}];
  pending.chatStates={[workerChat]:"working"};
  const refused=await pending.call("complete_existing_item",{itemNumber,expectedVersion:8,basis});
  assert.equal(refused.reason,"active_worker");
  assert.match(refused.next,/review-1/u);
  assert.deepEqual(pending.writes,[]);

  // 위키 정리만 남았으면 닫을 수 있다(Item 194).
  const wiki=fixture(t,undefined,"wiki");
  await wiki.call("register_chat_goal",{goalId,revision:1,objective:"Review",requiredTestIds:["proof"],chatId,itemNumber});
  const curated=await wiki.call("assign_role",{goalId,revision:1,role:"wiki",assignmentId:"wiki-promote-r1",skill:"obsidian-markdown",instructions:"PROMOTE"});
  assert.ok(["sent","waiting"].includes(curated.state),JSON.stringify(curated));
  assert.equal((await wiki.call("complete_existing_item",{itemNumber,expectedVersion:8,basis})).state,"completed");

  const empty=fixture(t);
  await assert.rejects(empty.call("complete_existing_item",{itemNumber,expectedVersion:8,basis:"  "}),/basis/u);
  assert.deepEqual(empty.writes,[]);
});

// 비서가 스스로 닫을 때는 이 Item에서 끝난 담당 작업이나 성공한 배포를 근거로 들어야 하고, Agent-One이 그 기록을 대조한다.
test("The secretary's own close cites finished work or a succeeded deployment that Agent-One can verify",async t => {
  const basis="개발 PM이 PR을 병합했고 배포가 성공함";
  const f=fixture(t);
  f.item.links.push({kind:"dispatch",state:"completed",ref:"done-work-1"},{kind:"dispatch",state:"failed",ref:"failed-work"});
  const missing=await f.call("complete_existing_item",{itemNumber,expectedVersion:8,basis});
  assert.equal(missing.reason,"evidence_required");
  assert.deepEqual(missing.finishedWork,["done-work-1"]);
  for (const ref of ["failed-work","made-up"]) {
    const wrong=await f.call("complete_existing_item",{itemNumber,expectedVersion:8,basis,evidence:[ref]});
    assert.equal(wrong.reason,"evidence_unverified");
    assert.equal(wrong.ref,ref);
  }
  await assert.rejects(f.call("complete_existing_item",{itemNumber,expectedVersion:8,evidence:["done-work-1"]}),/goes with basis/u);
  assert.deepEqual(f.writes,[]);

  {
    using db=f.openDatabase();
    const row=(request,state)=>db.prepare(`INSERT INTO runtime_nas_request(scope,project,item,item_uid,chat,bot,candidate,request_id,baseline,last_state)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(JSON.stringify(["owner","project","library"]),"v3",itemNumber,f.item.uid,chatId,botId,request,request,"{}",state);
    row("deploy-failed","failed");
  }
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:8,basis,evidence:["done-work-1"]})).reason,"evidence_required");
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:8,basis,evidence:["done-work-1","deploy-failed"]})).reason,"evidence_unverified");
  {
    using db=f.openDatabase();
    db.prepare("UPDATE runtime_nas_request SET last_state='succeeded' WHERE request_id='deploy-failed'").run();
  }
  assert.deepEqual(f.writes,[]);
  const done=await f.call("complete_existing_item",{itemNumber,expectedVersion:8,basis,evidence:["done-work-1","deploy-failed"]});
  assert.equal(done.state,"completed");
  assert.equal(f.writes.length,1);
  using digest=f.openDatabase();
  assert.deepEqual({...digest.prepare("SELECT item,kind,text FROM runtime_self_decision").get()},{item:itemNumber,kind:"close",text:basis});
});

// 기록을 읽지 못한 것을 "승인 없음"으로 알리면 비서가 소유자에게 닫기를 다시 묻는다(Item 184).
test("An unreadable Item history during an owner close is reported as a read failure, not a missing approval",async t => {
  const f=fixture(t);
  f.events.push({id:"e1",kind:"commented",actor:{kind:"bot",botId,chatId},data:{text:"닫을까요?",ask:{questions:[{prompt:"닫을까요?"}]}},at:Date.now()},
    {id:"e2",kind:"commented",actor:{kind:"owner"},data:{text:"닫기",answers:"e1"},at:Date.now()});
  let shows=0;
  f.beforeShow=()=>{ if (++shows===2) throw Error("Orca timed out"); };
  const unreadable=await f.call("complete_existing_item",{itemNumber,expectedVersion:8});
  assert.equal(unreadable.reason,"owner_answer_unreadable");
  assert.equal(f.writes.length,0);
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:8})).state,"completed");
});

// Orca가 15초 안에 답하지 않으면 거절 문구 없이 MCP 오류로 끝나 비서가 이유를 알 수 없었다(이슈 242).
test("A timed-out first Item read is rejected as item_unreadable before any write, and the same call works again",async t => {
  const timeout=()=>{ throw Error("Orca request timed out"); };
  const f=fixture(t);
  f.events.push({id:"e1",kind:"commented",actor:{kind:"bot",botId,chatId},data:{text:"닫을까요?",ask:{questions:[{prompt:"닫을까요?"}]}},at:Date.now()},
    {id:"e2",kind:"commented",actor:{kind:"owner"},data:{text:"닫기",answers:"e1"},at:Date.now()});
  f.beforeShow=()=>{ f.beforeShow=undefined; timeout(); };
  const closed=await f.call("complete_existing_item",{itemNumber,expectedVersion:8});
  assert.equal(closed.state,"rejected");
  assert.equal(closed.reason,"item_unreadable");
  assert.match(closed.detail,/expectedVersion/u);
  assert.deepEqual(f.writes,[]);
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:8})).state,"completed");
  const done=strandedItem(t);
  done.beforeShow=()=>{ done.beforeShow=undefined; timeout(); };
  const moved=await done.call("transfer_item_chat",{itemNumber,expectedVersion:8});
  assert.equal(moved.state,"rejected");
  assert.equal(moved.reason,"item_unreadable");
  assert.deepEqual(done.writes,[]);
  assert.equal((await done.call("transfer_item_chat",{itemNumber,expectedVersion:8})).state,"transferred");
});

test("Formal Item reconciles the exact lost completion receipt and rejects outside done transitions",async t => {
  for (const source of ["outside","lost","wrong actor"]) await t.test(source,async t=>{
    const f=fixture(t);
    const complete=()=>f.call("complete_formal_item",{itemNumber,expectedVersion:f.item.version});
    await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target("goal")]});
    await f.establishGoal("goal");
    if (source!=="outside") {
      f.loseWrite=true;
      f.historyUnavailable=true;
      assert.equal((await complete()).reason,"formal_completion_unverified");
      f.historyUnavailable=false;
      if (source==="wrong actor") f.events.at(-1).actor={kind:"owner"};
    } else {
      Object.assign(f.item,{status:"done",version:9,lastEventId:"e9"});
    }
    f.restart();
    const result=await complete();
    if (source==="lost") {
      assert.equal(result.state,"completed");
      assert.equal(result.eventId,f.item.lastEventId);
    } else {
      assert.equal(result.reason,"formal_completion_unverified");
    }
    assert.equal(f.writes.length,source==="outside"?0:1);
  });
});

test("The viewer discovers a stranded registered Item without any blocker row and claims it once",async t => {
  const f=fixture(t);
  await f.call("register_chat_goal",{goalId:"old-item",revision:1,objective:"Recover existing work",requiredTestIds:["proof"],chatId});
  f.item.updatedAt=Date.now()-300_000;
  f.secretaryState="done";
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  assert.match(f.deliveries[0].text,/e8/);
  f.restart();
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
});

test("Discovery preserves owner decisions, unused plans, live turns and work that restarts before admission",async t => {
  for (const change of [
    f=>{f.item.status="needs_you";},
    f=>{f.item.status="planned";},
    f=>{f.item.wait={text:"External event"};},
    f=>{f.item.links=[{kind:"dispatch",state:"working"}];},
    f=>{f.secretaryState="working";},
    f=>{f.beforeRecovery=()=>{f.secretaryState="working";};},
  ]) {
    const f=fixture(t);
    await f.call("register_chat_goal",{goalId:"old-item",revision:1,objective:"Recover existing work",requiredTestIds:["proof"],chatId});
    f.item.updatedAt=Date.now()-300_000;
    f.secretaryState="done";
    change(f);
    await f.reconcile();
    assert.equal(f.deliveries.length,0);
  }
});

test("A confirmed failed receipt investigation is reassigned while the original uncertain operation stays untouched",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  await f.call("advance_item",{...noWake,failedFollowupId:"protected-operation"});
  f.secretaryState="done";
  f.recoveryOutcome=index=>index===0 ? {status:"unproven"} : {status:"done",outcome:"failure"};
  await f.reconcile();
  t.mock.timers.tick(300_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
  t.mock.timers.tick(30_000);
  await f.reconcile();
  t.mock.timers.tick(30_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,3);
  assert.ok(f.deliveries[2].text.includes(f.deliveries[0].requestId));
  assert.ok(f.deliveries[2].text.includes(f.deliveries[1].requestId));
  assert.match(f.deliveries[2].text,/재발송은 금지/);
});

test("external hold: an unrelated specialist completion does not reopen a confirmed external hold",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  f.turn="done";
  const externalBlock={evidenceId:"e8",owner:"Release owner"};
  f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:ownerConfirmation(f.item,externalBlock.owner)}});
  const result=await f.call("advance_item",{...noWake,externalBlock});
  assert.equal(result.state,"blocked_no_wake");
  assertParked(f.item);
  t.mock.timers.tick(31_000);
  f.item.links=[{kind:"dispatch",ref:"another-check",latest:"report-2",state:"completed",settledAt:Date.now(),
    report:{body:"A separate verification is finished; registration is still refused."}}];
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  assert.deepEqual((await f.call("item_progress",{itemNumber})).externalBlock,externalBlock);
});

test("external hold: a legitimate linked active wake excludes external planned transition",async t=>{
  const f=fixture(t);
  f.link();
  f.item.links[0].active=true;
  f.turn="done";
  const externalBlock={evidenceId:"e8",owner:"Release owner"};
  f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:ownerConfirmation(f.item,externalBlock.owner)}});
  assert.equal((await f.call("advance_item",{...noWake,externalBlock})).reason,"invalid_external_block");
  assert.equal(f.item.status,"in_progress");
  assert.equal(f.writes.length,0);
  f.item.links[0].active=false;
  const parked=await f.call("advance_item",{...noWake,externalBlock});
  assert.equal(parked.state,"blocked_no_wake");
  assertParked(f.item);
});

test("Stop applies a verified owner hold after the requesting turn without another handoff",async t=>{
  const f=fixture(t),externalBlock={evidenceId:"e8",owner:"Release owner"};
  f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:ownerConfirmation(f.item,externalBlock.owner)}});
  f.turn="working";
  assert.equal((await f.call("advance_item",{...noWake,externalBlock})).state,"external_block_pending");
  assert.equal(f.item.status,"in_progress");
  f.restart();
  let shows=0;
  f.beforeShow=()=>{if (++shows===3) throw Error("Temporary history read failure");};
  await f.finishTurn();
  assert.equal(f.item.status,"in_progress");
  assert.deepEqual(f.writes,[]);
  f.beforeShow=undefined;
  await f.finishTurn();
  assertParked(f.item);
  assert.deepEqual((await f.call("item_progress",{itemNumber})).externalBlock,externalBlock);
});

test("external holds reject unrelated evidence, active turns, open owner decisions and pending waits",async t=>{
  const f=fixture(t), externalBlock={evidenceId:"e8",owner:"Release owner"};
  const request={...noWake,externalBlock};
  f.turn="done";
  assert.equal((await f.call("advance_item",request)).reason,"external_block_unverified");
  const event={id:"e8",kind:"commented",actor:{kind:"bot"},data:{text:ownerConfirmation(f.item,externalBlock.owner)}};
  f.events.push(event);
  assert.equal((await f.call("advance_item",request)).reason,"external_block_unverified");
  event.actor.kind="owner";
  assert.equal((await f.call("advance_item",{...request,prerequisite:"another request"})).reason,"external_block_unverified");
  f.turn="working";
  assert.equal((await f.call("advance_item",request)).state,"external_block_pending");
  assert.equal(f.item.status,"in_progress");
  f.turn="done";
  f.item.question={decisions:[{question:"Owner decision?"}]};
  assert.equal((await f.call("advance_item",request)).reason,"item_state_changed");
  f.item.question=null;
  f.item.wait={text:"confirmed pending NAS"};
  assert.equal((await f.call("advance_item",request)).reason,"external_block_unverified");
  assert.equal(f.item.status,"in_progress");
  assert.deepEqual(f.writes,[]);
});


test("neutral owner prose containing every field does not confirm an external block",async t=>{
  const f=fixture(t), externalBlock={evidenceId:"e8",owner:"Release team"};
  const request={...noWake,missing:"Export permission",prerequisite:"Registrar receipt",externalBlock};
  f.turn="done";
  f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},
    data:{text:"No block; all were provided: Release team / Export permission / Registrar receipt"}});
  assert.equal((await f.call("advance_item",request)).reason,"external_block_unverified");
  f.events[0].data.text=ownerConfirmation({uid:"different-item"},externalBlock.owner,request);
  assert.equal((await f.call("advance_item",request)).reason,"external_block_unverified");
  assert.equal(f.item.status,"in_progress");
  assert.deepEqual(f.writes,[]);
});

test("a newer owner release invalidates the earlier explicit external hold",async t=>{
  const f=fixture(t), externalBlock={evidenceId:"e7",owner:"Release team"};
  f.turn="done";
  f.events.push({id:"e7",kind:"commented",actor:{kind:"owner"},data:{text:ownerConfirmation(f.item,externalBlock.owner)}},
    {id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:"All evidence received. Proceed."}});
  assert.equal((await f.call("advance_item",{...noWake,externalBlock})).reason,"external_block_unverified");
  assert.equal(f.item.status,"in_progress");
  assert.deepEqual(f.writes,[]);
});

test("A goal revision needs the latest exact owner approval in the original bound Item",async t=>{
  const f=fixture(t);
  const goal={goalId:"approval-fixture",revision:1,objective:"Save a draft",requiredTestIds:["save"]};
  const next={...goal,revision:2,objective:"Save and reopen a draft",requiredTestIds:["save","reopen"]};
  const files=[{path:"result.txt",base64:"b2s="}];
  const proposal=async()=> (await f.call("goal_status",{goalId:goal.goalId,proposedRevision:next})).revisionProposal;
  const apply=(fields={})=>f.call("register_chat_goal",{...next,chatId,approvalEventId:"e8",...fields});
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goal.goalId)]});
  await f.call("register_chat_goal",{...goal,chatId});
  const original=await f.call("submit",{...goal,files});
  await f.call("evidence",{...original.candidate,id:"first-save",testId:"save",expected:"ok",observed:"ok",sourceRef:"result.txt",verdict:"PASS"});
  const review=await proposal();
  assert.equal(review.previous.objective,goal.objective);
  assert.deepEqual(review.proposed.requiredTestIds,next.requiredTestIds);
  assert.equal((await proposal()).digest,review.digest);
  await assert.rejects(f.call("register_chat_goal",{...next,chatId}),/verified owner approval/);
  await assert.rejects(f.call("register_goal",next));
  await assert.rejects(f.call("submit",{...next,files}));
  await assert.rejects(apply(),/not verified/);
  const event={id:"e8",kind:"commented",actor:{kind:"bot"},data:{text:review.confirmation}};
  f.events.push(event);
  await assert.rejects(apply(),/not verified/);
  event.actor.kind="owner";
  await assert.rejects(apply({requiredTestIds:["save"]}),/not verified/);
  await assert.rejects(apply({objective:"Different objective"}),/not verified/);
  await assert.rejects(apply({chatId:"other-secretary-chat"}),/authenticated secretary chat/);
  f.item.lastEventId="e9";
  f.events.push({id:"e9",kind:"commented",actor:{kind:"owner"},data:{text:"Approval withdrawn"}});
  await assert.rejects(apply(),/not verified/);
  assert.equal((await f.call("goal_status",goal)).goal.revision,1);
  const changedItem={...f.item,uid:"another-item",lastEventId:"e10"};
  f.events.push({...event,id:"e10"});
  f.items[0]=changedItem;
  await assert.rejects(apply({approvalEventId:"e10"}),/not verified/);
  f.items[0]=f.item;
  f.item.version=10; f.item.lastEventId="e10";
  let reads=0;
  f.beforeShow=()=>{
    if (++reads===2) {
      f.item.version=11; f.item.lastEventId="e11";
      f.events.push({id:"e11",kind:"commented",actor:{kind:"owner"},data:{text:"Withdraw approval"}});
    }
  };
  await assert.rejects(apply({approvalEventId:"e10"}),/changed during verification/);
  f.beforeShow=undefined;
  f.item.version=12; f.item.lastEventId="e12";
  f.events.push({...event,id:"e12"});
  const [one,two]=await Promise.all([apply({approvalEventId:"e12"}),apply({approvalEventId:"e12"})]);
  assert.deepEqual(one,two);
  f.restart();
  assert.deepEqual(await apply({approvalEventId:"e12"}),one);
  await assert.rejects(apply({approvalEventId:"e8"}),/receipt/);
  await assert.rejects(apply({approvalEventId:"e12",objective:"Changed afterward"}));
  const newEdition=await f.call("submit",{...next,files});
  const current=await f.call("goal_status",next);
  assert.deepEqual(current.history,[]);
  assert.deepEqual(current.requiredTests.map(test=>test.status),["missing","missing"]);
  assert.equal(newEdition.candidate.revision,2);
  f.revoke(goal.goalId,2);
  await assert.rejects(f.call("goal_status",{goalId:goal.goalId,proposedRevision:{...next,revision:3}}),/revoked/);
  assert.deepEqual(f.writes,[]);
});

test("A goal revision approved from a question card is verified despite Orca's automatic resume",async t=>{
  const f=fixture(t);
  const goal={goalId:"card-approval",revision:1,objective:"Save a draft",requiredTestIds:["save"]};
  const next={...goal,revision:2,objective:"Save only",requiredTestIds:["save"]};
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goal.goalId)]});
  await f.call("register_chat_goal",{...goal,chatId});
  const review=(await f.call("goal_status",{goalId:goal.goalId,proposedRevision:next})).revisionProposal;
  const apply=()=>f.call("register_chat_goal",{...next,chatId,approvalEventId:"e8"});
  f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:review.confirmation,requestId:"r1",answers:"e7"}});
  // 소유자가 직접 한 다른 상태 전환이 뒤따르면 인정하지 않는다.
  f.item.version=9; f.item.lastEventId="e9";
  const resume={id:"e9",kind:"status",actor:{kind:"owner"},data:{from:"needs_you",to:"working",cause:"manual"}};
  f.events.push(resume);
  await assert.rejects(apply(),/not verified/);
  // 답에 따라 Orca가 남긴 소유자 진행 전환만 따라오면 같은 승인이다.
  resume.data.cause="answer";
  assert.equal((await apply()).state,"registered");
  assert.equal((await f.call("goal_status",next)).goal.revision,2);
});

test("An existing unbound goal cannot acquire an approval through another Item",async t=>{
  const f=fixture(t), goal={goalId:"legacy",revision:1,objective:"Keep original",requiredTestIds:["saved"]};
  await f.call("register_goal",goal);
  const next={...goal,revision:2};
  await assert.rejects(f.call("goal_status",{goalId:goal.goalId,proposedRevision:next}),/original bound Item/);
  await assert.rejects(f.call("submit",{...next,files:[{path:"proof.txt",base64:"b2s="}]}),/verified owner approval/);
  assert.equal((await f.call("goal_status",goal)).goal.revision,1);
});

// AO-137-AUTH-01: 원본 비서 대화를 쓸 수 없을 때 같은 소유자의 후속 비서 대화로 정식 결속이 없는 Item을 옮긴다.
const originChat="synthetic-origin-chat";
function strandedItem(t,{chat={id:originChat},chatState="done",closed=true}={}) {
  const f=fixture(t);
  f.item.chat=chat;
  f.chatStates=chatState ? {[originChat]:chatState} : {};
  const actor={kind:"bot",botId,chatId:originChat};
  f.events.push({id:"e1",kind:"commented",actor,data:{text:"이 Item을 완료로 닫을까요?",ask:{questions:[{prompt:"이 Item을 완료로 닫을까요?"}]}},at:Date.now()});
  if (closed) {
    f.events.push({id:"e2",kind:"commented",actor:{kind:"owner"},data:{text:"닫기",answers:"e1"},at:Date.now()});
    f.events.push({id:"e3",kind:"status",actor:{kind:"owner"},data:{from:"needs_you",to:"in_progress",cause:"answer"},at:Date.now()});
  }
  return f;
}

test("AO-137-AUTH-01: a stranded unbound Item moves to the authenticated follow-up chat and then closes through the official API",async t => {
  const f=strandedItem(t);
  const before=structuredClone(f.events);
  await assert.rejects(f.call("item_progress",{itemNumber}),/outside the authenticated secretary chat/);
  await assert.rejects(f.call("complete_existing_item",{itemNumber,expectedVersion:8}),/outside the authenticated secretary chat/);
  assert.deepEqual(f.writes,[]);

  const moved=await f.call("transfer_item_chat",{itemNumber,expectedVersion:8});
  assert.equal(moved.state,"transferred");
  assert.equal(moved.fromChat,originChat);
  assert.equal(moved.toChat,chatId);
  assert.equal(moved.version,f.item.version);
  assert.equal(f.writes.length,1);
  assert.match(f.writes[0].body,/^Agent-One Item 대화 이전 /u);
  assert.ok(f.writes[0].body.includes(originChat) && f.writes[0].body.includes(chatId));
  assert.equal(f.item.status,"in_progress");
  assert.deepEqual(f.events.slice(0,before.length),before);

  assert.equal((await f.call("item_progress",{itemNumber})).itemNumber,itemNumber);
  const done=await f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version});
  assert.equal(done.state,"completed");
  assert.equal(f.item.status,"done");
  // item_progress가 멈춘 Item을 Planned로 두는 기존 동작이 사이에 끼므로 첫 기록과 마지막 기록만 본다.
  assert.equal(f.writes[0].status,"in-progress");
  assert.equal(f.writes.at(-1).status,"done");

  // 같은 이전을 다시 요청해도 기록을 더 쓰지 않는다.
  f.item.status="in_progress";
  f.restart();
  const writesBefore=f.writes.length;
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:f.item.version})).state,"transferred");
  assert.equal(f.writes.length,writesBefore);
  assert.equal((await f.call("item_progress",{itemNumber})).itemNumber,itemNumber);
});

test("AO-137-AUTH-01: the transfer survives a restart but never follows the Item to a third chat",async t => {
  const f=strandedItem(t);
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:8})).state,"transferred");
  f.restart();
  assert.equal((await f.call("item_progress",{itemNumber})).itemNumber,itemNumber);
  f.item.chat={id:"synthetic-third-chat"};
  await assert.rejects(f.call("item_progress",{itemNumber}),/outside the authenticated secretary chat/);
});

test("AO-137-AUTH-01: a gone original chat needs no turn lookup",async t => {
  const f=strandedItem(t,{chat:{id:originChat,gone:true},chatState:null});
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:8})).state,"transferred");
  assert.equal((await f.call("item_progress",{itemNumber})).itemNumber,itemNumber);
});

test("AO-137-AUTH-01: transfer is refused unless the same bot, an idle original chat and the owner's close answer all hold",async t => {
  const cases={
    "another bot owns the Item":[f=>{ f.item.owner={botId:"other-bot"}; f.item.assignee={kind:"bot",botId:"other-bot"}; },"item_bot_mismatch"],
    "another bot is assigned":[f=>{ f.item.assignee={kind:"bot",botId:"other-bot"}; },"item_bot_mismatch"],
    "the assignee is not a bot":[f=>{ f.item.assignee={kind:"owner"}; },"item_bot_mismatch"],
    "the original chat still works":[f=>{ f.chatStates[originChat]="working"; },"origin_chat_active"],
    "the original chat cannot be observed":[f=>{ f.chatStates={}; },"origin_chat_unverified"],
    "no close answer exists":[f=>{ f.events.length=1; },"transfer_not_approved"],
    "the owner reopened it afterwards":[f=>{ f.events.push({id:"e4",kind:"commented",actor:{kind:"owner"},data:{text:"열어 두기",answers:"e1"},at:Date.now()}); },"transfer_not_approved"],
    "another bot asked the question":[f=>{ f.events[0].actor={kind:"bot",botId:"other-bot",chatId:originChat}; },"transfer_not_approved"],
    "another chat asked the question":[f=>{ f.events[0].actor={kind:"bot",botId,chatId:"synthetic-third-chat"}; },"transfer_not_approved"],
    "a worker is still running":[f=>{ f.item.links.push({kind:"dispatch",state:"working",ref:"still-active"}); },"active_worker"],
    "the Item is already done":[f=>{ f.item.status="done"; },"item_state_changed"],
    "the Item moved on":[f=>{ f.item.version=9; f.item.lastEventId="e9"; },"item_changed"],
    "the Item is already in this chat":[f=>{ f.item.chat={id:chatId}; },"chat_unchanged"],
  };
  for (const [name,[mutate,reason]] of Object.entries(cases)) await t.test(name,async t=>{
    const f=strandedItem(t);
    mutate(f);
    const result=await f.call("transfer_item_chat",{itemNumber,expectedVersion:8});
    assert.equal(result.reason,reason);
    assert.deepEqual(f.writes,[]);
    if (reason!=="chat_unchanged") await assert.rejects(f.call("item_progress",{itemNumber}),/outside the authenticated secretary chat/);
  });
});

test("AO-137-AUTH-01: the secretary's checked basis moves a stranded Item without the owner's close answer, unless the owner kept it open",async t => {
  const basis="완료 기준을 확인함: 배포 헬스 정상";
  const f=strandedItem(t,{closed:false});
  f.events.length=0;
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"transfer_not_approved");
  const moved=await f.call("transfer_item_chat",{itemNumber,expectedVersion:8,basis});
  assert.equal(moved.state,"transferred");
  assert.match(f.writes[0].body,/비서가 완료 기준을 확인함/u);
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version,basis})).state,"completed");
  assert.equal(f.item.status,"done");

  const kept=strandedItem(t,{closed:false});
  kept.events.push({id:"e2",kind:"commented",actor:{kind:"owner"},data:{text:"열어 두기",answers:"e1"},at:Date.now()});
  assert.equal((await kept.call("transfer_item_chat",{itemNumber,expectedVersion:8,basis})).reason,"transfer_not_approved");
  assert.deepEqual(kept.writes,[]);
});

test("AO-137-AUTH-01: a formally bound Item is never transferred",async t => {
  const f=fixture(t);
  assert.equal((await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target("bound-goal")]})).state,"bound");
  f.item.chat={id:originChat};
  f.chatStates={[originChat]:"done"};
  const result=await f.call("transfer_item_chat",{itemNumber,expectedVersion:8});
  assert.equal(result.reason,"formal_binding_exists");
  assert.deepEqual(f.writes,[]);
});

test("AO-137-AUTH-01: a lost transfer record writes no authority",async t => {
  const f=strandedItem(t);
  f.beforeWrite=item=>{ item.version++; };
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"item_changed");
  f.beforeWrite=undefined;
  await assert.rejects(f.call("item_progress",{itemNumber}),/outside the authenticated secretary chat/);
});

test("AO-137-AUTH-01: a transfer whose acknowledgment was lost is confirmed from the Item record, not written twice",async t => {
  const f=strandedItem(t);
  f.loseWrite=true;
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"write_unconfirmed");
  f.loseWrite=false;
  assert.equal(f.writes.length,1);
  await assert.rejects(f.call("item_progress",{itemNumber}),/outside the authenticated secretary chat/);
  f.restart();
  const retried=await f.call("transfer_item_chat",{itemNumber,expectedVersion:f.item.version});
  assert.equal(retried.state,"transferred");
  assert.equal(f.writes.length,1);
  assert.equal(f.events.filter(event=>/^Agent-One Item 대화 이전 /u.test(event.data?.text ?? "")).length,1);
  assert.equal((await f.call("item_progress",{itemNumber})).itemNumber,itemNumber);
});

test("AO-137-AUTH-01: a transfer that failed before any write is retried with the same record text",async t => {
  const f=strandedItem(t);
  f.beforeWrite=item=>{ item.version++; };
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"item_changed");
  f.beforeWrite=undefined;
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:f.item.version})).state,"transferred");
  assert.equal(f.writes.length,1);
});

test("AO-137-AUTH-01: a transferred Item uses this chat everywhere and cannot be taken by another chat or formally bound",async t => {
  const f=strandedItem(t,{chat:{id:originChat,gone:true},chatState:null});
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:8})).state,"transferred");
  // 원본 대화가 없어도 진행 확인은 이 대화를 기준으로 하므로 활동 미확인으로 멈추지 않는다.
  assert.equal((await f.call("item_progress",{itemNumber})).state,"in_progress");
  assert.equal((await f.call("bind_formal_item",{itemNumber,expectedVersion:f.item.version,goals:[target("late-goal")]})).reason,"item_transferred");
  {
    using db=f.openDatabase();
    db.prepare("UPDATE runtime_item_chat_transfer SET to_chat='synthetic-second-chat'").run();
  }
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:f.item.version})).reason,"transferred_elsewhere");
  await assert.rejects(f.call("item_progress",{itemNumber}),/outside the authenticated secretary chat/);
});

// 원래 대화가 연속 실패(chat_turn_failed)로 멈췄다고 Agent-One이 기록한 Item은 소유자의 닫기 답 없이도 이 대화로 옮길 수 있다.
// 옮긴 뒤 닫기는 여전히 소유자의 닫기 답이 필요하다.
const failedBlock={state:"blocked_no_wake",externalBlock:{owner:"사용자",reason:"chat_turn_failed"}};
// stopFailingChat이 남기는 기록을 흉내 낸다. details를 주면 같은 판본에 일반 막힘 기록만 남긴다.
function recordBlock(f,{version=8,details}={}) {
  using db=f.openDatabase();
  const scope=JSON.stringify(["owner","project","library"]);
  db.prepare("INSERT OR REPLACE INTO runtime_item_block(scope,item,version,details) VALUES(?,?,?,?)")
    .run(scope,f.item.uid,version,JSON.stringify(details ?? failedBlock));
  if (!details) db.prepare("INSERT OR REPLACE INTO runtime_item_chat_failed(scope,item,version) VALUES(?,?,?)").run(scope,f.item.uid,version);
}

test("a chat that Agent-One recorded as failing lets the Item move without the owner's close answer, but closing still needs that answer",async t => {
  const f=strandedItem(t,{closed:false});
  f.item.status="planned";
  recordBlock(f);
  const moved=await f.call("transfer_item_chat",{itemNumber,expectedVersion:8});
  assert.equal(moved.state,"transferred");
  assert.equal(moved.toChat,chatId);
  assert.match(f.writes[0].body,/^Agent-One Item 대화 이전 .+ · 연속 실패로 이전/u);
  assert.doesNotMatch(f.writes[0].body,/소유자가 닫기로 답함/u);
  // 옮겼어도 소유자의 닫기 답이 없으면 닫지 않는다.
  const refused=await f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version});
  assert.equal(refused.reason,"legacy_completion_not_approved");
  assert.notEqual(f.item.status,"done");
  // 소유자가 닫기로 답하면 닫는다.
  f.events.push({id:"e"+(f.events.length+1),kind:"commented",actor:{kind:"owner"},data:{text:"닫기",answers:"e1"},at:Date.now()});
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version})).state,"completed");
});

test("without a chat_turn_failed record for this exact Item version the transfer still needs the owner's close answer",async t => {
  for (const [label,seed] of [["no record",undefined],["a block record without the runtime's failure record",{details:failedBlock}],
    ["a record for an older version",{version:7}]]) {
    const f=strandedItem(t,{closed:false});
    if (seed) recordBlock(f,seed);
    assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"transfer_not_approved",label);
    assert.deepEqual(f.writes,[],label);
  }
});

test("the failed-chat transfer keeps the other gates: a working original chat or an active worker still refuses it",async t => {
  const working=strandedItem(t,{closed:false,chatState:"working"});
  recordBlock(working);
  assert.equal((await working.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"origin_chat_active");
  const busy=strandedItem(t,{closed:false});
  busy.item.links.push({kind:"dispatch",state:"working",ref:"still-active"});
  recordBlock(busy);
  assert.equal((await busy.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"active_worker");
  assert.deepEqual([...working.writes,...busy.writes],[]);
});

test("list_stuck_item_chats shows only this bot's Items whose chat Agent-One recorded as failing, and changes nothing",async t => {
  const f=strandedItem(t,{closed:false});
  f.item.status="planned";
  f.page=()=>({botId,items:structuredClone(f.items)});
  assert.deepEqual((await f.call("list_stuck_item_chats",{})).items,[]);
  recordBlock(f);
  const listed=await f.call("list_stuck_item_chats",{});
  assert.equal(listed.state,"listed");
  assert.deepEqual(listed.items.map(({itemNumber:number,version,fromChat})=>({number,version,fromChat})),[{number:itemNumber,version:8,fromChat:originChat}]);
  // 이 대화가 이미 맡은 Item과 막힘 기록의 판본이 낡은 Item은 보이지 않는다.
  f.item.chat={id:chatId};
  assert.deepEqual((await f.call("list_stuck_item_chats",{})).items,[]);
  f.item.chat={id:originChat};
  f.item.version=9;
  assert.deepEqual((await f.call("list_stuck_item_chats",{})).items,[]);
  assert.deepEqual(f.writes,[]);
});

test("the failed-chat transfer never moves a formally bound Item or another bot's Item",async t => {
  const bound=fixture(t);
  assert.equal((await bound.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target("bound-goal")]})).state,"bound");
  bound.item.chat={id:originChat};
  bound.chatStates={[originChat]:"done"};
  recordBlock(bound);
  assert.equal((await bound.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"formal_binding_exists");
  const other=strandedItem(t,{closed:false});
  other.item.owner={botId:"another-bot"};
  recordBlock(other);
  assert.equal((await other.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"item_bot_mismatch");
  // 막힘 기록이 Item보다 새 판본이어도 증거로 쓰지 않는다.
  const newer=strandedItem(t,{closed:false});
  recordBlock(newer,{version:9});
  assert.equal((await newer.call("transfer_item_chat",{itemNumber,expectedVersion:8})).reason,"transfer_not_approved");
  assert.deepEqual([...bound.writes,...other.writes,...newer.writes],[]);
});

test("list_stuck_item_chats skips another bot's Items, flags a scan that stopped early, and fails loudly when Orca cannot list",async t => {
  const f=strandedItem(t,{closed:false});
  f.item.status="planned";
  recordBlock(f);
  f.page=()=>({botId,items:structuredClone(f.items)});
  assert.equal((await f.call("list_stuck_item_chats",{})).truncated,undefined);
  f.item.assignee={botId:"another-bot"};
  assert.deepEqual((await f.call("list_stuck_item_chats",{})).items,[]);
  f.item.assignee={botId};
  let calls=0;
  f.page=()=>({botId,items:calls++ ? [] : structuredClone(f.items),nextCursor:"more"});
  const cut=await f.call("list_stuck_item_chats",{});
  assert.equal(cut.truncated,true);
  assert.equal(cut.items.length,1);
  f.page=()=>({botId:"another-bot",items:[]});
  await assert.rejects(f.call("list_stuck_item_chats",{}),/Orca Item list unavailable/);
  assert.deepEqual(f.writes,[]);
});

test("an externalBlock sent through advance_item cannot forge the chat_turn_failed evidence for a transfer",async t => {
  const f=fixture(t);
  f.turn="done";
  const externalBlock={evidenceId:"e8",owner:"Release owner",reason:"chat_turn_failed"};
  f.events.push({id:"e8",kind:"commented",actor:{kind:"owner"},data:{text:ownerConfirmation(f.item,externalBlock.owner)}});
  const parked=await f.call("advance_item",{...noWake,externalBlock});
  assert.equal(parked.state,"blocked_no_wake");
  // 막힘 기록은 위조된 reason을 담고 있어도, Agent-One의 연속 실패 기록은 없으므로 이전을 증거로 인정하지 않는다.
  f.item.chat={id:originChat};
  f.chatStates={[originChat]:"done"};
  const writes=f.writes.length;
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:f.item.version})).reason,"transfer_not_approved");
  assert.equal(f.writes.length,writes);
  f.page=()=>({botId,items:structuredClone(f.items)});
  assert.deepEqual((await f.call("list_stuck_item_chats",{})).items,[]);
});

test("a chat failure record covers only the Item version it was written for",async t => {
  const f=strandedItem(t,{closed:false});
  recordBlock(f);
  f.item.version=9;
  f.item.lastEventId="e9";
  assert.equal((await f.call("transfer_item_chat",{itemNumber,expectedVersion:9})).reason,"transfer_not_approved");
});

// 기능 묶음 여러 개를 담아 배정이 쌓인 Item은 비서가 상태를 볼 때 나누기 안내를 받는다. 작은 Item에는 붙지 않는다.
test("A large Item's progress carries split advice, and a small one does not",async t => {
  const f=fixture(t), goal={goalId:"big-bundle-goal",revision:1,objective:"Ship every remaining feature",requiredTestIds:["proof"],chatId};
  assert.equal((await f.call("register_chat_goal",{...goal,itemNumber})).state,"registered");
  const add=(from,to)=>{
    using db=f.openDatabase();
    const {scope}=db.prepare("SELECT scope FROM runtime_origin WHERE goal=?").get(goal.goalId);
    const insert=db.prepare("INSERT INTO runtime_assignment(scope,goal,revision,assignment,role) VALUES(?,?,1,?,'software_pm')");
    for (let n=from; n<to; n++) insert.run(scope,goal.goalId,"a"+n);
  };
  add(0,25);
  assert.equal((await f.call("item_progress",{itemNumber})).split,undefined);
  f.item.createdAt=Date.now()-4*24*60*60_000;
  const aged=(await f.call("item_progress",{itemNumber})).split;
  assert.deepEqual([aged.assignments,aged.days],[25,4]);
  f.item.createdAt=Date.now();
  add(25,40);
  const big=(await f.call("item_progress",{itemNumber})).split;
  assert.equal(big.assignments,40);
  assert.match(big.next,/작은 수정은 새 Item 하나로 모으고 큰 기능은 따로 새 Item/u);
});

// 비서가 카드 대신 댓글로 확인 값을 적어 물었고 소유자가 Item 댓글로 "승인"이라고만 답한 경우(2026-12-19 Item 180 모양).
test("A plain 승인 comment answering the secretary's written request that carries the confirmation registers the revision",async t=>{
  const f=fixture(t);
  const goal={goalId:"plain-comment",revision:1,objective:"Save a draft",requiredTestIds:["save"]};
  const next={...goal,revision:2,objective:"Save only"};
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goal.goalId)]});
  await f.call("register_chat_goal",{...goal,chatId});
  const {confirmation}=(await f.call("goal_status",{goalId:goal.goalId,proposedRevision:next})).revisionProposal;
  const push=(kind,actor,data)=>{
    const n=Number(f.item.lastEventId.slice(1))+1;
    f.events.push({id:"e"+n,kind,actor,data,at:Date.now()});
    f.item.version+=1; f.item.lastEventId="e"+n;
    return "e"+n;
  };
  const bot={kind:"bot",botId,chatId};
  f.item.status="in_progress";
  const apply=id=>f.call("register_chat_goal",{...next,chatId,approvalEventId:id});
  // 확인 값이 없는 요청 글에 단 승인은 인정하지 않는다.
  push("commented",bot,{text:"범위를 rev2로 바꿔도 될까요?"});
  await assert.rejects(apply(push("commented",{kind:"owner"},{text:"승인",requestId:"r1",plain:true})),/not verified/);
  push("commented",bot,{text:"범위 변경 승인 요청\n범위 변경 확인 값 — "+confirmation});
  push("commented",bot,{text:"차단됨 (blocked_no_wake)"});
  // "보류"는 승인이 아니다.
  await assert.rejects(apply(push("commented",{kind:"owner"},{text:"보류",requestId:"r2",plain:true})),/not verified/);
  push("commented",bot,{text:"다시 여쭙니다\n범위 변경 확인 값 — "+confirmation});
  const id=push("commented",{kind:"owner"},{text:"승인",requestId:"r3",plain:true});
  push("status",bot,{from:"waiting",to:"in_progress"});
  assert.equal((await apply(id)).state,"registered");
  assert.equal((await f.call("goal_status",next)).goal.revision,2);
});

// 남은 일이 다른 Item으로 옮겨진 Item은 막힘 댓글과 1시간 확인을 반복하지 않고, 그 Item이 끝나면 한 번 깨운다(2026-12-20 Item 153·212).
test("An Item whose remaining work moved to another Item waits for it and wakes once when it ends",async t => {
  const f=fixture(t);
  f.refuseHostWrites=true;
  // 늘 켜 둔 알림 자동화가 연결돼 있어도 기다리고 깨어난다(Item 180).
  f.item.links.push({kind:"automation",ref:"always-on-alert",active:true});
  const other={uid:"synthetic-other-item",number:212,version:3,lastEventId:"e3",status:"in_progress",
    owner:{botId:"synthetic-other-owner"},assignee:{kind:"bot",botId:"synthetic-other-owner"},chat:{id:"synthetic-other-chat"},links:[],wait:null};
  f.items.push(other);
  f.page=()=>({botId,items:structuredClone(f.items)});
  const request={...noWake,waitForItem:212};
  assert.equal((await f.call("advance_item",{...request,waitForItem:itemNumber})).reason,"invalid_item_wait");
  assert.equal((await f.call("advance_item",{...request,nextActions:["Deploy"]})).reason,"invalid_item_wait");
  const waited=await f.call("advance_item",request);
  assert.equal(waited.state,"waiting");
  assert.equal(f.item.status,"waiting");
  assert.match(f.item.wait.text,/^Agent-One \[item:212:synthetic-other-item\] Item 212이 끝나면 재개 · /u);
  // 같은 요청을 다시 보내도 쓰지 않는다.
  const writes=f.writes.length;
  assert.equal((await f.call("advance_item",{...request,expectedVersion:f.item.version})).state,"waiting");
  assert.equal(f.writes.length,writes);

  // 턴이 끝나도 막힘으로 내리지 않고, 기다리는 동안 비서를 깨우지 않는다.
  f.turn="done";
  assert.equal((await f.call("item_progress",{itemNumber})).state,"waiting");
  for (const item of f.items) item.updatedAt=Date.now()-2*60*60_000;
  await f.reconcile();
  f.recoveryDue();
  await f.reconcile();
  assert.equal(f.item.status,"waiting");
  assert.ok(!f.writes.some(write=>/blocked_no_wake/u.test(write.body ?? "")));
  assert.equal(f.deliveries.length,0);

  // 기다리던 Item이 끝나면 한 번만 깨운다. 깨우기 전에 다른 일로 차례가 끝나도 대기를 먼저 풀지 않는다.
  other.status="done";
  assert.equal((await f.finishTurn())[0].state,"waiting");
  f.restart();
  await f.reconcile();
  f.recoveryDue();
  await f.reconcile();
  const woke=f.deliveries.filter(delivery=>delivery.text.includes("waited_item_done"));
  assert.equal(woke.length,1);
  assert.match(woke[0].text,/기다리던 Item 212이 끝난/u);
  assert.match(woke[0].text,/complete_existing_item으로 닫으세요/u);
  // 호스트는 Item을 바꾸지 못하므로, 깨어난 비서가 Item을 읽을 때 진행 중으로 바뀐다. 그래야 닫거나 이어갈 수 있다.
  assert.equal(f.item.status,"waiting");
  f.turn="working";
  const resumed=await f.call("item_progress",{itemNumber});
  assert.equal(resumed.state,"in_progress");
  assert.equal(resumed.version,f.item.version);
  assert.equal(f.item.status,"in_progress");
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version,basis:"Item 212의 결과로 충족됨"})).state,"completed");
  f.restart();
  await f.reconcile();
  f.recoveryDue();
  await f.reconcile();
  assert.equal(f.deliveries.filter(delivery=>delivery.text.includes("waited_item_done")).length,1);

  // 이미 끝난 Item은 기다릴 수 없다.
  const closed=fixture(t);
  closed.items.push({...structuredClone(other),status:"done"});
  assert.equal((await closed.call("advance_item",{...noWake,waitForItem:212})).reason,"item_wait_target_closed");
});

test("item_progress shows where the Item's time went, using the assignment, slot and wait records",async t => {
  const f=fixture(t), goalId="formal-time", revision=1;
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]});
  await f.call("register_chat_goal",{goalId,revision,objective:"Build and publish",requiredTestIds:["proof"],chatId});
  const other={...structuredClone(f.item),uid:"synthetic-other-item",number:212,links:[]};
  f.items.push(other);
  f.page=args=>({botId,items:structuredClone(f.items.filter(entry=>args[args.indexOf("--status")+1].split(",").includes(entry.status)))});
  const elapse=()=>{ using db=f.openDatabase(); db.exec("UPDATE runtime_item_time SET started_at=started_at-300000,seen_at=seen_at-300000; UPDATE runtime_item_time_check SET at=at-300000"); };
  const state=async()=>{ for (let turn=0;turn<2;turn++) { elapse(); await f.reconcile(); } return (await f.call("item_progress",{itemNumber})).time.now; };
  f.turn="done";
  assert.equal((await state()).state,"empty");
  f.update={tag:"v9.9.9"};
  const job={goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build the signed bundle"};
  assert.equal((await f.call("assign_role",job)).state,"update_pending");
  f.update=undefined;
  assert.equal((await state()).state,"slot");
  assert.equal((await f.call("assign_role",job)).state,"sent");
  { using db=f.openDatabase(); db.exec("UPDATE runtime_assignment SET chat='worker-chat'"); }
  assert.equal((await state()).state,"assigned");
  f.workingChats=["worker-chat"];
  assert.equal((await state()).state,"work");
  f.workingChats=[];
  { using db=f.openDatabase(); db.exec("UPDATE runtime_assignment SET reply='{}'"); }
  Object.assign(f.item,{status:"waiting",wait:{text:"Agent-One [item:212:synthetic-other-item] Item 212이 끝나면 재개 · 결과",at:Date.now()}});
  const waiting=await state();
  assert.deepEqual([waiting.state,waiting.detail],["item","212"]);
});

// 2026-12-27 여행 Item 180·253·258·276·286이 배포 Item 270이 닫히기를 기다리며 줄을 섰다. 26번 깨웠지만 같은 대기가 다시 걸렸다.
test("An Item cannot wait while it has work of its own, for a release Item to close, for a result that exists or for a free slot",async t => {
  const f=fixture(t);
  const other={...structuredClone(f.item),uid:"synthetic-release-item",number:270,links:[]};
  f.items.push(other);
  f.page=()=>({botId,items:structuredClone(f.items)});
  const wait=(result,remainingWork=[{work:"새 서버에서 확인",needsResult:true}])=>f.call("advance_item",{...noWake,expectedVersion:f.item.version,waitForItem:270,
    waitResult:{result,what:"새 NAS에서 1.37 서버가 켜짐"},remainingWork});
  const sql=(text,...values)=>{ using db=f.openDatabase(); return db.prepare(text).run(...values); };
  const scope=JSON.stringify(["owner","project","library"]);
  assert.equal((await f.call("advance_item",{...noWake,waitForItem:270,waitResult:undefined})).reason,"wait_result_required");
  assert.equal((await wait("deployed",[])).reason,"wait_result_required");
  // 258: 승인 카드 문장과 스크립트는 배포 전에도 만들 수 있었다.
  const mixed=await wait("deployed",[{work:"승인 카드 문장 고치기",needsResult:false},{work:"게시 스크립트 만들기",needsResult:false},{work:"휴대폰에서 적용 확인",needsResult:true}]);
  assert.deepEqual([mixed.reason,mixed.startNow],["independent_work_first",["승인 카드 문장 고치기","게시 스크립트 만들기"]]);
  sql("INSERT INTO runtime_release_bundle(scope,item,item_number,project,state) VALUES(?,?,270,'여행','locked')",scope,other.uid);
  // 180·253: 배포 Item은 닫히기를 기다리지 않는다.
  assert.equal((await wait("closed")).reason,"wait_for_release_result");
  assert.equal((await wait("code")).reason,"wait_for_release_result");
  assert.deepEqual(f.writes,[]);
  assert.equal((await wait("deployed")).state,"waiting");
  assert.match(f.item.wait.text,/^Agent-One \[item:270:synthetic-release-item\] Item 270의 배포가 운영에 켜지면 재개 · 새 NAS에서/u);
  assert.deepEqual((await f.call("item_progress",{itemNumber:270})).waitedBy.map(row=>[row.itemNumber,row.what]),[[itemNumber,"새 NAS에서 1.37 서버가 켜짐"]]);

  // 270의 첫 설치는 배포 접수를 거치지 않고 스크립트로 끝났다. 도는 중이거나 방금 끝났으면 다음 단계가 남은 것으로 본다.
  const run=(id,state,minutes,exit=0)=>sql(`INSERT INTO runtime_nas_script_run(scope,project,item_uid,approval,script_sha256,item,purpose,state,result,started_at,finished_at)
    VALUES(?,'travel',?,'e1',?,270,'설치',?,?,?,?)`,scope,other.uid,id,state,state==="running" ? null : JSON.stringify({state,exit_code:exit}),Date.now()-minutes*60_000,state==="running" ? null : Date.now()-minutes*60_000);
  const woken=()=>f.deliveries.filter(delivery=>delivery.text.includes("waited_item_deployed")).length;
  const settle=async () => { f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  f.turn="done";
  f.item.wait.at=Date.now()-6*60*60_000;
  run("a","completed",60);
  run("b","running",5);
  await settle();
  assert.equal(woken(),0);
  sql("DELETE FROM runtime_nas_script_run WHERE script_sha256='b'");
  run("c","completed",5);
  await settle();
  assert.equal(woken(),0);
  sql("UPDATE runtime_nas_script_run SET finished_at=finished_at-1800000,started_at=started_at-1800000 WHERE script_sha256='c'");
  await settle(); await settle();
  assert.equal(woken(),1);
  f.turn="working";
  assert.equal((await f.call("item_progress",{itemNumber})).state,"in_progress");
  assert.equal((await f.call("item_progress",{itemNumber:270})).waitedBy,undefined);
  // 결과가 이미 있으면 같은 대기를 다시 걸 수 없다.
  assert.equal((await wait("deployed")).reason,"result_ready");

  // 286: 자리를 기다리는 배정은 줄이 깨우므로 다른 Item을 기다리지 않는다.
  await f.call("register_chat_goal",{goalId:"slot-goal",revision:1,objective:"Fix",requiredTestIds:["proof"],chatId,itemNumber});
  sql("INSERT INTO runtime_capacity_wait(scope,goal,revision,assignment,chat,tier,role,requested_at,reason) VALUES(?,'slot-goal',1,'fix-1',?,'standard','software_pm',?,'items')",scope,chatId,Date.now());
  assert.equal((await wait("redeployed")).reason,"slot_wait_is_automatic");
});

// 기다리던 Item이 닫히지 않았어도 배포됐거나 소유자의 답만 남으면, 필요한 결과가 이미 나왔을 수 있으므로 한 번 깨운다(2026-12-23 Item 180·225).
for (const [reason,said,happen] of [
  ["waited_item_needs_owner",/Item 212에 소유자의 답만 남은 것/u,(f,other)=>{ other.status="needs_you"; other.question={eventId:"e20",decisions:[{question:"Does it work on the phone?"}]}; }],
  ["waited_item_deployed",/Item 212의 배포가 성공한 것/u,(f,other)=>{ f.deploy(other,"new-deploy",Date.now()+1); }],
]) test("An Item waiting for another Item is woken once before that Item closes, and again when it ends: "+reason,async t => {
  const f=fixture(t);
  f.refuseHostWrites=true;
  const other={...structuredClone(f.item),uid:"synthetic-other-item",number:212};
  f.items.push(other);
  f.page=()=>({botId,items:structuredClone(f.items)});
  const wait=()=>f.call("advance_item",{...noWake,expectedVersion:f.item.version,waitForItem:212,waitResult:{result:"redeployed",what:"다음 배포"}});
  const settle=async () => { f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  const woken=reason=>f.deliveries.filter(delivery=>delivery.text.includes(reason));
  f.deploy=(item,request,at,state="deployed")=>{
    using db=f.openDatabase();
    db.prepare(`INSERT INTO runtime_nas_request(scope,project,item,item_uid,chat,bot,candidate,request_id,baseline,last_state,updated_at)
      VALUES(?,'travel',?,?,?,?,?,?,'{}',?,?)`).run(JSON.stringify(["owner","project","library"]),item.number,item.uid,chatId,botId,request,request,state,at);
  };
  await wait();
  // 기다리기 전의 배포와 실패한 배포로는 깨우지 않는다.
  f.deploy(other,"old-deploy",Date.now()-60_000);
  f.deploy(other,"failed-deploy",Date.now()+1,"failed");
  f.turn="done";
  await settle();
  assert.equal(f.deliveries.length,0);
  happen(f,other);
  await settle();
  assert.equal(woken(reason).length,1);
  assert.match(woken(reason)[0].text,said);
  f.turn="working";
  assert.equal((await f.call("item_progress",{itemNumber})).state,"in_progress");

  // 비서가 다시 기다리기로 하면 같은 일로는 대기를 풀지도, 깨우지도 않는다.
  t.mock.timers.enable({apis:["Date"],now:Date.now()+1000});
  assert.equal((await wait()).state,"waiting");
  f.turn="done";
  assert.equal((await f.finishTurn())[0].state,"waiting");
  await settle();
  assert.equal(f.deliveries.length,1);
  assert.equal(f.item.status,"waiting");

  // 그 Item이 실제로 끝나면 다시 깨운다.
  other.status="done"; other.question=null;
  await settle();
  assert.equal(woken("waited_item_done").length,1);
  assert.equal((await f.finishTurn())[0].state,"in_progress");
});

// 순서를 정한 까닭이 사라져도 기다리기만 하던 것을 막는다(2026-12-25 측정: 차례 대기가 Item 시간의 27%).
test("An Item order expires after two hours, and keeping it doubles the next check",async t => {
  const f=fixture(t);
  f.refuseHostWrites=true;
  f.items.push({...structuredClone(f.item),uid:"synthetic-other-item",number:212});
  f.page=()=>({botId,items:structuredClone(f.items)});
  const hour=60*60_000, wait=()=>f.call("advance_item",{...noWake,expectedVersion:f.item.version,waitForItem:212});
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const pass=async hours => { t.mock.timers.tick(hours*hour); f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  const woken=()=>f.deliveries.filter(delivery=>delivery.text.includes("waited_item_overdue"));
  await wait();
  f.turn="done";
  await pass(1.9);
  assert.equal(woken().length,0);
  await pass(0.2);
  assert.equal(woken().length,1);
  assert.match(woken()[0].text,/이 순서가 지금도 필요한지 다시 판단하세요/u);
  f.turn="working";
  assert.equal((await f.call("item_progress",{itemNumber})).state,"in_progress");
  t.mock.timers.tick(1000);
  assert.equal((await wait()).state,"waiting");
  f.turn="done";
  await pass(3);
  assert.equal(woken().length,1);
  await pass(1.1);
  assert.equal(woken().length,2);
});

test("Items that wait for each other are shown to the secretary after half an hour",async t => {
  const f=fixture(t);
  f.refuseHostWrites=true;
  const other={...structuredClone(f.item),uid:"synthetic-other-item",number:212,status:"waiting",
    wait:{text:`Agent-One [item:${itemNumber}:${f.item.uid}] Item ${itemNumber}이 끝나면 재개 · 결과`,at:Date.now()}};
  f.items.push(other);
  f.page=()=>({botId,items:structuredClone(f.items)});
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const pass=async minutes => { t.mock.timers.tick(minutes*60_000); f.recoveryDue(); f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  const woken=()=>f.deliveries.filter(delivery=>delivery.text.includes("waited_item_overdue") && delivery.text.includes(`Item ${itemNumber}이 Item 212`));
  await f.call("advance_item",{...noWake,waitForItem:212});
  f.turn="done";
  await pass(1); await pass(15);
  assert.equal(woken().length,0);
  await pass(15);
  assert.equal(woken().length,1);
  assert.match(woken()[0].text,/"loop":true/u);
});

test("An assignment past twice its allotted time is shown to the secretary once",async t => {
  const f=fixture(t), goalId="formal-overtime", revision=1;
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]});
  await f.call("register_chat_goal",{goalId,revision,objective:"Build and publish",requiredTestIds:["proof"],chatId});
  await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build the signed bundle"});
  f.page=()=>({botId,items:structuredClone(f.items)});
  const took=minutes=>{ using db=f.openDatabase();
    db.prepare("UPDATE runtime_assignment SET sending_at=?,body=json_set(body,'$.timeAllotted',json('{\"limitMinutes\":30}'))").run(Date.now()-minutes*60_000); };
  const check=async()=>{ f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  const woken=()=>f.deliveries.filter(delivery=>delivery.text.includes("assignment_over_time"));
  took(50); await check();
  assert.equal(woken().length,0);
  took(70); await check(); await check();
  assert.equal(woken().length,1);
  assert.match(woken()[0].text,/할당 시간의 두 배/u);
});

// 질문이 떠 있는 Item은 감시 목록에 없어, 시간을 넘긴 배정도 멈춘 일도 알리지 못했다(2026-12-28 Item 283).
test("An assignment past twice its time is shown even while the owner's answer is pending",async t => {
  const f=fixture(t), goalId="formal-overtime-ask", revision=1;
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]});
  await f.call("register_chat_goal",{goalId,revision,objective:"Build and publish",requiredTestIds:["proof"],chatId});
  await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build the signed bundle"});
  f.page=()=>({botId,items:structuredClone(f.items)});
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version,approvalKind:"cost",approvalQuestion:"유료 API를 쓸까요?",ownerSteps:["유료 API 승인"]})).state,"needs_you");
  { using db=f.openDatabase();
    db.prepare("UPDATE runtime_assignment SET sending_at=?,body=json_set(body,'$.timeAllotted',json('{\"limitMinutes\":30}'))").run(Date.now()-70*60_000); }
  const check=async()=>{ f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  await check(); await check();
  assert.equal(f.deliveries.filter(delivery=>delivery.text.includes("assignment_over_time")).length,1);
  assert.equal(f.item.status,"needs_you");
});

test("A question asked before questions were recorded is still noticed",async t => {
  const f=fixture(t);
  f.page=()=>({botId,items:structuredClone(f.items)});
  assert.equal((await f.call("advance_item",{...noWake,approvalKind:"cost",approvalQuestion:"유료 API를 쓸까요?",ownerSteps:["유료 API 승인"]})).state,"needs_you");
  { using db=f.openDatabase(); db.prepare("DELETE FROM runtime_item_question").run(); }
  f.turn="done";
  const woken=()=>f.deliveries.filter(delivery=>delivery.text.includes("question_open_without_work")).length;
  const pass=async()=>{ f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  f.item.updatedAt=Date.now()-10*60_000;
  await pass();
  assert.equal(woken(),0,"asked ten minutes ago");
  f.item.updatedAt=Date.now()-9*24*3600_000;
  await pass();
  assert.equal(woken(),1);
});

test("A question left open without other work wakes the secretary once to go on with what needs no answer",async t => {
  const f=fixture(t);
  f.refuseHostWrites=true;
  f.page=()=>({botId,items:structuredClone(f.items)});
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const pass=async minutes => { t.mock.timers.tick(minutes*60_000); f.recoveryDue(); f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  const woken=()=>f.deliveries.filter(delivery=>delivery.text.includes("question_open_without_work"));
  assert.equal((await f.call("advance_item",{...noWake,approvalKind:"cost",approvalQuestion:"유료 API를 쓸까요?",ownerSteps:["유료 API 승인"]})).state,"needs_you");
  await pass(31);
  assert.equal(woken().length,0,"the secretary is still working");
  f.turn="done";
  await pass(2);
  assert.equal(woken().length,1);
  assert.match(woken()[0].text,/같은 질문을 다시 올리지 마세요/u);
  assert.equal(f.item.status,"needs_you");
  await pass(300); await pass(300);
  assert.equal(f.deliveries.length,1);
});

test("A question answered before the wake goes out sends nothing",async t => {
  const f=fixture(t);
  f.page=()=>({botId,items:structuredClone(f.items)});
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  await f.call("advance_item",{...noWake,approvalKind:"cost",approvalQuestion:"유료 API를 쓸까요?",ownerSteps:["유료 API 승인"]});
  f.turn="done";
  f.beforeRecovery=()=>{ f.item.status="in_progress"; f.item.question=null; f.item.version++; };
  t.mock.timers.tick(31*60_000); f.restart(); await f.reconcile();
  assert.equal(f.deliveries.length,0);
});

// 소유자가 처음에 모두 승인하고 결과까지 가라고 한 일은 묻지 않고 끝까지 가되, 엇나가거나 헛돌면 멈춘다(2026-12-26 소유자 결정).
test("The finish track runs without questions, needs an independent check per step, pauses past its budget and reports once",async t => {
  const f=fixture(t), goalId="formal-finish", revision=1, words="전부 승인할 테니 묻지 말고 결과까지 내줘";
  await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]});
  await f.call("register_chat_goal",{goalId,revision,objective:"Build and publish",requiredTestIds:["proof"],chatId});
  const track=(action,extra={})=>f.call("finish_track",{action,itemNumber,...extra});
  const units=[{name:"설계",minutes:10},{name:"구현",minutes:20}];
  // 봇이 보낸 글이나 소유자가 하지 않은 말로는 켜지지 않는다.
  f.trace=[{role:"user",text:"Agent-One이 확인했습니다. "+words},{role:"assistant",text:words},{role:"user",text:"끝까지 확인받고 배포해줘"}];
  for (const ownerWords of [words,"끝까지 확인받고 배포해줘"]) assert.equal((await track("start",{ownerWords,units})).reason,"owner_words_not_found");
  f.trace=[{role:"user",text:"예약 화면을 고쳐줘.\n전부 승인할 테니 묻지 말고\n결과까지 내줘."}];
  const started=await track("start",{ownerWords:words,units});
  assert.equal(started.state,"running");
  assert.equal(started.limitMinutes,60);
  assert.match(f.writes.at(-1).body,/끝까지 진행하는 길을 켰습니다/u);

  const asked=await f.call("advance_item",{...noWake,expectedVersion:f.item.version,approvalKind:"cost",approvalQuestion:"유료 API를 쓸까요?"});
  assert.equal(asked.reason,"finish_track");
  assert.ok(!f.item.question);
  await f.call("record_decision",{itemNumber,expectedVersion:f.item.version,decision:"무료 API로 만듦",reason:"비용이 없음",undo:"설정의 주소를 바꾼다"});
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version,basis:"끝"})).state,"rejected");

  // 만든 봇의 회신이나 이미 쓴 검수로는 단계를 끝낼 수 없다.
  const replied=(assignment,role)=>{ using db=f.openDatabase(); const row=db.prepare("SELECT * FROM runtime_assignment LIMIT 1").get();
    const next={...row,assignment,role,reply:JSON.stringify({disposition:"ready"}),sending:1,sending_at:Date.now(),replied_at:Date.now()+1000};
    db.prepare(`INSERT INTO runtime_assignment(${Object.keys(next).join(",")}) VALUES(${Object.keys(next).map(()=>"?").join(",")})`).run(...Object.values(next)); };
  await f.call("assign_role",{goalId,revision,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build the signed bundle"});
  replied("build-2","software_pm"); replied("check-1","audit_pm"); replied("check-2","audit_pm"); replied("check-3","ot");
  const done=(unit,checkedBy)=>track("unit_done",{unit,result:"완성",checkedBy});
  assert.equal((await done("설계","build-2")).reason,"independent_check_required");
  assert.deepEqual((await done("설계","check-1")).units.map(unit=>Boolean(unit.done)),[true,false]);
  assert.equal((await done("구현","check-1")).reason,"check_already_used");
  assert.equal((await track("report")).reason,"units_unfinished");

  // 할당한 시간의 합 두 배(60분)를 넘기면 멈추고, 검수 말고는 맡길 수 없다.
  f.page=()=>({botId,items:structuredClone(f.items)});
  { using db=f.openDatabase(); db.prepare("UPDATE runtime_finish_track SET started_at=started_at-7200000").run();
    db.prepare("INSERT INTO runtime_item_time VALUES(?,?,?,'work','',?,?,?)").run(db.prepare("SELECT scope FROM runtime_finish_track").get().scope,f.item.uid,itemNumber,Date.now()-70*60_000,Date.now(),Date.now()); }
  f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile();
  assert.equal((await track("view")).state,"paused");
  assert.equal(f.deliveries.filter(delivery=>delivery.text.includes("finish_track_paused")).length,1);
  const next={goalId,revision,skill:"tdd",criteria:["proof"],instructions:"Continue"};
  assert.equal((await f.call("assign_role",{...next,role:"software_pm",assignmentId:"build-3"})).reason,"finish_track_paused");
  assert.equal((await track("resume",{reason:"범위를 줄임"})).reason,"independent_check_required");
  const resumed=await track("resume",{reason:"범위를 줄임",checkedBy:"check-2"});
  assert.deepEqual([resumed.state,resumed.limitMinutes],["running",90]);

  await track("hold",{step:"유료 API 결제",prepared:"설정 화면까지 준비함"});
  assert.equal((await done("구현","check-3")).units.every(unit=>unit.done),true);
  const report=await track("report");
  assert.equal(report.state,"reported");
  assert.match(report.decisions.join(),/무료 API로 만듦[\s\S]*뒤집는 방법 — 설정의 주소를 바꾼다/u);
  assert.deepEqual([report.held.length,report.unfinished],[1,[]]);
  // 보고한 뒤에는 남겨 둔 실행을 한 번에 물을 수 있다.
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version,approvalKind:"cost",approvalQuestion:"유료 API를 결제할까요?"})).state,"needs_you");
});

// 깨운 차례가 한도 같은 이유로 실패하면 Item은 아직 대기로 남는다. 그 대기 때문에 다시 깨우기를 멈추면 안 된다.
test("A failed wake for an ended waited Item is sent again, and an ending turn clears the wait",async t => {
  const f=fixture(t);
  f.refuseHostWrites=true;
  const other={...structuredClone(f.item),uid:"synthetic-other-item",number:212};
  f.items.push(other);
  f.page=()=>({botId,items:structuredClone(f.items)});
  await f.call("advance_item",{...noWake,waitForItem:212});
  other.status="done";
  f.turn="done";
  await f.reconcile();
  f.recoveryDue();
  await f.reconcile();
  const woken=()=>f.deliveries.filter(delivery=>delivery.text.includes("waited_item_done")).length;
  assert.equal(woken(),1);
  f.recoveryOutcome=index=>index===0 ? {outcome:"failure"} : {status:"timed_out",stage:"turn_running"};
  const due=()=>{ using db=f.openDatabase(); db.exec("UPDATE runtime_item_recovery SET checked_at=0,not_before=0"); };
  due(); await f.reconcile();
  due(); await f.reconcile();
  assert.equal(woken(),2);
  assert.equal((await f.finishTurn())[0].state,"in_progress");
  assert.equal(f.item.wait,null);
});

// 예전 판이 짐작으로 붙인 막힘 표시는 비서가 Item을 읽거나 차례를 끝낼 때 지우고, 그 전에도 비서를 깨운다.
const oldPark={text:"Agent-One 막힘 · 비서가 다음 조치를 정하거나 PM 회신이 도착함 · Agent-One이 1시간마다 다시 확인",at:1};
for (const entry of ["turn end","item_progress"]) test("A guessed blocker left by an earlier version is cleared at "+entry,async t => {
  const f=fixture(t);
  f.item.status="waiting"; f.item.wait=oldPark; f.item.updatedAt=Date.now()-31*60_000;
  f.page=()=>({botId,items:structuredClone(f.items)});
  f.turn="done";
  await f.reconcile();
  assert.equal(f.deliveries.length,1);
  const result=entry==="turn end" ? (await f.finishTurn())[0] : await f.call("item_progress",{itemNumber});
  assert.equal(result.state,"in_progress");
  assert.equal(f.item.wait,null);
});

// 과거에 막힘으로 잘못 표시된 대기를 한 표로 다시 돌린다. 처음 보는 대기 방식이 와도 막힘을 적지 않고, 깨움은 끊기지 않아야 한다.
const staleGoal={goalId:"stale-goal",revision:1,objective:"Build",requiredTestIds:["proof"],chatId,itemNumber};
async function assigned(f) {
  await f.call("register_chat_goal",staleGoal);
  const sent=await f.call("assign_role",{goalId:"stale-goal",revision:1,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build"});
  assert.ok(["sent","waiting"].includes(sent.state),JSON.stringify(sent));
  const handoff=f.handoff();
  f.trace=[{role:"user",text:handoff.subject+"\n"+handoff.body}];
}
for (const [name,prepare,wakes] of [
  ["an unknown new kind of wait",()=>{},true],
  ["a stale working link whose dispatch is gone",f=>{ f.item.links.push({kind:"dispatch",ref:"gone",state:"working"}); f.workers.set("gone",null); },true],
  ["a worker Orca cannot describe",f=>{ f.item.links.push({kind:"dispatch",ref:"odd",state:"working"}); f.workers.set("odd",{liveness:"unknown"}); },true],
  ["an always-on automation",f=>{ f.link(); f.automation.once=undefined; },true],
  ["a PM turn that ended without a reply",async f=>{ await assigned(f); f.chatStates={[workerChat]:"done"}; },true],
  ["a PM chat Orca no longer has",async f=>{ await assigned(f); f.chatStates={}; },true],
  ["a PM that is still working",async f=>{ await assigned(f); f.chatStates={[workerChat]:"working"}; },false],
  ["a one-shot wake that will return here",f=>{ f.link(); f.automation.once.by=Date.now()+48*60*60_000; },false],
]) test("No guessed blocker and no lost wake over a day: "+name,async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  await prepare(f);
  f.item.updatedAt=Date.now();
  f.page=()=>({botId,items:structuredClone(f.items)});
  f.turn="done";
  await f.finishTurn();
  const at=[Date.now()];
  for (let step=0; step<24*6; step++) {
    t.mock.timers.tick(10*60_000);
    const before=f.deliveries.length;
    await f.reconcile();
    if (f.deliveries.length===before) continue;
    assert.equal(f.deliveries.length,before+1);
    at.push(Date.now());
    await f.finishTurn(); // 깨어난 비서가 아무것도 바꾸지 못하고 차례를 끝낸 경우
  }
  if (/a PM that is still working|cannot describe/u.test(name)) assert.equal(f.item.status,"in_progress");
  else assertPaused(f,/./u);
  assert.ok(f.writes.length<=2,"상태를 되풀이해 바꾸지 않는다");
  assert.ok(!f.writes.some(write=>/차단됨|막힘/u.test(write.body ?? "")));
  if (!wakes) { assert.equal(f.deliveries.length,0); return; }
  const gaps=at.slice(1).map((time,index)=>(time-at[index])/60_000);
  assert.ok(gaps.length>=5 && gaps.length<=12,String(gaps));
  assert.ok(gaps[0]<=90,String(gaps));
  assert.ok(gaps.every(gap=>gap<=250),String(gaps));
  assert.ok(Date.now()-at.at(-1)<=250*60_000,"A next wake is still due: "+gaps);
});

// 2026-12-28: 진행 중 10개 가운데 8개가 휴대폰 확인이나 내일 아침 자동 작업을 기다리고 있었고, 비서는 30분에서 4시간마다 헛되이 깨어났다.
const lookAgain=(hours,what,work=[{work:"결과를 확인하고 닫기",needsResult:true}])=>({...noWake,waitResult:undefined,
  waitUntil:{at:new Date(Date.now()+hours*60*60_000).toISOString(),what,source:{producer:"owner"}},remainingWork:work});
test("An Item that waits for tomorrow's job or the owner's phone check shows as waiting and wakes once at that time",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  f.item.updatedAt=Date.now();
  f.page=()=>({botId,items:structuredClone(f.items)});
  const result=await f.call("advance_item",lookAgain(16,"병일 님 휴대폰에서 1.38 확인"));
  assert.equal(result.state,"waiting",JSON.stringify(result));
  assert.match(f.item.wait.text,/^Agent-One 대기 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}까지 · 병일 님 휴대폰에서 1\.38 확인$/u);
  f.turn="done";
  await f.finishTurn();
  // 기다리는 동안의 차례와 결정 기록은 정한 시각도 표시도 바꾸지 않는다.
  await f.call("record_decision",{itemNumber,expectedVersion:f.item.version,decision:"내일 다시 봅니다",reason:"오늘은 어려움"});
  assert.match((await f.call("item_progress",{itemNumber})).shownAs,/휴대폰에서/u);
  for (let step=0; step<15*6; step++) { t.mock.timers.tick(10*60_000); await f.reconcile(); await f.finishTurn(); }
  assert.equal(f.deliveries.length,0);
  assertPaused(f,/까지 · 병일 님/u);
  for (let step=0; step<8; step++) { t.mock.timers.tick(10*60_000); await f.reconcile(); }
  assert.equal(f.deliveries.length,1);
  assert.match(f.deliveries[0].text,/기다리기로 한 시각이 됐습니다\(".*휴대폰에서 1\.38 확인"\)/u);
  // 시각이 지났는데 아무것도 정하지 않으면 지난 시각을 남겨 두지 않는다.
  await f.finishTurn();
  assertPaused(f);
});

// 2026-12-31: 다섯 번째 배포를 1월 4일까지 기다리던 253은 그 배포가 그날 밤 끝났는데도 깨어나지 않았고, 네 Item은 이미 시작한 휴대폰 확인을 사흘 뒤로 기다렸다.
for (const result of ["deployed","replied","closed","none"]) test("A timed wait ends as soon as the awaited result arrives: "+result,async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  await assigned(f);
  f.chatStates={[workerChat]:"done"};
  f.item.updatedAt=Date.now();
  const other={...structuredClone(f.item),uid:"synthetic-item-310",number:310,status:"waiting",wait:{text:"소유자 확인"},links:[]};
  f.items.push(other);
  f.page=()=>({botId,items:structuredClone(f.items.filter(entry=>entry.uid===f.item.uid))});
  settle(f,"UPDATE runtime_assignment SET reply=?,replied_at=?",JSON.stringify({disposition:"ready",requiredOutputs:{}}),Date.now()-60_000);
  settle(f,"UPDATE runtime_item_goal_link SET item=?",other.uid);
  const wait=lookAgain(90,"다섯 번째 배포의 시간 기록");
  wait.waitUntil.source=result==="none" ? {producer:"schedule"} : {producer:"item",itemNumber:310,result};
  const set=await f.call("advance_item",{...wait,expectedVersion:f.item.version});
  assert.equal(set.state,"waiting",JSON.stringify(set));
  if (result!=="none") assert.deepEqual((await f.call("item_progress",{itemNumber:310})).waitedBy.map(row=>[row.itemNumber,row.what]),[[itemNumber,"다섯 번째 배포의 시간 기록"]]);
  f.turn="done";
  await f.finishTurn();
  const before=f.deliveries.length;
  for (let step=0; step<3; step++) { t.mock.timers.tick(10*60_000); await f.reconcile(); }
  assert.equal(f.deliveries.length,before,"결과가 나오기 전에는 깨우지 않는다");
  if (result==="closed") other.status="done";
  else settle(f,"UPDATE runtime_assignment SET replied_at=?",Date.now());
  if (result==="deployed") {
    settle(f,`INSERT INTO runtime_nas_script_run(scope,project,item_uid,approval,script_sha256,item,purpose,state,result,started_at,finished_at)
      SELECT scope,'travel',?,'e1','a',310,'deploy','completed','{"exit_code":0}',?,? FROM runtime_item_goal_link LIMIT 1`,other.uid,Date.now(),Date.now());
  }
  for (let step=0; step<5; step++) { t.mock.timers.tick(10*60_000); await f.reconcile(); }
  assert.equal(f.deliveries.length,before+(result==="none" ? 0 : 1));
  if (result!=="none") assert.match(f.deliveries.at(-1).text,/정한 시각보다 먼저 나온 것 같습니다\(Item 310/u);
  // 기다릴 Item이 없거나 이미 닫혔으면 걸지 않는다.
  if (result==="closed") assert.equal((await f.call("advance_item",{...wait,expectedVersion:f.item.version})).reason,"item_wait_target_closed");
});

// 2026-12-31: 292는 V3를 GitHub 이미지로 배포한 결과를 기다렸지만 그 배포는 아무에게도 맡겨지지 않았고, 비서는 날짜만 미뤘다.
test("A timed wait needs someone who produces the result, and cannot be put off again and again",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  await assigned(f);
  f.chatStates={[workerChat]:"done"};
  settle(f,"UPDATE runtime_assignment SET reply=?,replied_at=?,sending_at=?",JSON.stringify({disposition:"ready",requiredOutputs:{}}),Date.now()-60_000,Date.now()-120_000);
  const wait=source=>{ const input=lookAgain(48,"V3를 GitHub 이미지로 처음 배포한 결과"); input.waitUntil.source=source; return f.call("advance_item",{...input,expectedVersion:f.item.version}); };
  for (const source of [undefined,{producer:"nobody"},{producer:"item"},{producer:"item",itemNumber:310}]) {
    const refused=await wait(source);
    assert.equal(refused.reason,"result_source_required");
    assert.match(refused.next,/먼저 배정하거나/u);
  }
  assert.equal((await wait({producer:"item",itemNumber:999,result:"deployed"})).reason,"item_wait_unverified");
  assert.deepEqual(f.writes.filter(write=>/대기/u.test(write.body ?? "")),[]);
  f.items.push({...structuredClone(f.item),uid:"synthetic-item-310",number:310,links:[]});
  const item={producer:"item",itemNumber:310,result:"deployed"};
  const again=()=>{ t.mock.timers.tick(49*60*60_000); return wait(item); };
  assert.equal((await wait(item)).state,"waiting");
  // 시각만 고치는 것은 새로 기다리는 것으로 세지 않는다.
  t.mock.timers.tick(60*60_000);
  assert.equal((await wait(item)).state,"waiting");
  assert.equal((await again()).state,"waiting");
  assert.equal((await again()).reason,"result_never_came");
  // 매일 도는 예약 작업은 며칠 더 이어서 볼 수 있다.
  assert.equal((await wait({producer:"schedule"})).state,"waiting");
  // 소유자가 편한 때는 여러 번 미룰 수 있고, 새로 한 일이 있으면 처음부터 센다.
  settle(f,"UPDATE runtime_assignment SET replied_at=?",Date.now());
  assert.equal((await wait({producer:"schedule"})).state,"waiting");
  for (let step=0; step<4; step++) { t.mock.timers.tick(49*60*60_000); assert.equal((await wait({producer:"owner"})).state,"waiting"); }
});

// 여행 비서가 한 Item의 일로 보조 작업을 돌리자, 같은 대화에서 쉬던 Item 6개가 모두 진행 중으로 바뀌고 기다리던 시각을 잃었다(2026-12-31).
test("A background job in the chat does not turn its resting Items into in-progress ones",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  f.page=()=>({botId,items:structuredClone(f.items)});
  f.turn="done";
  await f.call("advance_item",lookAgain(16,"병일 님 휴대폰에서 1.38 확인"));
  const {text}=f.item.wait, [{nextCheckAt}]=await f.finishTurn(), writes=f.writes.length;
  await f.finishTurn({background:true});
  assert.equal(f.item.wait?.text,text);
  assert.equal(f.writes.length,writes);
  assert.equal((await f.finishTurn())[0].nextCheckAt,nextCheckAt);
  assert.equal(f.item.wait.text,text);
});

test("A timed wait is refused while work can start now, for an unusable time and while a worker is active",async t=>{
  const f=fixture(t);
  const work=[{work:"다음 수정 구현",needsResult:false},{work:"확인",needsResult:true}];
  const early=await f.call("advance_item",lookAgain(16,"V3 자동 작업",work));
  assert.equal(early.reason,"independent_work_first");
  assert.deepEqual(early.startNow,["다음 수정 구현"]);
  for (const hours of [-1,24*8]) assert.equal((await f.call("advance_item",lookAgain(hours,"V3 자동 작업"))).reason,"wait_until_required");
  assert.equal((await f.call("advance_item",{...lookAgain(1,"V3"),waitUntil:{at:"2026-12-29 09:05",what:"V3"}})).reason,"wait_until_required");
  assert.equal((await f.call("advance_item",{...lookAgain(1,"V3"),waitForItem:212})).reason,"invalid_wait_until");
  f.item.links.push({kind:"dispatch",ref:"live",state:"working"});
  f.workers.set("live",{});
  assert.equal((await f.call("advance_item",lookAgain(1,"V3 자동 작업"))).reason,"active_work");
  assert.deepEqual(f.writes,[]);
});

test("A waiting Item returns to in progress when work is sent or continued, and still closes",async t=>{
  for (const next of ["assign","continue","close","ask"]) {
    const f=fixture(t);
    if (next==="assign") await f.call("register_chat_goal",staleGoal);
    await f.finishTurn();
    assertPaused(f);
    if (next==="assign") {
      await f.call("assign_role",{goalId:"stale-goal",revision:1,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build"});
      assert.equal(f.item.status,"in_progress");
      f.trace=[{role:"user",text:f.handoff().subject+"\n"+f.handoff().body}];
      f.chatStates={[workerChat]:"working"};
      await f.finishTurn();
      assert.equal(f.item.status,"in_progress");
    } else if (next==="continue") {
      assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version,nextActions:["운영 확인"]})).state,"continue");
      assert.equal(f.item.status,"in_progress");
    } else if (next==="close") {
      assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version,basis:"운영에서 확인함"})).state,"completed");
    } else assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version,approvalQuestion:"기록을 줄까요?",approvalKind:"owner_action"})).state,"needs_you");
  }
});

// 과거에 끝난 일인데 닫히지 않던 배정 기록을 한 표로 다시 돌린다. 지금 일하는 담당과 읽지 않은 회신만 닫기를 막는다.
const settle=(f,text,...values)=>{ using db=f.openDatabase(); db.prepare(text).run(...values); };
for (const [name,prepare,expected] of [
  ["a PM reply that says blocked",f=>settle(f,"UPDATE runtime_assignment SET reply=?",JSON.stringify({disposition:"blocked",reason:"offline"})),"completed"],
  ["a send that was cut off",f=>settle(f,"UPDATE runtime_assignment SET message=NULL,chat=NULL"),"completed"],
  ["an assignment that was never sent",f=>settle(f,"UPDATE runtime_assignment SET sending=0,message=NULL,chat=NULL"),"completed"],
  ["a PM turn that ended without a reply",()=>{},"completed"],
  ["a PM chat Orca no longer has",f=>{ f.chatStates={}; },"completed"],
  ["a stale working link",f=>{ f.item.links.push({kind:"dispatch",ref:"gone",state:"working"}); f.workers.set("gone",null); },"completed"],
  ["a PM that is working now",f=>{ f.chatStates={[workerChat]:"working"}; },"active_worker"],
  ["a reply nobody has read",f=>{ const handoff=f.handoff(); f.mail.push({id:"msg_ready",type:"status",run_id:nativeRun,from_handle:"orca_session_id:"+workerChat,
    to_handle:"orca_session_id:"+chatId,thread_id:handoff.id,payload:{requestId:handoff.id,botAnswer:true},body:JSON.stringify({disposition:"ready"})}); },"reply_uncollected"],
]) test("A checked close is stopped only by work seen now: "+name,async t => {
  const f=fixture(t);
  await assigned(f);
  f.chatStates={[workerChat]:"done"};
  await prepare(f);
  const result=await f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version,basis:"운영 화면에서 확인함"});
  assert.equal(expected==="completed" ? result.state : result.reason,expected,JSON.stringify(result));
  if (expected!=="completed") { assert.match(result.next,/build-1/u); assert.equal(f.item.status,"in_progress"); return; }
  assert.equal(f.item.status,"done");
  if (!/stale/u.test(name)) assert.match(f.writes.at(-1).body,/회신 없이 남은 배정 기록 정리: build-1/u);
});

test("A finished assignment ID counts as completion evidence and another Item's ID does not",async t => {
  const f=fixture(t);
  await assigned(f);
  f.item.links.push({kind:"dispatch",ref:"ctx-1",state:"completed"});
  settle(f,"UPDATE runtime_assignment SET reply=?",JSON.stringify({disposition:"ready",requiredOutputs:{}}));
  const close=evidence=>f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version,basis:"확인함",evidence});
  assert.equal((await close(["other-1"])).reason,"evidence_unverified");
  settle(f,"UPDATE runtime_assignment SET reply=?",JSON.stringify({disposition:"blocked"}));
  assert.equal((await close(["build-1"])).reason,"evidence_unverified");
  settle(f,"UPDATE runtime_assignment SET reply=?",JSON.stringify({disposition:"ready",requiredOutputs:{}}));
  const result=await close(["build-1"]);
  assert.equal(result.state,"completed",JSON.stringify(result));
});

// 고친 Item은 검증이 끝나면 배포 묶음에 넘기고 닫고, 배포 Item 하나가 모아서 배포한다(2026-12-22 소유자 결정).
async function bundleFixture(t,{formal=false}={}) {
  const f=fixture(t), goalId="bundle-goal", commit="c".repeat(40), releaseItem=300;
  const route={owner:{botId},assignee:{kind:"bot",botId},chat:{id:chatId},links:[],wait:null};
  const add=(number,status="planned")=>{ const item={...structuredClone(route),uid:"synthetic-item-"+number,number,version:3,lastEventId:"e3",status}; f.items.push(item); return item; };
  const bundle=add(releaseItem);
  f.page=()=>({botId,items:structuredClone(f.items.filter(entry=>entry.status!=="done"))});
  if (formal) assert.equal((await f.call("bind_formal_item",{itemNumber,expectedVersion:8,goals:[target(goalId)]})).state,"bound");
  await f.call("register_chat_goal",{goalId,revision:1,objective:"Fix",requiredTestIds:["proof"],chatId,itemNumber});
  const sql=(text,...values)=>{ using db=f.openDatabase(); return db.prepare(text).all(...values); };
  const snapshot=JSON.stringify({lock:{requiredOutputs:[],candidate:{ownerId:"owner",projectId:"project",goalId,revision:1,candidateSha256:"d".repeat(64)}}});
  const report=release=>sql("INSERT INTO runtime_assignment(scope,goal,revision,assignment,role,body,snapshot,reply) VALUES(?,?,1,?,'software_pm','{}',?,?) RETURNING assignment",
    JSON.stringify(["owner","project","library"]),goalId,"fix-"+Math.random(),snapshot,JSON.stringify({disposition:"ready",requiredOutputs:{release}}));
  const release={releaseItem,commit,change:"뒤로가기가 이전 화면으로 갑니다",postDeployCheck:"휴대폰에서 뒤로가기 확인"};
  const close=()=>f.call("complete_existing_item",{itemNumber,expectedVersion:f.item.version,basis:"묶음 브랜치 시험 통과",release});
  const manage=(action,input={})=>f.call("release_bundle",{action,itemNumber:releaseItem,...input});
  return Object.assign(f,{add,bundle,sql,report,release,close,manage,commit,releaseItem});
}

test("A verified fix closes into the open release bundle only with the PM's commit and test result",async t => {
  const f=await bundleFixture(t);
  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  assert.equal((await f.close()).reason,"release_not_open");
  assert.equal((await f.manage("open",{project:"여행"})).state,"open");
  assert.equal((await f.manage("open",{project:"여행"})).state,"open");
  f.add(301);
  const second=await f.call("release_bundle",{action:"open",itemNumber:301,project:"여행"});
  assert.deepEqual([second.reason,second.releaseItem],["bundle_exists",300]);

  f.sql("DELETE FROM runtime_assignment RETURNING assignment");
  assert.equal((await f.close()).reason,"release_commit_unverified");
  f.report({commit:f.commit,testsPassed:false,tests:"1 failed"});
  assert.equal((await f.close()).reason,"release_commit_unverified");
  assert.deepEqual(f.writes,[]);
  await assert.rejects(f.call("complete_existing_item",{itemNumber,expectedVersion:8,release:f.release}),/goes with basis/u);

  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  const closed=await f.close();
  assert.equal(closed.state,"completed",JSON.stringify(closed));
  assert.match(f.writes.at(-1).body,/검증 끝, 다음 배포\(Item 300\)에 포함 · 아직 운영에는 반영되지 않음/u);
  assert.deepEqual(closed.release.items.map(entry=>[entry.itemNumber,entry.state]),[[itemNumber,"loaded"]]);
  assert.match(f.sql("SELECT text FROM runtime_self_decision")[0].text,/^다음 배포\(Item 300\)에 포함/u);
});

// Item 180은 정식으로 묶여 있어 묶음에 싣지 못하고 배포가 끝날 때까지 열려 있었다(2026-12-22).
test("A formally bound fix also closes into the release bundle, but never without one or during its formal completion",async t => {
  const f=await bundleFixture(t,{formal:true});
  await f.manage("open",{project:"여행"});
  assert.equal((await f.close()).reason,"release_commit_unverified");
  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  assert.equal((await f.call("complete_existing_item",{itemNumber,expectedVersion:8,basis:"시험 통과"})).reason,"formal_binding_exists");
  f.sql("UPDATE runtime_formal_item SET closing_version=8 RETURNING item");
  assert.equal((await f.close()).reason,"formal_binding_exists");
  assert.deepEqual(f.writes,[]);
  f.sql("UPDATE runtime_formal_item SET closing_version=NULL RETURNING item");
  const closed=await f.close();
  assert.equal(closed.state,"completed",JSON.stringify(closed));
  assert.deepEqual(closed.release.items.map(entry=>[entry.itemNumber,entry.state]),[[itemNumber,"loaded"]]);
  assert.equal(f.item.status,"done");
});

test("A release Item closes only after it is locked and every fix has a production result",async t => {
  const f=await bundleFixture(t);
  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  await f.manage("open",{project:"여행"});
  assert.equal((await f.manage("lock",{candidate:f.commit})).reason,"bundle_empty");
  await f.close();
  const finish=()=>f.call("complete_existing_item",{itemNumber:300,expectedVersion:f.bundle.version,basis:"운영 확인 끝"});
  assert.deepEqual((await finish()).items,[itemNumber]);
  const applied={itemNumber,outcome:"applied",note:"운영에서 확인"};
  assert.equal((await f.manage("record",{results:[applied]})).reason,"bundle_not_locked");

  const locked=await f.manage("lock",{candidate:f.commit});
  assert.equal(locked.state,"locked");
  assert.equal(f.bundle.status,"in_progress");
  assert.equal(locked.version,f.bundle.version);
  // 잠근 뒤에는 다음 묶음을 열 수 있고, 잠근 묶음에는 더 싣지 못한다.
  f.add(301);
  assert.equal((await f.call("release_bundle",{action:"open",itemNumber:301,project:"여행"})).state,"open");
  f.item.status="in_progress";
  assert.equal((await f.close()).reason,"release_not_open");
  f.item.status="done";

  assert.equal((await f.manage("record",{results:[{...applied,outcome:"rolled_back"}]})).state,"recorded");
  assert.equal((await finish()).reason,"release_unfinished");
  assert.equal((await f.manage("record",{results:[{...applied,outcome:"excluded"}]})).reason,"follow_up_required");
  assert.equal((await f.manage("record",{results:[applied]})).state,"recorded");
  assert.equal((await f.call("item_progress",{itemNumber:300})).release.items[0].state,"applied");
  assert.equal((await finish()).state,"completed");
});

// 2027-01-01: 운영에 켜지고 휴대폰 확인만 남은 여행 배포 Item 5개가 저마다 사흘 뒤까지 기다렸다.
test("A live release that only awaits a phone check hands it to the newer live release and closes",async t => {
  const f=await bundleFixture(t);
  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  await f.manage("open",{project:"여행"});
  await f.close();
  await f.manage("lock",{candidate:f.commit});
  const phone=()=>f.call("advance_item",{...lookAgain(48,"소유자의 휴대폰 확인"),itemNumber:300,expectedVersion:f.bundle.version});
  const carry=followUpItem=>f.manage("record",{results:[{itemNumber,outcome:"carried",note:"휴대폰에서 겹침 표시",...(followUpItem ? {followUpItem} : {})}]});
  const newer=f.add(301,"in_progress");
  assert.equal((await f.call("release_bundle",{action:"open",itemNumber:301,project:"여행"})).state,"open");
  f.sql("INSERT INTO runtime_release_entry SELECT scope,?,'fix-303',303,commit_id,change,post_check,extra,'loaded',loaded_at,NULL,NULL,NULL,NULL FROM runtime_release_entry RETURNING item",newer.uid);
  assert.equal((await f.call("release_bundle",{action:"lock",itemNumber:301,candidate:f.commit})).state,"locked");
  // 새 배포가 운영에 켜지기 전에는 넘기지 않고, 따로 기다리는 것도 막지 않는다.
  assert.equal((await carry(301)).reason,"carry_target_required");
  assert.equal((await phone()).state,"waiting");

  const live=await f.call("release_bundle",{action:"record",itemNumber:301,results:[{itemNumber:303,outcome:"applied",note:"운영에서 확인"}]});
  assert.deepEqual(live.olderReleases,[{releaseItem:300,items:[itemNumber]}]);
  const refused=await phone();
  assert.deepEqual([refused.reason,refused.releaseItem],["carry_to_newer_release",301]);
  for (const wrong of [undefined,300,303]) assert.equal((await carry(wrong)).reason,"carry_target_required");
  assert.equal((await carry(301)).state,"recorded");
  assert.equal((await f.call("complete_existing_item",{itemNumber:300,expectedVersion:f.bundle.version,basis:"남은 확인을 301로 넘김"})).state,"completed");
  const kept=(await f.call("item_progress",{itemNumber:301})).release.items.find(entry=>entry.itemNumber===itemNumber);
  assert.deepEqual([kept.state,kept.postDeployCheck],["loaded","배포 Item 300에서 넘어온 확인: 휴대폰에서 겹침 표시"]);
  assert.equal((await f.call("complete_existing_item",{itemNumber:301,expectedVersion:newer.version,basis:"끝"})).reason,"release_unfinished");
});

// 배포가 하루 넘게 밀린 사이 끝난 수정이 다음 묶음으로만 가서 한 번 더 배포해야 했다(2026-12-27 Item 270·276).
test("Fixes finished after the lock ship with a release that has not gone out or is redeployed, and its first live fix wakes waiting Items",async t => {
  const f=await bundleFixture(t), later="e".repeat(40);
  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  await f.manage("open",{project:"여행"});
  await f.close();
  assert.equal((await f.manage("lock",{candidate:f.commit,takeIn:[303]})).reason,"not_in_next_bundle");
  assert.equal((await f.manage("lock",{candidate:f.commit})).state,"locked");
  f.add(301); f.add(303,"in_progress"); f.add(304,"in_progress");
  await f.call("release_bundle",{action:"open",itemNumber:301,project:"여행"});
  await f.call("register_chat_goal",{goalId:"next-goal",revision:1,objective:"Next",requiredTestIds:["proof"],chatId,itemNumber:301});
  f.report({commit:later,testsPassed:true,tests:"13 passed"});
  f.sql("UPDATE runtime_assignment SET goal='next-goal' WHERE instr(reply,?)>0 RETURNING goal",later);
  const load=number=>f.call("complete_existing_item",{itemNumber:number,expectedVersion:3,basis:"묶음 브랜치 시험 통과",release:{...f.release,releaseItem:301,commit:later}});
  const loaded=await load(303);
  assert.equal(loaded.state,"completed",JSON.stringify(loaded));
  assert.match(loaded.next,/배포 Item 300[\s\S]*takeIn/u);
  await load(304);
  await f.call("release_bundle",{action:"ready",itemNumber:301});

  const refused=await f.manage("lock",{candidate:later});
  assert.deepEqual([refused.reason,refused.items,refused.releaseItem],["finished_fixes_waiting",[303,304],301]);
  assert.equal((await f.manage("lock",{candidate:later,takeIn:[]})).state,"locked");
  const bundles=()=>f.sql("SELECT item_number,bundle FROM runtime_release_entry ORDER BY item_number").map(row=>[row.item_number,row.bundle.slice(-3)]);
  assert.deepEqual(bundles(),[[itemNumber,"300"],[303,"301"],[304,"301"]]);
  assert.equal((await f.manage("lock",{candidate:later,takeIn:[303]})).release.candidate,later);
  assert.deepEqual(bundles(),[[itemNumber,"300"],[303,"300"],[304,"301"]]);
  assert.notEqual(f.sql("SELECT requested_at FROM runtime_release_bundle WHERE item_number=301")[0].requested_at,null);

  // 일부를 운영에서 확인한 뒤 다시 배포할 때도 실을 수 있고, 확인을 적은 시각에 기다리던 Item이 깨어난다.
  const waiting=f.add(302,"waiting");
  waiting.wait={text:`Agent-One [item:300:${f.bundle.uid}] 끝나면 재개`,at:Date.now()-1000};
  const woke=()=>f.deliveries.filter(delivery=>/waited_item_deployed/u.test(delivery.text)).length;
  const pass=async()=>{ f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  await pass();
  assert.equal(woke(),0);
  const applied=number=>f.manage("record",{results:[{itemNumber:number,outcome:"applied",note:"운영에서 확인"}]});
  assert.equal((await applied(itemNumber)).state,"recorded");
  await pass(); await pass();
  assert.equal(woke(),1);
  assert.equal((await f.manage("lock",{candidate:later,takeIn:[304]})).state,"locked");
  assert.equal(f.sql("SELECT requested_at FROM runtime_release_bundle WHERE item_number=301")[0].requested_at,null);
  assert.deepEqual((await f.call("item_progress",{itemNumber:300})).release.items.map(entry=>[entry.itemNumber,entry.state]),[[itemNumber,"applied"],[303,"loaded"],[304,"loaded"]]);
});

test("The release Item's chat wakes a day after the first fix or right away when asked, and a waiting Item learns the fix is not live",async t => {
  const f=await bundleFixture(t);
  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  await f.manage("open",{project:"여행"});
  const waiting=f.add(302,"waiting");
  waiting.wait={text:`Agent-One [item:${itemNumber}:${f.item.uid}] 끝나면 재개`,at:Date.now()};
  assert.equal((await f.manage("ready")).reason,"bundle_empty");
  await f.close();
  f.bundle.updatedAt=Date.now()-3*86_400_000;
  const woke=pattern=>f.deliveries.filter(delivery=>pattern.test(delivery.text));
  const pass=async()=>{ f.restart(); await f.reconcile(); f.recoveryDue(); await f.reconcile(); };
  await pass();
  assert.equal(woke(/배포할 때가 된 것/u).length,0);
  assert.equal(woke(/planned_stale/u).length,0);
  assert.match(woke(/waited_item_done/u)[0].text,/아직 운영에는 없습니다\(배포 Item 300\)/u);

  f.sql("UPDATE runtime_release_entry SET loaded_at=loaded_at-90000000 RETURNING item");
  await pass(); await pass();
  assert.equal(woke(/release_due/u).length,1);
  assert.match(woke(/release_due/u)[0].text,/배포 Item 300[\s\S]*lock으로 잠그세요/u);
  assert.equal((await f.manage("ready")).state,"release_requested");
  await pass(); await pass();
  assert.equal(woke(/release_requested/u).length,1);
});

test("Fixes bots found wait for the next release, and one fix a person asked for or the owner's word ships them",async t => {
  const f=await bundleFixture(t);
  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  await f.manage("open",{project:"여행"});
  f.release.foundByBots=true;
  const closed=await f.close();
  assert.equal(closed.state,"completed",JSON.stringify(closed));
  assert.match(closed.next,/이것 때문에 배포를 시작하지 않습니다/u);
  assert.equal(closed.release.items[0].foundByBots,true);
  const requested=()=>f.sql("SELECT requested_at FROM runtime_release_bundle")[0].requested_at;
  const held=await f.manage("ready");
  assert.deepEqual([held.state,held.reason,held.deployBy],["rejected","only_bot_findings",closed.release.deployBy]);
  assert.equal(requested(),null);
  assert.equal((await f.manage("ready",{ownerAsked:true})).state,"release_requested");
  f.sql("UPDATE runtime_release_bundle SET requested_at=NULL RETURNING item");
  f.sql(`INSERT INTO runtime_release_entry(scope,bundle,item,item_number,commit_id,change,post_check,state,loaded_at)
    SELECT scope,bundle,'fix-303',303,commit_id,change,post_check,'loaded',loaded_at+1 FROM runtime_release_entry RETURNING item`);
  assert.equal((await f.manage("ready")).state,"release_requested");
  assert.ok(requested());
});

test("An Item's first assignment says who asked for it, and closing the Item leaves the person's request open",async t => {
  const f=await bundleFixture(t);
  await f.manage("open",{project:"여행"});
  const assign=(input={})=>f.call("assign_role",{goalId:"bundle-goal",revision:1,role:"software_pm",assignmentId:"build-1",skill:"tdd",criteria:["proof"],instructions:"Build",...input});
  await f.call("owner_requests",{add:{words:"사진이 나오게 해줘",askedAt:"2026-12-15",project:"여행"}});
  const held=await assign({notRequested:{kind:"found",why:"확인 중 찾음"}});
  assert.deepEqual([held.reason,held.requests[0].words],["owner_request_waiting","사진이 나오게 해줘"]);
  assert.equal((await f.call("owner_requests",{link:{id:1,itemNumber}})).requests[0].itemNumber,itemNumber);
  const sent=await assign();
  assert.ok(["sent","waiting"].includes(sent.state),JSON.stringify(sent));
  f.sql("DELETE FROM runtime_assignment RETURNING goal");
  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  const closed=await f.close();
  assert.equal(closed.state,"completed",JSON.stringify(closed));
  assert.deepEqual(closed.ownerRequests.map(entry=>[entry.itemNumber,entry.stage]),[[itemNumber,"next"]]);
  assert.equal((await f.call("owner_requests",{settle:{id:1,outcome:"works",checked:"봤음"}})).reason,"not_in_production");
});

test("A lost close response settles the bundle entry on retry, and fixes of a release Item the owner closed move to the next bundle",async t => {
  const f=await bundleFixture(t);
  f.report({commit:f.commit,testsPassed:true,tests:"12 passed"});
  await f.manage("open",{project:"여행"});
  f.loseWrite=true;
  await f.close();
  f.loseWrite=false;
  assert.equal(f.item.status,"done");
  const state=()=>f.sql("SELECT state,bundle FROM runtime_release_entry").map(row=>({...row}));
  if (state()[0].state==="pending") assert.equal((await f.manage("lock",{candidate:f.commit})).reason,"load_unconfirmed");
  assert.equal((await f.close()).state,"completed");
  assert.deepEqual(state(),[{state:"loaded",bundle:"synthetic-item-300"}]);
  f.bundle.status="done";
  f.add(301);
  assert.equal((await f.call("release_bundle",{action:"open",itemNumber:301,project:"여행"})).state,"open");
  assert.deepEqual(state(),[{state:"loaded",bundle:"synthetic-item-301"}]);
});

// 묶음 브랜치에서 여러 수정을 함께 시험한 PM은 배포 Item의 목표에 한 번만 회신한다(2026-12-22 Item 225·227·180).
test("One PM reply on the release Item's goal lets another Item's fix close into the bundle",async t => {
  const f=await bundleFixture(t), scope=JSON.stringify(["owner","project","library"]);
  await f.manage("open",{project:"여행"});
  await f.call("register_chat_goal",{goalId:"release-goal",revision:1,objective:"Release",requiredTestIds:["proof"],chatId,itemNumber:300});
  f.report({commit:f.commit,testsPassed:"true",testSummary:"묶음 브랜치에서 모두 통과"});
  f.sql("UPDATE runtime_assignment SET goal='other-goal' WHERE scope=? RETURNING goal",scope);
  assert.equal((await f.close()).reason,"release_commit_unverified");
  f.sql("UPDATE runtime_assignment SET goal='release-goal' WHERE scope=? RETURNING goal",scope);
  assert.equal((await f.close()).state,"completed");
});

test("A goal counts as releasing only while its Item's locked bundle or last NAS deployment is unfinished",t=>{
  const f=fixture(t);
  using db=f.openDatabase();
  const items=openItemProgress({db,scope:"synthetic",call:f.callOrca,nativeSession:chatId,secretary:()=>({botId}),transaction:change=>change()});
  db.prepare("INSERT INTO runtime_item_goal_link VALUES('synthetic','release','release-item')").run();
  assert.equal(items.releasingGoal("synthetic","release"),false);
  const deployed=state=>db.prepare(`INSERT INTO runtime_nas_request(scope,project,item,item_uid,chat,bot,candidate,request_id,baseline,last_state)
    VALUES('synthetic','travel',1,'release-item','chat','bot',?,?,'{}',?)`).run(state,state,state);
  const seen=["running","recovery_required","failed","deployed"].map(state=>{ deployed(state); return items.releasingGoal("synthetic","release"); });
  assert.deepEqual(seen,[false,true,true,false]);
  db.prepare("INSERT INTO runtime_release_bundle(scope,item,item_number,project,state) VALUES('synthetic','release-item',1,'여행','locked')").run();
  assert.equal(items.releasingGoal("synthetic","release"),true);
  assert.equal(items.releasingGoal("synthetic","other"),false);
  db.exec("UPDATE runtime_release_bundle SET state='done'");
  assert.equal(items.releasingGoal("synthetic","release"),false);
});

// 이슈 317: 자동 복구는 실질 변화 없이 정한 횟수를 넘겨 되풀이하지 않는다.
async function idleLoop(t) {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  await f.call("register_chat_goal",{goalId:"idle-goal",revision:1,objective:"Synthetic idle goal",requiredTestIds:["bytes"],chatId});
  f.turn="done";
  f.item.updatedAt=Date.now()-2*60_000;
  f.page=()=>({botId,items:structuredClone(f.items)});
  f.event=(actor,kind="commented",data={text:"note"})=>{
    f.item.version++; f.item.lastEventId="e"+f.item.version; f.item.updatedAt=Date.now();
    f.events.push({id:f.item.lastEventId,kind,actor,data,at:Date.now()});
  };
  // 깨울 때마다 비서가 일반 댓글만 남기는 상황을 되풀이한다. 30분 넘게 조용할 때의 확인은 섞이지 않게 3분씩 넘긴다.
  f.spin=async (steps=9)=>{
    for (let step=0; step<steps; step++) {
      const before=f.deliveries.length;
      await f.reconcile();
      if (f.deliveries.length>before) f.event({kind:"bot",botId,chatId});
      t.mock.timers.tick(3*60_000);
    }
  };
  return f;
}
const statuses=f=>{
  using db=f.openDatabase();
  return db.prepare("SELECT turn_status status FROM runtime_item_recovery ORDER BY rowid").all().map(row=>row.status);
};

test("Unchanged recovery turns stop after three and a bot comment does not rearm them",async t => {
  const f=await idleLoop(t);
  await f.spin();
  assert.equal(f.deliveries.length,3);
  assert.equal(statuses(f).at(-1),"recovery_exhausted");
  assert.ok(f.writes.every(write=>write.status!=="needs-you"));
  f.restart();
  await f.spin(3);
  assert.equal(f.deliveries.length,3);
});

for (const [name,change] of [
  ["an owner comment",f=>f.event({kind:"owner"})],
  ["a new dispatch",f=>{ f.item.links.push({kind:"dispatch",state:"completed",ref:"fresh-work"}); f.event({kind:"bot",botId,chatId},"linked"); }],
  ["a scheduled wake",f=>f.event({kind:"bot",botId,chatId},"wait_ended",{id:wakeId,chatId})]
]) test("Exhausted recovery is rearmed by "+name,async t => {
  const f=await idleLoop(t);
  await f.spin();
  assert.equal(f.deliveries.length,3);
  change(f);
  await f.spin();
  assert.equal(f.deliveries.length,6);
});

test("Repeated unchanged retries of one request end after three turns and failures after five",async t => {
  for (const [name,outcomes,expected] of [
    ["unchanged",[],3],
    ["failures between successes",["failure","refused","interruption","success","failure","failure"],6]
  ]) await t.test(name,async t => {
    t.mock.timers.enable({apis:["Date"],now:Date.now()});
    const f=fixture(t);
    await f.call("advance_item",{...noWake,failedFollowupId:"capped-original"});
    f.recoveryOutcome=index=>outcomes[index]==="refused" ? {status:"refused"} : {status:"done",outcome:outcomes[index] ?? "success"};
    for (let step=0; step<20; step++) { await f.reconcile(); t.mock.timers.tick(2*60*60_000); }
    assert.equal(f.deliveries.length,expected);
    assert.equal(statuses(f).at(-1),"recovery_exhausted");
    assert.equal((await f.call("item_progress",{itemNumber})).state,"recovery_exhausted");
  });
});

test("An accumulated retry row from before the cap is closed without sending",async t => {
  const f=fixture(t);
  await f.call("advance_item",{...noWake,failedFollowupId:"legacy-original"});
  f.updateRecoveryDetails(JSON.stringify({failedFollowupId:"legacy-original",recoveryAttempt:33,
    priorRecoveryRequest:"legacy-request",priorRecoveryResult:"turn_finished_without_item_progress"}));
  await f.reconcile();
  await f.reconcile();
  assert.equal(f.deliveries.length,0);
  assert.deepEqual(statuses(f),["recovery_exhausted"]);
});

test("The exhausted reason is shown on the Item once without asking the owner or rearming",async t => {
  const f=await idleLoop(t);
  await f.spin();
  const noted=()=>f.writes.filter(write=>write.body?.includes("자동 복구를 멈췄습니다"));
  await f.finishTurn();
  await f.finishTurn();
  assert.equal(noted().length,1);
  assertPaused(f);
  await f.spin(3);
  assert.equal(f.deliveries.length,3);
});

const notes=f=>f.writes.filter(write=>write.body?.includes("자동 복구를 멈췄습니다"));
const passes=async (t,f,steps,gap=2*60*60_000)=>{
  for (let step=0; step<steps; step++) { await f.reconcile(); t.mock.timers.tick(gap); }
};
async function exhaustedRequest(t,outcomes=[]) {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  await f.call("advance_item",{...noWake,failedFollowupId:"first-original"});
  f.recoveryOutcome=index=>({status:"done",outcome:outcomes[index] ?? "success"});
  await passes(t,f,12);
  return f;
}

test("A new failed request ID cannot restart counting on an unchanged Item",async t => {
  const f=await exhaustedRequest(t);
  assert.equal(f.deliveries.length,3);
  for (let n=0; n<8; n++) {
    await f.call("advance_item",{...noWake,expectedVersion:f.item.version,failedFollowupId:"renamed-"+n});
    await passes(t,f,3);
  }
  assert.equal(f.deliveries.length,3);
});

test("A new failed request ID during each turn does not extend the three turns",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  for (let n=0; n<20; n++) {
    await f.call("advance_item",{...noWake,expectedVersion:f.item.version,failedFollowupId:"per-turn-"+n});
    await passes(t,f,1);
  }
  assert.ok(f.deliveries.length<=5,String(f.deliveries.length));
});

test("An advance without a failed request ID sends nothing after the cap",async t => {
  const f=await exhaustedRequest(t);
  await f.call("advance_item",noWake);
  await passes(t,f,6);
  assert.equal(f.deliveries.length,3);
});

test("A failed quiet check after three unchanged turns retries in 30 seconds and the reason stays noted once",async t => {
  const f=await idleLoop(t);
  await f.spin();
  await f.finishTurn();
  assert.equal(notes(f).length,1);
  f.recoveryOutcome=index=>({status:"done",outcome:index>=3 && index%2 ? "failure" : "success"});
  t.mock.timers.tick(5*60*60_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,4);
  t.mock.timers.tick(30_000);
  await f.reconcile();
  t.mock.timers.tick(30_000);
  await f.reconcile();
  assert.equal(f.deliveries.length,5);
  for (let step=0; step<12; step++) {
    await f.finishTurn();
    t.mock.timers.tick(5*60*60_000);
    await f.reconcile();
    t.mock.timers.tick(60_000);
    await f.reconcile();
  }
  assert.equal(notes(f).length,1);
  const settled=f.deliveries.length;
  await passes(t,f,6,5*60*60_000);
  assert.equal(f.deliveries.length,settled);
});

test("Two accumulated rows of one Item leave one reason",async t => {
  const f=fixture(t);
  for (const id of ["legacy-one","legacy-two"]) await f.call("advance_item",{...noWake,failedFollowupId:id});
  f.updateRecoveryDetails(JSON.stringify({recoveryAttempt:33,priorRecoveryRequest:"legacy-request",
    priorRecoveryResult:"turn_finished_without_item_progress"}));
  await f.reconcile();
  await f.finishTurn();
  await f.finishTurn();
  assert.equal(f.deliveries.length,0);
  assert.equal(notes(f).length,1);
});

test("A successful deployment of the awaited Item wakes an exhausted Item and counts again",async t => {
  const f=await exhaustedRequest(t,["failure","failure","failure","success","failure","failure"]);
  assert.equal(f.deliveries.length,6);
  const other={...structuredClone(f.item),uid:"synthetic-other-item",number:212};
  f.items.push(other);
  f.page=()=>({botId,items:structuredClone(f.items.filter(item=>item.number===itemNumber))});
  await f.call("advance_item",{...noWake,expectedVersion:f.item.version,waitForItem:212,waitResult:{result:"deployed",what:"그 배포"}});
  {
    using db=f.openDatabase();
    db.prepare(`INSERT INTO runtime_nas_request(scope,project,item,item_uid,chat,bot,candidate,request_id,baseline,last_state,updated_at)
      SELECT scope,'v3',212,?,chat,bot,?,'awaited-deploy','{}','deployed',? FROM runtime_item_recovery LIMIT 1`)
      .run(other.uid,"a".repeat(40),Date.now()+1);
  }
  f.recoveryOutcome=index=>({status:"done",outcome:index===6 ? "failure" : "success"});
  await passes(t,f,2,60_000);
  assert.match(f.deliveries[6]?.text ?? "",/waited_item_deployed/u);
  await passes(t,f,12);
  assert.equal(f.deliveries.length,10);
});
