// 합성 Orca Item과 등록 사건으로 비서의 운영 상태 전환을 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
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
  const callOrca = async (args, bytes) => {
    const arg = flag => args[args.indexOf(flag)+1];
    state.calls.push(args);
    switch (args.slice(0, args[0] === "bot" ? 3 : 2).join(" ")) {
      case "bot item show": return ok(structuredClone({item,events:state.events}));
      case "automations show":
        if (state.readError) throw Error("automation lookup failed");
        return ok({automation:structuredClone(automation)});
      case "automations runs": return ok({runs:structuredClone(state.runs),nextCursor:state.nextCursor});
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
  const deps = {archive,environment:"windows-native",nativeSession:chatId,callOrca};
  let runtime = openRuntime(config,root.path,deps);
  t.after(() => { runtime.close(); root.remove(); });
  return Object.assign(state,{
    call:(action,input) => runtime.execute("producer",action,input),
    restart:() => { runtime.close(); runtime=openRuntime(config,root.path,deps); },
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
