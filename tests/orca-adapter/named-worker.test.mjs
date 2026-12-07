// 실제 Orca 시작 영수증의 이름 지정과 모호한 대화의 보호를 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import {startNamedWorker} from "../../packages/orca-adapter/named-worker.mjs";

const chat="f6db8fb3-33aa-4a62-8e89-338f54a58ea1";
const dispatch="ctx_fixture";
const task="task_fixture";
const initial={status:0,stdout:JSON.stringify({ok:true,result:{dispatchId:dispatch,taskId:task}})};
const response=result=>({status:0,stdout:JSON.stringify({ok:true,result})});
const input={project:"여행",work:"인터뷰 진행률",role:"독립 OT",args:["--task",task,"--run","run_known","--agent","codex"]};
const preamble="You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\n"+
  "Your task ID is: "+task+"\nYour Orca session ID is: orca_session_id:"+chat+"\n--dispatch-id "+dispatch;
test("names exactly the accepted worker and keeps the original receipt",()=>{
  const calls=[];
  const result=startNamedWorker({...input,run:args=>{
    calls.push(args);
    if(args[1]==="worker-start")return initial;
    if(args[1]==="worker-read")return response({dispatchId:dispatch,source:"transcript",transcript:{messages:[
      {role:"user",blocks:[{text:preamble}]},
    ]}});
    return response({session:chat});
  }});
  assert.equal(result.launched,initial);
  assert.equal(result.naming,"renamed");
  assert.equal(result.session,chat);
  assert.equal(calls.filter(args=>args[1]==="worker-start").length,1);
  assert.deepEqual(calls.at(-1),["chat","rename","--session",chat,"--name","여행 · 인터뷰 진행률 · 독립 OT","--json"]);
});
test("uses the project-work-role task title on new tasks and does not rename unverifiable outputs",()=>{
  const calls=[];
  const result=startNamedWorker({...input,args:["--spec-file","-","--agent","codex"],run:args=>{
    calls.push(args);
    if(args[1]==="worker-start")return initial;
    return response({dispatchId:dispatch,source:"transcript",transcript:{messages:[
      {role:"assistant",blocks:[{text:preamble}]},
      {role:"user",blocks:[{text:preamble.replace(task,"task_other")}]},
    ]}});
  }});
  assert.equal(result.naming,"unproven");
  assert.equal(calls.filter(args=>args[1]==="worker-start").length,1);
  assert.equal(calls.some(args=>args[0]==="chat"),false);
  assert.equal(calls[0].at(-1),"여행 · 인터뷰 진행률 · 독립 OT");
});
test("an unknown start exit is preserved without replay or rename",()=>{
  const started={status:1,stdout:JSON.stringify({ok:false,error:{code:"outcome_unknown"}})};
  let calls=0;
  const result=startNamedWorker({...input,run:()=>{calls++;return started;}});
  assert.equal(result.launched,started);
  assert.equal(calls,1);
});
