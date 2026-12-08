// 기존 NAS 경로에 결속된 후보와 원래 배포 요청의 중복 방지를 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempDisposableSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {tmpdir} from "node:os";
import {DatabaseSync} from "node:sqlite";
import {openNasDeployment,parseDeploymentReply,runDeploymentCommand} from "../../packages/runtime/nas-deployment.mjs";

const candidate = "a".repeat(40), current = "b".repeat(40), rid = "1".repeat(32);
const input = {itemNumber:126,expectedVersion:7,project:"v2",candidate};
function fixture(t) {
  const dir = mkdtempDisposableSync(join(tmpdir(),"nas-deployment-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => {db.close(); dir.remove();});
  const item = {uid:"item-126",number:126,version:7,status:"in_progress",chat:{id:"chat-v2"},
    owner:{botId:"biseo"},assignee:{botId:"biseo"}};
  const route = {chat:"chat-v2",bot:"biseo",readerRoot:resolve("."),python:process.execPath,anchoredSubmit:true,approved:{[candidate]:{
    itemUid:item.uid,main:current,active:current,localReport:dir.path+"/checks.json",checkout:resolve("candidate")}}};
  const write = (config={v2:route}) => writeFileSync(join(dir.path,"nas-deployment.json"),JSON.stringify(config));
  write();
  const state={item,route,write,calls:[],lost:false,baseline:current};
  function open(session="chat-v2"){
    return openNasDeployment({dir:dir.path,db,scope:"scope",nativeSession:session,makeId:()=>rid,
      orca:async()=>({ok:true,result:{item:structuredClone(item)}}),
      command:async (registered,action,parameters)=>{
        state.calls.push({registered,action,parameters});
        if(action==="baseline") return {main:state.baseline,active:current};
        if(action==="submit" && state.lost) throw Error("lost admission response");
        return {request_id:parameters.requestId,sha:candidate,status:action==="status"?"succeeded":"running"};
      }});
  }
  return {...state,state,open};
}

test("a fixed preapproved candidate is submitted once, recovered after restart, and watched in its original chat",async t=>{
  const f=fixture(t);
  const preflight=await f.open().preflight(input);
  assert.equal(preflight.state,"connected");
  assert.equal(preflight.submissionEnabled,true);
  f.state.lost=true;
  const results=await Promise.all([f.open().submit(input),f.open().submit(input)]);
  assert.ok(results.every(row=>row.requestId===rid));
  assert.equal(f.calls.filter(x=>x.action==="submit").length,1);
  assert.equal(f.calls.find(x=>x.action==="submit").parameters.main,current);
  assert.equal(f.calls.find(x=>x.action==="submit").parameters.active,current);
  assert.equal(f.calls.find(x=>x.action==="submit").parameters.checkout,resolve("candidate"));
  const stored=(await f.open().replyRoutes())[0];
  assert.equal(stored.chat,"chat-v2");
  assert.equal(stored.source,"v2-local-direct");
  f.write({v2:{...f.route,python:undefined}});
  assert.equal((await f.open().submit(input)).requestId,rid);
  assert.equal(f.calls.filter(x=>x.action==="submit").length,1);
  assert.deepEqual(await f.open().status({...input,requestId:rid}),
    {state:"succeeded",terminal:true,reference:rid,requestId:rid,originalClientRequestId:rid,candidate});
});

test("missing Python keeps legacy reads available but does not admit new deployment requests",async t=>{
  const f=fixture(t);
  f.write({v2:{...f.route,python:undefined,history:{[rid]:{itemUid:f.item.uid,candidate}}}});
  const runtime=f.open();
  const preflight=await runtime.preflight(input);
  assert.equal(preflight.state,"connected");
  assert.equal(preflight.submissionEnabled,false);
  assert.equal((await runtime.status({...input,requestId:rid})).state,"succeeded");
  assert.equal((await runtime.submit(input)).state,"submission_not_enabled");
  assert.deepEqual(f.calls.map(call=>call.action),["baseline","status"]);
  assert.deepEqual(await runtime.replyRoutes(),[]);

  f.write({v2:{...f.route,python:"python"}});
  assert.equal((await runtime.preflight(input)).state,"deployment_not_registered");
  assert.equal((await runtime.submit(input)).state,"deployment_not_registered");
  assert.deepEqual(await runtime.replyRoutes(),[]);
  await assert.rejects(runDeploymentCommand({project:"v2",readerRoot:resolve(".")},"submit",
    {requestId:rid,candidate}),/absolute Python executable/);
});

test("unregistered projects, stale items, unapproved candidates and changed baselines never submit",async t=>{
  const f=fixture(t);
  assert.equal((await f.open().preflight({...input,project:"v4"})).state,"deployment_not_registered");
  await assert.rejects(f.open("another-chat").submit(input),/original authenticated/);
  assert.equal((await f.open().submit({...input,expectedVersion:6})).state,"item_changed");
  assert.equal((await f.open().submit({...input,candidate:current})).state,"candidate_not_registered");
  f.state.baseline="c".repeat(40);
  assert.equal((await f.open().submit(input)).state,"baseline_changed");
  assert.equal(f.calls.some(x=>x.action==="submit"),false);
  assert.equal((await f.open().replyRoutes()).length,0);
});

test("a NAS reply preserves each project's success and failure semantics and rejects a different request or candidate",()=>{
  const sample={candidate,requestId:rid};
  assert.deepEqual(parseDeploymentReply({...sample,project:"v3"},{request_id:rid,sha:candidate,state:"rolled_back"}),
    {state:"rolled_back",terminal:true,reference:rid});
  assert.equal(parseDeploymentReply({...sample,project:"travel"},{kind:"travel-delivery",nonce:rid,request_id:rid,
    sha:candidate,state:"recovery_required"}).terminal,true);
  assert.throws(()=>parseDeploymentReply({...sample,project:"v2"},{request_id:rid,sha:current,status:"succeeded"}),/candidate/);
  assert.throws(()=>parseDeploymentReply({...sample,project:"v3"},{request_id:"2".repeat(32),sha:candidate,state:"succeeded"}),/request/);
});
