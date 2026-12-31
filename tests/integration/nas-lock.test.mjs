// 프로젝트가 달라도 같은 NAS에는 배포를 하나씩만 접수하고 다음 차례를 깨우는지 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempDisposableSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {tmpdir} from "node:os";
import {DatabaseSync} from "node:sqlite";
import {openNasDeployment, presendRejection} from "../../packages/runtime/nas-deployment.mjs";

const travelCandidate = "e".repeat(40);
const base = "b".repeat(40), v2Candidate = "a".repeat(40), v3Candidate = "c".repeat(40), v2Next = "d".repeat(40), otherV2 = "f".repeat(40);

test("a web deployment waits while a long script step is still running on the same NAS",async t=>{
  const f=fixture(t);
  const deployment=f.open("chat-v3");
  f.db.exec("CREATE TABLE runtime_nas_script_run (project TEXT,item INTEGER,state TEXT,started_at INTEGER)");
  f.db.prepare("INSERT INTO runtime_nas_script_run VALUES('v2',126,'still_running',?)").run(f.state.clock);
  f.state.clock+=14*60_000;
  const held=await deployment.submit(f.v3);
  assert.deepEqual([held.state,held.blockingProject,held.blockingItem],["nas_busy","v2",126]);
  await deployment.reconcileQueue();
  assert.deepEqual([f.state.submits,f.state.sent],[[],[]]);
  // 다시 확인하지 않은 채 2시간이 지나면 기다리던 대화를 깨운다.
  f.state.clock+=2*60*60_000;
  await deployment.reconcileQueue();
  assert.equal(f.state.sent.length,1);
  await deployment.submit(f.v3);
  assert.deepEqual(f.state.submits,["v3"]);
});

function fixture(t, {v3Nas,travelRejects,travelCandidates=[travelCandidate]}={}) {
  const dir = mkdtempDisposableSync(join(tmpdir(),"nas-lock-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => {db.close(); dir.remove();});
  const items = {
    126:{uid:"item-v2",number:126,version:3,status:"in_progress",chat:{id:"chat-v2"},owner:{botId:"biseo"},assignee:{botId:"biseo"}},
    128:{uid:"item-v2b",number:128,version:1,status:"in_progress",chat:{id:"chat-v2b"},owner:{botId:"biseo"},assignee:{botId:"biseo"}},
    129:{uid:"item-travel",number:129,version:2,status:"in_progress",chat:{id:"chat-travel"},owner:{botId:"biseo"},assignee:{botId:"biseo"}},
    127:{uid:"item-v3",number:127,version:5,status:"in_progress",chat:{id:"chat-v3"},owner:{botId:"biseo"},assignee:{botId:"biseo"}},
  };
  const proof = (item,candidate) => ({[candidate]:{itemUid:item.uid,main:base,active:base,
    localReport:dir.path+"/checks.json",checkout:resolve("candidate")}});
  const common = {bot:"biseo",readerRoot:resolve("."),python:process.execPath,anchoredSubmit:true};
  writeFileSync(join(dir.path,"nas-deployment.json"),JSON.stringify({
    v2:{...common,approved:{...proof(items[126],v2Candidate),...proof(items[126],v2Next),...proof(items[128],otherV2)}},
    travel:{...common,nas:"other-nas",approved:Object.fromEntries(travelCandidates.map(candidate=>
      [candidate,{...proof(items[129],candidate)[candidate],bundle:dir.path+"/travel.bundle"}]))},
    v3:{...common,fixedRequestId:true,approved:proof(items[127],v3Candidate),...(v3Nas ? {nas:v3Nas} : {})},
  }));
  const state = {requests:new Map(),submits:[],rowStatesAtSubmit:[],sent:[],clock:1_000_000,ids:0,reject:travelRejects,travelIds:[]};
  const command = async (route,action,parameters) => {
    if (action==="baseline") return route.project==="travel" ? {main_sha:state.travelMain ?? base,active_release:state.travelActive ?? base} : {main:base,active:base};
    if (action==="submit" && route.project==="travel") state.travelIds.push(parameters.requestId);
    if (action==="status" && route.project==="travel" && state.statusDown) throw Error("status unavailable");
    if (action==="submit" && route.project==="travel" && state.reject)
      throw Object.assign(Error("Registered deployment command unavailable"),{exitCode:1,stdout:"",stderr:"Traceback\n"+state.reject});
    if (route.project==="travel") {
      if (action==="submit") state.requests.set(parameters.requestId,{candidate:parameters.candidate,status:"running"});
      const request=state.requests.get(parameters.requestId);
      return {kind:"travel-delivery",nonce:parameters.requestId,request_id:parameters.requestId,
        ...(request ? {sha:request.candidate,state:request.status,...(request.reason ? {reason:request.reason} : {})} : {state:"absent"})};
    }
    if (action==="submit") {
      state.submits.push(route.project);
      state.rowStatesAtSubmit.push(db.prepare("SELECT last_state FROM runtime_nas_request WHERE request_id=?").get(parameters.requestId)?.last_state ?? null);
      state.requests.set(parameters.requestId,{project:route.project,candidate:parameters.candidate,status:"building"});
    }
    const request = state.requests.get(parameters.requestId);
    if (!request) return {request_id:parameters.requestId,status:"absent",state:"absent"};
    return {request_id:parameters.requestId,sha:request.candidate,
      ...(request.project==="v2" ? {status:request.status} : {state:request.status})};
  };
  const send = async ({target,text,requestId,begin}) => {
    if (!begin()) return null;
    state.sent.push({target,text});
    return {ok:true,result:{receipt:{orcaSessionId:target.slice("orca_session_id:".length),requestId}}};
  };
  const open = session => openNasDeployment({dir:dir.path,db,scope:"scope",nativeSession:session,command,send,
    now:()=>state.clock,makeId:()=>String(++state.ids).padStart(32,"0"),
    orca:async args=>({ok:true,result:{item:structuredClone(items[Number(args[3])]),events:state.events ?? []}})});
  const v2 = {itemNumber:126,expectedVersion:3,project:"v2",candidate:v2Candidate};
  const v3 = {itemNumber:127,expectedVersion:5,project:"v3",candidate:v3Candidate};
  const travel = {itemNumber:129,expectedVersion:2,project:"travel",candidate:travelCandidate};
  const reply=(assignment,value)=>{
    db.exec("CREATE TABLE IF NOT EXISTS runtime_assignment (scope TEXT,assignment TEXT,reply TEXT)");
    db.prepare("INSERT INTO runtime_assignment VALUES('scope',?,?)").run(assignment,JSON.stringify(value));
  };
  return {state,open,v2,v3,travel,db,reply};
}

test("a second project waits while the NAS builds, and its chat is woken once the first request settles",async t=>{
  const f=fixture(t);
  const first=await f.open("chat-v2").submit(f.v2);
  assert.equal(first.state,"building");
  const second=await f.open("chat-v3").submit(f.v3);
  assert.equal(second.state,"nas_busy");
  assert.equal(second.blockingProject,"v2");
  assert.equal(second.position,1);
  assert.equal((await f.open("chat-v3").preflight(f.v3)).submissionEnabled,false);
  assert.deepEqual(f.state.submits,["v2"]);

  await f.open("chat-v2").reconcileQueue();
  assert.equal(f.state.sent.length,0);
  f.state.requests.get(first.requestId).status="succeeded";
  await f.open("chat-v2").reconcileQueue();
  await f.open("chat-v2").reconcileQueue();
  assert.equal(f.state.sent.length,1);
  assert.equal(f.state.sent[0].target,"orca_session_id:chat-v3");
  assert.match(f.state.sent[0].text,/nas_deploy_submit/);

  const third=await f.open("chat-v3").submit(f.v3);
  assert.equal(third.state,"building",JSON.stringify(third));
  assert.deepEqual(f.state.submits,["v2","v3"]);
  await f.open("chat-v2").reconcileQueue();
  assert.equal(f.state.sent.length,1);
});

test("an earlier waiter keeps its turn for thirty minutes after it is woken",async t=>{
  const f=fixture(t);
  const first=await f.open("chat-v2").submit(f.v2);
  assert.equal((await f.open("chat-v3").submit(f.v3)).state,"nas_busy");
  f.state.requests.get(first.requestId).status="succeeded";
  await f.open("chat-v2").reconcileQueue();
  // Item 126 sends another approved candidate before the woken Item 127 comes back.
  const next={...f.v2,candidate:v2Next};
  const queued=await f.open("chat-v2").submit(next);
  assert.equal(queued.state,"nas_queued",JSON.stringify(queued));
  assert.equal(queued.aheadProject,"v3");
  assert.equal((await f.open("chat-v3").submit(f.v3)).state,"building");
  assert.deepEqual(f.state.submits,["v2","v3"]);
  f.state.clock+=31*60_000;
  assert.equal((await f.open("chat-v2").submit(next)).state,"nas_busy");
});

test("a request with no stored progress stops holding the NAS after its window",async t=>{
  const f=fixture(t);
  const first=await f.open("chat-v2").submit(f.v2);
  f.state.requests.delete(first.requestId);
  assert.equal((await f.open("chat-v3").submit(f.v3)).state,"nas_busy");
  f.state.clock+=3*60*60_000;
  const later=await f.open("chat-v3").submit(f.v3);
  assert.equal(later.state,"building",JSON.stringify(later));
});

test("projects registered on different NAS hosts do not wait for each other",async t=>{
  const f=fixture(t,{v3Nas:"second-nas"});
  assert.equal((await f.open("chat-v2").submit(f.v2)).state,"building");
  assert.equal((await f.open("chat-v3").submit(f.v3)).state,"building");
});

test("an unregistered candidate takes no place in line",async t=>{
  const f=fixture(t);
  assert.equal((await f.open("chat-v2").submit(f.v2)).state,"building");
  assert.equal((await f.open("chat-v3").submit({...f.v3,candidate:"e".repeat(40)})).state,"candidate_not_registered");
  await f.open("chat-v2").reconcileQueue();
  assert.equal(f.state.sent.length,0);
});

test("a waiter that lets two turns pass leaves the line and the next waiter is woken",async t=>{
  const f=fixture(t);
  const first=await f.open("chat-v2").submit(f.v2);
  assert.equal((await f.open("chat-v3").submit(f.v3)).state,"nas_busy");
  f.state.clock+=1000;
  assert.equal((await f.open("chat-v2b").submit({itemNumber:128,expectedVersion:1,project:"v2",candidate:otherV2})).state,"nas_busy");
  f.state.requests.get(first.requestId).status="succeeded";
  const tick=async ()=>{ await f.open("chat-v2").reconcileQueue(); f.state.clock+=31*60_000; };
  await tick();
  await tick();
  assert.deepEqual(f.state.sent.map(x=>x.target),["orca_session_id:chat-v3","orca_session_id:chat-v3"]);
  await tick();
  assert.deepEqual(f.state.sent.map(x=>x.target).at(-1),"orca_session_id:chat-v2b");
  assert.equal(f.state.sent.length,3);
});

// 제출 호출이 시간초과로 끊겨 NAS가 요청을 받지 못하면(absent) 그 요청이 다음 접수를 영원히 막았다(Item 153).
test("a submission the NAS never received is sent again under the same request ID after its window",async t=>{
  const f=fixture(t);
  const command=f.state;
  const v2=f.open("chat-v2");
  // 첫 제출이 NAS에 닿기 전에 끊긴 상황: 행만 남고 NAS에는 요청이 없다.
  const realSet=command.requests.set.bind(command.requests);
  command.requests.set=()=>command.requests;
  assert.equal((await v2.submit(f.v2)).state,"absent");
  command.requests.set=realSet;
  assert.equal(f.state.submits.length,1);
  // 창 안에서는 다시 보내지 않는다.
  assert.equal((await v2.submit(f.v2)).state,"absent");
  assert.equal(f.state.submits.length,1);
  assert.equal((await v2.preflight({project:"v2",itemNumber:126})).guard.state,"prior_request_unsettled");
  f.state.clock+=16*60_000;
  const resent=await v2.submit(f.v2);
  assert.equal(resent.state,"building");
  assert.equal(resent.requestId,"0".repeat(31)+"1");
  assert.equal(f.state.submits.length,2);
  // 다시 보내는 순간에는 행이 실제로 다시 잡혀 있어야 한다(다른 프로세스가 같은 요청을 또 보내지 못한다).
  assert.deepEqual(f.state.rowStatesAtSubmit,[null,null]);
  // 다시 보낸 뒤에는 원래 요청을 따라가고 또 보내지 않는다.
  f.state.clock+=16*60_000;
  assert.equal((await v2.submit(f.v2)).state,"building");
  assert.equal(f.state.submits.length,2);
});

test("a resend whose row claim updates no row is not sent",async t=>{
  const f=fixture(t);
  const v2=f.open("chat-v2");
  const realSet=f.state.requests.set.bind(f.state.requests);
  f.state.requests.set=()=>f.state.requests;
  assert.equal((await v2.submit(f.v2)).state,"absent");
  f.state.requests.set=realSet;
  // 행 선점 UPDATE가 아무 행도 바꾸지 못하는 상황(다른 프로세스가 먼저 잡은 경우)을 만든다.
  f.db.exec("CREATE TRIGGER skip_claim BEFORE UPDATE ON runtime_nas_request WHEN NEW.last_state IS NULL BEGIN SELECT RAISE(IGNORE); END");
  f.state.clock+=16*60_000;
  assert.equal((await v2.submit(f.v2)).state,"absent");
  assert.equal(f.state.submits.length,1);
});

// 여행 접수 명령이 NAS로 보내기 전에 PC에서 거절되면(점검 보고서 형식 오류 등) 그 이유를 돌려주고 다음 접수를 막지 않는다(Item 153).
test("a submission rejected on this PC before it is sent reports why and does not hold the next submission",async t=>{
  const f=fixture(t,{travelRejects:"ValueError: Invalid optional local check"});
  const travel=f.open("chat-travel");
  const rejected=await travel.submit(f.travel);
  assert.equal(rejected.state,"submission_rejected");
  assert.equal(rejected.reason,"ValueError: Invalid optional local check");
  assert.equal(f.state.requests.size,0);
  assert.equal((await travel.preflight({project:"travel",itemNumber:129})).guard,undefined);
  f.state.reject=undefined;
  assert.equal((await travel.submit(f.travel)).state,"running");
});

test("only a travel command that exits before printing its request ID counts as rejected before sending",()=>{
  const error=(stdout,stderr="Traceback\nValueError: bad")=>({exitCode:1,stdout,stderr});
  assert.equal(presendRejection("travel",error("")),"ValueError: bad");
  assert.equal(presendRejection("travel",error("request_id="+"a".repeat(32)+"\n")),undefined);
  assert.equal(presendRejection("v2",error("")),undefined);
  assert.equal(presendRejection("travel",{exitCode:undefined,stdout:"",stderr:"x"}),undefined);
});

// 거절 이유에는 오류 이름과 설명은 남기고 SSH 키 파일 경로·IP 주소·포트만 가린다(PR 175 검수 권고).
test("a rejection reason hides SSH key paths, IP addresses and ports but keeps the cause readable",()=>{
  const reason=stderr=>presendRejection("travel",{exitCode:1,stdout:"",stderr});
  assert.equal(
    reason("Traceback\nsubprocess.TimeoutExpired: Command '['ssh', '-i', 'C:\\Users\\USER\\.ssh\\id_travel', '-p', '2222', 'deploy@192.168.0.12', 'python3']' timed out after 20 seconds"),
    "subprocess.TimeoutExpired: Command '['ssh', '-i', '<key>', '-p', '<port>', 'deploy@<ip>', 'python3']' timed out after 20 seconds");
  assert.equal(reason("ssh: connect to host 100.64.3.7 port 2222: Connection timed out"),"ssh: connect to host <ip> port <port>: Connection timed out");
  assert.equal(reason("failed: ssh -i /home/u/.ssh/id_ed25519 -o IdentityFile=~/.ssh/k2 u@10.0.0.5:2200 Port=2200"),
    "failed: ssh -i <key> -o IdentityFile=<key> u@<ip> Port=<port>");
  assert.equal(reason("OSError: key C:\\Users\\A B\\.ssh\\id_x not found"),"OSError: key <key> not found");
  // 가린 뒤에 300자로 자르므로, 자르기 전 길이로는 300자를 넘는 경로도 가려진 채 남는다.
  const long="x".repeat(260)+" ssh -i /home/user/.ssh/id_ed25519_travel_deploy_key";
  assert.equal(reason(long),"x".repeat(260)+" ssh -i <key>");
  // 공백이 든 키 경로, 붙여 쓴 포트, 콜론 표기, user@host:포트, 경로 뒤 콜론.
  assert.equal(reason("ssh -i C:\\Users\\My Name\\.ssh\\id_ed25519 -p2222 u@host:2200"),"ssh -i <key> -p<port> u@host:<port>");
  assert.equal(reason("ssh -i C:\\Users\\My Name\\keys\\k -p 22 u@h"),"ssh -i <key> -p <port> u@h");
  assert.equal(reason('ssh -i "C:\\a b\\k" -o X'),'ssh -i "<key>" -o X');
  assert.equal(reason("key C:\\Users\\u\\.ssh\\id_ed25519: Permission denied; Port: 2222"),"key <key>: Permission denied; Port: <port>");
  // 경로·주소·포트가 아닌 말은 가리지 않는다.
  assert.equal(reason("error -i not supported; retry -i 5 times; 1.2.3.4.5; 256.1.1.1"),"error -i not supported; retry -i 5 times; 1.2.3.4.5; 256.1.1.1");
  // 긴 줄도 오래 걸리지 않는다(접수 명령의 stderr는 수백 KB까지 올 수 있다).
  const started=Date.now();
  for (const line of ["C:/a".repeat(100000),"/a".repeat(100000),"IdentityFile"+" ".repeat(200000)]) reason(line);
  assert.ok(Date.now()-started<2000);
  assert.equal(reason("ValueError: Invalid optional local check: version 1.2.3 at line 4"),"ValueError: Invalid optional local check: version 1.2.3 at line 4");
});

test("a rejected submission returns the reason without connection details",async t=>{
  const f=fixture(t,{travelRejects:"TimeoutExpired: ssh -i C:/Users/USER/.ssh/id_travel -p 2222 deploy@192.168.0.12"});
  const rejected=await f.open("chat-travel").submit(f.travel);
  assert.equal(rejected.state,"submission_rejected");
  assert.equal(rejected.reason,"TimeoutExpired: ssh -i <key> -p <port> deploy@<ip>");
});

// 거절 판정은 접수 명령의 출력만 본 것이다. 같은 후보의 다음 접수는 같은 요청 ID를 써서 NAS가 두 번 배포하지 않게 한다.
test("a resubmission after a rejection on this PC reuses the rejected request ID",async t=>{
  const f=fixture(t,{travelRejects:"ValueError: Invalid optional local check"});
  const travel=f.open("chat-travel");
  const first=await travel.submit(f.travel);
  assert.equal(first.state,"submission_rejected");
  assert.equal((await travel.submit(f.travel)).state,"submission_rejected");
  f.state.reject=undefined;
  const accepted=await travel.submit(f.travel);
  assert.equal(accepted.state,"running");
  assert.equal(accepted.requestId,first.requestId);
  assert.deepEqual(f.state.travelIds,[first.requestId,first.requestId,first.requestId]);
});

test("a rejection whose NAS status cannot be read still reports the command error and keeps the request",async t=>{
  const f=fixture(t,{travelRejects:"ValueError: Invalid optional local check"});
  const travel=f.open("chat-travel");
  f.state.statusDown=true;
  const unconfirmed=await travel.submit(f.travel);
  assert.equal(unconfirmed.state,"submission_unconfirmed");
  assert.equal(unconfirmed.commandError,"ValueError: Invalid optional local check");
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM runtime_nas_request WHERE project='travel'").get().n,1);
});

// 2026-12-20 Item 224: 앱 서버 교체 스크립트가 nas_busy로 멈춘 뒤 깨움이 없어 승인 직후 "차단됨"이 붙었다.
test("a held admin script waits in the same NAS line, counts as waiting and is woken to rerun with the same approval",async t=>{
  const f=fixture(t);
  const first=await f.open("chat-v2").submit(f.v2);
  const deployment=f.open("chat-v3");
  const item={uid:"item-v3",number:127,chat:{id:"chat-v3"}};
  const sha="9".repeat(64);
  assert.equal(deployment.queuedFor(item),undefined);
  assert.equal(deployment.queueScript({},"v3",item,sha),1);
  assert.equal(deployment.queuedFor(item).candidate,"script:"+sha);
  await deployment.reconcileQueue();
  assert.equal(f.state.sent.length,0);
  f.state.requests.get(first.requestId).status="succeeded";
  await deployment.reconcileQueue();
  assert.equal(f.state.sent.length,1);
  assert.equal(f.state.sent[0].target,"orca_session_id:chat-v3");
  assert.match(f.state.sent[0].text,/nas_script_run/);
  assert.match(f.state.sent[0].text,new RegExp(sha));
  assert.doesNotMatch(f.state.sent[0].text,/nas_deploy_submit/);
  deployment.leaveScriptQueue("v3",item.uid,sha);
  assert.equal(deployment.queuedFor(item),undefined);
});

// 2026-12-23 Item 225: 배포가 실패해 이전 판으로 돌아온 뒤 같은 커밋을 다시 접수할 수 없어 내용이 같은 새 커밋을 만들었다.
test("a verified failed travel deployment is retried once under a new request ID with the same candidate",async t=>{
  const f=fixture(t);
  const travel=f.open("chat-travel");
  const first=await travel.submit(f.travel);
  assert.equal((await travel.submit({...f.travel,retryOf:first.requestId})).state,"running");
  f.state.requests.get(first.requestId).status="failed";
  f.state.travelMain=travelCandidate;
  // retryOf 없이 다시 부르면 지금처럼 원래 결과만 돌려주고 방법을 알려 준다.
  const seen=await travel.submit(f.travel);
  assert.equal(seen.state,"failed");
  assert.match(seen.next,/retryOf/);
  assert.equal((await travel.submit({...f.travel,retryOf:"9".repeat(32)})).state,"failed");
  assert.equal(f.state.travelIds.length,1);

  const retry={...f.travel,retryOf:first.requestId};
  const both=await Promise.all([travel.submit(retry),f.open("chat-travel").submit(retry)]);
  assert.deepEqual(both.map(result=>result.state),["running","running"]);
  assert.equal(both[0].requestId,both[1].requestId);
  assert.notEqual(both[0].requestId,first.requestId);
  assert.equal((await travel.submit(retry)).requestId,both[0].requestId);
  assert.equal(f.state.travelIds.length,2);

  const old=await travel.status({project:"travel",itemNumber:129,requestId:first.requestId});
  assert.equal(old.state,"failed");
  assert.equal(old.retriedAs,both[0].requestId);
  f.state.requests.get(both[0].requestId).status="deployed";
  assert.equal((await travel.status({project:"travel",itemNumber:129,requestId:both[0].requestId})).state,"deployed");
});

test("a candidate that failed twice is not retried again",async t=>{
  const f=fixture(t);
  const travel=f.open("chat-travel");
  const first=await travel.submit(f.travel);
  f.state.requests.get(first.requestId).status="failed";
  const second=await travel.submit({...f.travel,retryOf:first.requestId});
  f.state.requests.get(second.requestId).status="failed";
  const seen=await travel.submit(f.travel);
  assert.equal(seen.state,"failed");
  assert.equal(seen.next,undefined);
  const third=await travel.submit({...f.travel,retryOf:second.requestId});
  assert.equal(third.state,"circuit_breaker_open");
  assert.deepEqual(third.requestIds,[first.requestId,second.requestId]);
  assert.equal(f.state.travelIds.length,2);
});

// 2026-12-24 Item 237: 두 번 실패한 뒤에는 원인을 고쳐도 푸는 방법이 없어 새 Item을 만들어야 했다.
test("an owner approval naming the candidate and the last failure opens one more submission",async t=>{
  const f=fixture(t);
  const travel=f.open("chat-travel");
  const fail=(result,reason)=>Object.assign(f.state.requests.get(result.requestId),{status:"failed",reason});
  const first=await travel.submit(f.travel);
  fail(first);
  const second=await travel.submit({...f.travel,retryOf:first.requestId});
  fail(second);
  const retry={...f.travel,retryOf:second.requestId};
  const ask=(id,answer,text)=>[
    {id:"e"+id,kind:"commented",actor:{kind:"bot",botId:"biseo"},data:{text,ask:{questions:[{prompt:"재배포할까요?"}]}}},
    {id:"e"+(id+1),kind:"commented",actor:{kind:"owner"},data:{text:answer,answers:"e"+id}}];
  f.state.events=[...ask(1,"승인",travelCandidate+" "+first.requestId),...ask(3,"보류",travelCandidate+" "+second.requestId)];
  // 앞선 실패를 적은 승인과 보류 답으로는 열리지 않는다.
  assert.equal((await travel.submit({...retry,approvalEventId:"e2"})).state,"circuit_breaker_open");
  assert.equal((await travel.submit({...retry,approvalEventId:"e4"})).state,"circuit_breaker_open");
  f.state.events.push(...ask(5,"승인",travelCandidate+" "+second.requestId));
  const third=await travel.submit({...retry,approvalEventId:"e6"});
  assert.equal(third.state,"running");
  assert.equal(f.state.travelIds.length,3);
  // 또 실패하면 같은 승인으로 다시 열리지 않는다.
  fail(third);
  const fourth=await travel.submit({...f.travel,retryOf:third.requestId,approvalEventId:"e6"});
  assert.equal(fourth.state,"circuit_breaker_open");
  assert.match(fourth.next,new RegExp(third.requestId,"u"));
  assert.equal(f.state.travelIds.length,3);
});

// 2026-12-26 Item 237: 원인을 고친 같은 배포의 재시도를 새벽 3시에 다시 물어 약 8시간 멈췄다.
test("a PM reply that fixed the cause opens one more submission without asking the owner",async t=>{
  const f=fixture(t);
  const travel=f.open("chat-travel");
  const fail=result=>Object.assign(f.state.requests.get(result.requestId),{status:"failed"});
  const first=await travel.submit(f.travel);
  fail(first);
  const second=await travel.submit({...f.travel,retryOf:first.requestId});
  fail(second);
  const retry={...f.travel,retryOf:second.requestId};
  f.reply("other",{disposition:"ready",cause:"고침",candidate:travelCandidate,failedRequest:first.requestId});
  f.reply("unfinished",{disposition:"blocked",candidate:travelCandidate,failedRequest:second.requestId});
  f.reply("fixed",{disposition:"ready",cause:"고침",candidate:travelCandidate,failedRequest:second.requestId});
  for (const fixAssignmentId of ["missing","other","unfinished"]) assert.equal((await travel.submit({...retry,fixAssignmentId})).state,"circuit_breaker_open");
  const third=await travel.submit({...retry,fixAssignmentId:"fixed"});
  assert.equal(third.state,"running");
  fail(third);
  assert.equal((await travel.submit({...f.travel,retryOf:third.requestId,fixAssignmentId:"fixed"})).state,"circuit_breaker_open");
  assert.equal(f.state.travelIds.length,3);
});

test("the same approval rule opens a new candidate after the same failure reason repeated",async t=>{
  const f=fixture(t,{travelCandidates:[travelCandidate,v2Next]});
  const travel=f.open("chat-travel");
  const fail=result=>Object.assign(f.state.requests.get(result.requestId),{status:"failed",reason:"settled_after_verified_restore"});
  const first=await travel.submit(f.travel);
  fail(first);
  const second=await travel.submit({...f.travel,retryOf:first.requestId});
  fail(second);
  const next={...f.travel,candidate:v2Next};
  assert.equal((await travel.submit(next)).state,"circuit_breaker_open");
  f.state.events=[{id:"e1",kind:"commented",actor:{kind:"bot",botId:"biseo"},data:{text:v2Next+" "+second.requestId}},
    {id:"e2",kind:"commented",actor:{kind:"owner"},data:{text:"승인"}}];
  assert.equal((await travel.submit({...next,approvalEventId:"e2"})).state,"running");
  assert.equal(f.state.travelIds.length,3);
});

test("an unverified recovery, a moved live release or another project is not retried",async t=>{
  const f=fixture(t);
  const travel=f.open("chat-travel");
  const first=await travel.submit(f.travel);
  const retry={...f.travel,retryOf:first.requestId};
  f.state.requests.get(first.requestId).status="failed";
  f.state.travelActive=travelCandidate;
  assert.equal((await travel.submit(retry)).state,"baseline_changed");
  f.state.travelActive=undefined;
  f.state.travelMain=otherV2;
  assert.equal((await travel.submit(retry)).state,"baseline_changed");
  f.state.travelMain=undefined;
  f.state.requests.get(first.requestId).status="recovery_required";
  assert.equal((await travel.submit(retry)).state,"recovery_required");
  assert.equal(f.state.travelIds.length,1);

  const v2=f.open("chat-v2");
  const built=await v2.submit(f.v2);
  f.state.requests.get(built.requestId).status="rolled_back";
  assert.equal((await v2.submit({...f.v2,retryOf:built.requestId})).state,"rolled_back");
  assert.deepEqual(f.state.submits,["v2"]);
});

test("a retry rejected on this PC keeps its own request ID and never reuses the failed one",async t=>{
  const f=fixture(t);
  const travel=f.open("chat-travel");
  const first=await travel.submit(f.travel);
  f.state.requests.get(first.requestId).status="failed";
  const retry={...f.travel,retryOf:first.requestId};
  f.state.reject="ValueError: candidate_bundle_missing";
  const rejected=await travel.submit(retry);
  assert.equal(rejected.state,"submission_rejected");
  assert.notEqual(rejected.requestId,first.requestId);
  f.state.reject=undefined;
  f.state.travelMain=travelCandidate;
  const accepted=await travel.submit(retry);
  assert.equal(accepted.state,"running",JSON.stringify(accepted));
  assert.equal(accepted.requestId,rejected.requestId);
  assert.equal((await travel.submit({...f.travel,candidate:v2Next,retryOf:first.requestId})).state,"request_not_registered");
});

test("a resent submission counts as the newest submission",async t=>{
  const f=fixture(t);
  const v2=f.open("chat-v2");
  const realSet=f.state.requests.set.bind(f.state.requests);
  f.state.requests.set=()=>f.state.requests;
  assert.equal((await v2.submit(f.v2)).state,"absent");
  f.state.requests.set=realSet;
  // 그 사이에 다른 후보가 배포에 성공했다.
  f.db.prepare("INSERT INTO runtime_nas_request(scope,project,item,item_uid,chat,bot,candidate,request_id,baseline,last_state) VALUES('scope','v2',300,'other','c','b',?,?,'{}','succeeded')")
    .run("f".repeat(40),"f".repeat(32));
  f.state.clock+=16*60_000;
  assert.equal((await v2.submit(f.v2)).state,"building");
  assert.equal(f.db.prepare("SELECT item FROM runtime_nas_request ORDER BY rowid DESC LIMIT 1").get().item,126);
});
