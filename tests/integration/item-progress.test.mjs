// 합성 Orca Item과 등록 사건으로 비서의 운영 상태 전환을 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { receiveRegisteredItemReply } from "../../packages/runtime/registered-item-replies.mjs";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

const itemNumber = 127, wakeId = "synthetic-deploy-001", chatId = "synthetic-secretary-chat";
const botId = "synthetic-secretary-bot";
const ok = result => ({ok:true,result});
const attempts = ["Official buying power and positions returned HTTP 200",
  "Official transactions returned their last page without an opening balance"];
const noWake = {itemNumber,expectedVersion:8,wakeId:"",nextActions:[],attempts,
  missing:"Settled cash at the reference time remains unproven",
  prerequisite:"An authorized record of the opening settled balance"};

function fixture(t) {
  const root = mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-item-"));
  const item = {uid:"synthetic-item",number:itemNumber,version:8,status:"in_progress",
    owner:{botId},assignee:{kind:"bot",botId},chat:{id:chatId},links:[],wait:null};
  const automation = {id:wakeId,name:"Production deploy",enabled:true,once:{by:Date.now()+60_000},
    on:[{source:"github",event:"workflow_run.completed"}],bot:{botId,runsIn:"chat",chat:{sessionId:chatId}}};
  const state = {item,automation,runs:[],events:[],calls:[],writes:[]};
  state.deliveries = [];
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
      case "bot item show": return ok(structuredClone({item,events:state.events}));
      case "automations show":
        if (state.readError) throw Error("automation lookup failed");
        return ok({automation:structuredClone(automation)});
      case "automations runs": return ok({runs:structuredClone(state.runs),nextCursor:state.nextCursor});
      case "agent send":
        assert.equal(arg("--retry-request"),state.deliveries[0].requestId);
        return replyTo(state.deliveries[0]);
      case "bot item set": {
        state.beforeWrite?.(item);
        if (Number(arg("--expected-version")) !== item.version) return {ok:false,error:{code:"item_changed"}};
        const status = arg("--status");
        item.status = status === "in-progress" ? "in_progress" : status;
        item.wait = status === "waiting" ? {text:bytes.toString(),at:Date.now()} : null;
        item.version++;
        item.lastEventId = "e"+item.version;
        state.writes.push({status,body:bytes?.toString()});
        return ok({item:structuredClone(item),eventId:item.lastEventId});
      }
      default: throw Error("Unexpected Orca operation: "+args.join(" "));
    }
  };
  const config = {ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",
    origin:"https://example.invalid",report:{runId:"run_fixture",senderHandle:"term_fixture"},
    roleProfiles:[{roleId:"secretary",ownerId:"owner",botId,provider:"codex",model:"fixture",effort:"fixture",
      displayName:"Secretary",memoryRef:"fixture",permissionRef:"fixture",projectRevision:"fixture"}]};
  const archive = createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:root.path},"owner");
  const deps = {archive,environment:"windows-native",nativeSession:chatId,callOrca,sendItemRecovery};
  let runtime = openRuntime(config,root.path,deps);
  t.after(() => { runtime.close(); root.remove(); });
  return Object.assign(state,{
    call:(action,input) => runtime.execute("producer",action,input),
    reconcile:() => runtime.reconcileWakes(),
    recoveryDue:() => {
      using db = new DatabaseSync(join(root.path,"runtime.sqlite"));
      db.exec("UPDATE runtime_item_recovery SET checked_at=0");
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
    restart:({legacyRecovery=false}={}) => {
      runtime.close();
      if (legacyRecovery) {
        using db = new DatabaseSync(join(root.path,"runtime.sqlite"));
        if (db.prepare("SELECT 1 FROM pragma_table_info('runtime_item_recovery') WHERE name='rearm_after'").get())
          db.exec("ALTER TABLE runtime_item_recovery DROP COLUMN rearm_after");
      }
      runtime=openRuntime(config,root.path,deps);
    },
    link:() => item.links.push({kind:"automation",ref:wakeId,active:true})
  });
}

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
  assert.equal(result.state,"blocked_no_wake");
  assert.equal(result.missing,noWake.missing);
  assert.equal(result.userAction,"none");
  assert.equal(f.item.status,"planned");
  assert.match(f.writes[0].body,/blocked_no_wake/);
  f.restart();
  assert.deepEqual(await f.call("item_progress",{itemNumber}),result);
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
    missing:"The same dependency still has no official read"})).state,"blocked_no_wake");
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
  assert.equal((await f.call("advance_item",noWake)).state,"blocked_no_wake");
  assert.equal((await f.registerReply(requestId)).state,"accepted");
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version})).state,"recovery_queued");
  await f.reconcile();
  await f.reconcile();
  assert.equal(f.deliveries.length,2);
  assert.notEqual(f.deliveries[0].requestId,f.deliveries[1].requestId);
});

test("A new completed specialist report rearms an already Planned Item after restarting the viewer",async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f=fixture(t);
  assert.equal((await f.call("advance_item",noWake)).state,"recovery_queued");
  await f.reconcile();
  assert.equal((await f.call("advance_item",noWake)).state,"blocked_no_wake");
  assert.equal(f.item.status,"planned");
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
  assert.equal((await f.call("advance_item",{...noWake,expectedVersion:f.item.version})).state,"blocked_no_wake");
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
  assert.equal((await f.call("advance_item",noWake)).state,"blocked_no_wake");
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
  assert.equal((await f.call("advance_item",noWake)).state,"blocked_no_wake");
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
