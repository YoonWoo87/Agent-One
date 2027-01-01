// 공유 구독의 동시 배정 상한과 자리가 났을 때의 비서 대화 알림을 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import {DatabaseSync} from "node:sqlite";
import {startWakeReconciliation} from "../../packages/runtime/mcp.mjs";
import {capacityLimits,openWorkCapacity} from "../../packages/runtime/work-capacity.mjs";

// 시나리오는 3개·어려운 일 1개 상한으로 검증한다. 기본값은 아래 시험이 따로 확인한다.
function fixture(t, limits={total:3, deep:1}) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE runtime_assignment(scope TEXT, goal TEXT, revision INTEGER, assignment TEXT,
    chat TEXT, sending INTEGER, body TEXT)`);
  const state={working:[],listOk:true,sent:[],clock:1_000_000};
  const assign=(assignment,chat,tier)=>db.prepare("INSERT INTO runtime_assignment VALUES('s','g',1,?,?,1,?)")
    .run(assignment,chat,JSON.stringify(tier ? {tier} : {}));
  const orca=async args=>{
    assert.deepEqual(args.slice(0,4),["agent","list","--state","working"]);
    return state.listOk ? {ok:true,result:{agents:state.working.map(orcaSessionId=>({orcaSessionId,state:"working"}))}} : {ok:false};
  };
  const send=async ({target,text,requestId,begin})=>{
    if(!begin())return null;
    state.sent.push({target,text});
    return {ok:true,result:{receipt:{orcaSessionId:target.slice("orca_session_id:".length),requestId}}};
  };
  const capacity=openWorkCapacity({db,orca,send,limits,now:()=>state.clock,paused:()=>state.update});
  const request=(assignmentId,tier)=>({scope:"s",goalId:"g",revision:1,assignmentId,tier,chat:"secretary"});
  return {db,state,assign,capacity,request};
}

test("three working assignment chats hold a fourth, and a free slot wakes the secretary once",async t=>{
  const f=fixture(t);
  for(const [id,chat] of [["a1","pm-1"],["a2","pm-2"],["a3","ot-1"]])f.assign(id,chat);
  f.assign("old","pm-old");
  f.state.working=["pm-1","pm-2","ot-1","secretary","unrelated"];
  const held=await f.capacity.admit(f.request("a4"));
  assert.equal(held.state,"capacity_full");
  assert.equal(held.running,3);
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,0);
  f.state.working=["pm-1","pm-2","secretary"];
  // Orca 목록은 30초마다 다시 읽는다.
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,0);
  f.state.clock+=30_000;
  await f.capacity.reconcile();
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,1);
  assert.equal(f.state.sent[0].target,"orca_session_id:secretary");
  assert.match(f.state.sent[0].text,/a4/);
  assert.equal(await f.capacity.admit(f.request("a4")),undefined);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM runtime_capacity_wait").get().n,0);
});

// 일하는 대화가 2개인데 capacity_full이 나오면 이유가 보여야 한다. 방금 보낸 배정(3분)과 깨워 둔 대화(30분)가 자리를 예약한다(Item 187).
test("a full answer shows the slots reserved by a just-admitted assignment and a woken waiter, not only the working chats",async t=>{
  const f=fixture(t);
  for(const [id,chat] of [["a1","pm-1"],["a2","pm-2"]])f.assign(id,chat);
  f.state.working=["pm-1","pm-2"];
  assert.equal(await f.capacity.admit(f.request("a3")),undefined);
  const held=await f.capacity.admit(f.request("a4"));
  assert.equal(held.state,"capacity_full");
  assert.equal(held.running,2);
  assert.deepEqual(held.reserved,{admitted:1,woken:0});
  assert.equal(held.counted,3);
  assert.match(held.next,/예약/u);
  // 3분이 지나면 보낸 배정의 예약이 풀리고, 그 배정이 일하지 않으면 자리가 난다.
  f.state.clock+=3*60_000+1;
  assert.equal(await f.capacity.admit(f.request("a4")),undefined);
});

test("only one deep assignment runs at a time, while standard work still starts",async t=>{
  const f=fixture(t);
  f.assign("d1","pm-deep","deep");
  f.state.working=["pm-deep"];
  assert.equal((await f.capacity.admit(f.request("d2","deep"))).state,"capacity_full");
  assert.equal(await f.capacity.admit(f.request("s1","standard")),undefined);
  f.state.working=[];
  await f.capacity.reconcile();
  assert.match(f.state.sent[0].text,/d2/);
});

// 수석연구원 배정은 책임연구원 배정과 어려운 일 자리 하나를 함께 쓴다.
test("a critical assignment shares the single deep slot",async t=>{
  const f=fixture(t);
  f.assign("c1","pm-critical","critical");
  f.state.working=["pm-critical"];
  assert.equal((await f.capacity.admit(f.request("d1","deep"))).state,"capacity_full");
  assert.equal((await f.capacity.admit(f.request("c2","critical"))).state,"capacity_full");
  assert.equal(await f.capacity.admit(f.request("s1","standard")),undefined);
});

test("an existing assignment, an unreadable Orca list or invalid input never holds work back",async t=>{
  const f=fixture(t);
  for(const id of ["a1","a2","a3"])f.assign(id,"pm-"+id);
  f.state.working=["pm-a1","pm-a2","pm-a3"];
  assert.equal(await f.capacity.admit(f.request("a1")),undefined);
  assert.equal(await f.capacity.admit({...f.request("x"),goalId:undefined}),undefined);
  f.state.listOk=false;
  assert.equal(await f.capacity.admit(f.request("a9")),undefined);
});

test("a woken chat that does not resend is woken again after thirty minutes",async t=>{
  const f=fixture(t);
  for(const id of ["a1","a2","a3"])f.assign(id,"pm-"+id);
  f.state.working=["pm-a1","pm-a2","pm-a3"];
  await f.capacity.admit(f.request("a4"));
  const waits=(chat="secretary",goal="g",revision=1)=>f.capacity.waitingFor({scope:"s",goals:[{goal,revision}],chat});
  assert.deepEqual([waits(),waits("other"),waits("secretary","other"),waits("secretary","g",2)],[["a4"],[],[],[]]);
  f.state.working=[];
  await f.capacity.reconcile();
  assert.deepEqual(waits(),["a4"]);
  f.state.clock+=29*60_000;
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,1);
  f.state.clock+=2*60_000;
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,2);
  f.state.clock+=31*60_000;
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,2);
  assert.deepEqual(waits(),[]);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM runtime_capacity_wait").get().n,0);
});

test("a held assignment counts as waiting for exactly twenty-four hours, and reconcile then drops it",async t=>{
  const f=fixture(t);
  for(const id of ["a1","a2","a3"])f.assign(id,"pm-"+id);
  f.state.working=["pm-a1","pm-a2","pm-a3"];
  await f.capacity.admit(f.request("a4"));
  const day=24*60*60_000;
  const waits=()=>f.capacity.waitingFor({scope:"s",goals:[{goal:"g",revision:1}],chat:"secretary"});
  f.state.clock+=day-1;
  assert.deepEqual(waits(),["a4"]);
  f.state.clock+=1;
  assert.deepEqual(waits(),["a4"]);
  f.state.clock+=1;
  assert.deepEqual(waits(),[]);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM runtime_capacity_wait").get().n,1);
  await f.capacity.reconcile();
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM runtime_capacity_wait").get().n,0);
  assert.equal(f.state.sent.length,0);
});

test("a finished wait stays in the history with its reason, whichever path removed it",async t=>{
  const f=fixture(t);
  for(const id of ["a1","a2","a3"])f.assign(id,"pm-"+id);
  f.state.working=["pm-a1","pm-a2","pm-a3"];
  f.state.clock=Date.now();
  const history=()=>f.db.prepare("SELECT assignment,reason,requested_at,ended_at FROM runtime_capacity_wait_history ORDER BY rowid").all();
  await f.capacity.admit(f.request("a4"));
  await f.capacity.admit(f.request("a5"));
  assert.deepEqual(history(),[]);
  const requested=f.state.clock;
  f.state.working=["pm-a1"];
  assert.equal(await f.capacity.admit(f.request("a4")),undefined);
  f.db.exec("DELETE FROM runtime_capacity_wait");
  assert.deepEqual(history().map(({assignment,reason,requested_at})=>({assignment,reason,requested_at})),
    [{assignment:"a4",reason:"slots",requested_at:requested},{assignment:"a5",reason:"slots",requested_at:requested}]);
  assert.ok(history().every(row=>row.ended_at>=requested));
  // 30일이 지난 기록은 지운다.
  f.state.clock+=31*24*60*60_000;
  await f.capacity.reconcile();
  assert.deepEqual(history(),[]);
});

test("two quick assignments cannot take the same last slot, and a reservation lapses once its chat would show",async t=>{
  const f=fixture(t);
  for(const id of ["a1","a2"])f.assign(id,"pm-"+id);
  f.state.working=["pm-a1","pm-a2"];
  const results=await Promise.all([f.capacity.admit(f.request("b1")),f.capacity.admit(f.request("b2"))]);
  assert.deepEqual(results.map(result=>result?.state ?? "sent").sort(),["capacity_full","sent"]);
  f.state.clock+=4*60_000;
  // 먼저 보류된 b2가 b3보다 앞선다.
  assert.equal((await f.capacity.admit(f.request("b3"))).state,"capacity_full");
  assert.equal(await f.capacity.admit(f.request("b2")),undefined);
});

test("one free slot wakes only the first waiter until it resends or its turn lapses",async t=>{
  const f=fixture(t);
  for(const id of ["a1","a2","a3"])f.assign(id,"pm-"+id);
  f.state.working=["pm-a1","pm-a2","pm-a3"];
  for(const id of ["w1","w2","w3"])await f.capacity.admit(f.request(id));
  f.state.working=["pm-a1","pm-a2"];
  for(let tick=0;tick<4;tick++)await f.capacity.reconcile();
  assert.equal(f.state.sent.length,1);
  assert.match(f.state.sent[0].text,/w1/);
  // Another waiter cannot take the slot reserved for the woken one.
  assert.equal((await f.capacity.admit(f.request("w2"))).state,"capacity_full");
  assert.equal(await f.capacity.admit(f.request("w1")),undefined);
});

test("while an update waits to be installed, new assignments are held and nobody is woken until it is done",async t=>{
  const f=fixture(t);
  f.state.update={tag:"agent-one-v1.2.0"};
  const held=await f.capacity.admit(f.request("a1"));
  assert.equal(held.state,"update_pending");
  assert.equal(held.update,"agent-one-v1.2.0");
  assert.match(held.next,/체크포인트/u);
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,0);
  f.state.update=undefined;
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,1);
  assert.match(f.state.sent[0].text,/a1/);
  assert.equal(await f.capacity.admit(f.request("a1")),undefined);
});

// 보낼 배정 자신의 hold는 자리로 세지 않는다. 검증 오류로 보내지 못한 배정을 같은 ID로 다시 보내도 자리가 있어야 한다(이슈 246).
test("an assignment's own earlier hold is not counted when it is sent again, but another assignment's hold is",async t=>{
  const f=fixture(t);
  for(const [id,chat] of [["a1","pm-1"],["a2","pm-2"]])f.assign(id,chat);
  f.state.working=["pm-1","pm-2"];
  assert.equal(await f.capacity.admit(f.request("a3")),undefined);
  f.state.clock+=60_000;
  assert.equal(await f.capacity.admit(f.request("a3")),undefined);
  const held=await f.capacity.admit(f.request("a4"));
  assert.equal(held.state,"capacity_full");
  assert.equal(held.reserved.admitted,1);
});

// 2026-12-19 완화: 기본 상한은 배정 대화 5개, 어려운 일(deep·critical) 2개다.
test("default limits admit a fifth assignment and a second heavy one, and hold the sixth",async t=>{
  assert.deepEqual({...capacityLimits},{total:5,deep:2,items:3});
  const f=fixture(t,capacityLimits);
  f.assign("a1","pm-1"); f.assign("a2","pm-2"); f.assign("a3","pm-3"); f.assign("d1","pm-d1","deep");
  f.state.working=["pm-1","pm-2","pm-3","pm-d1"];
  assert.equal(await f.capacity.admit(f.request("c1","critical")),undefined);
  f.assign("c1","pm-c1","critical");
  f.state.working.push("pm-c1");
  f.state.clock+=3*60_000+1;
  const held=await f.capacity.admit(f.request("a6"));
  assert.equal(held.state,"capacity_full");
  assert.equal(held.running,5);
  // 어려운 일 2개가 일하는 중이면 자리가 있어도 세 번째 어려운 일은 보류한다.
  f.state.working=["pm-d1","pm-c1"];
  assert.equal((await f.capacity.admit(f.request("d3","deep"))).state,"capacity_full");
});

// 방금 보낸 배정의 대화가 이미 일하는 대화로 세어졌으면 3분 예약(hold)으로 또 세지 않는다(이슈 255).
test("a just-admitted assignment already counted as a working chat is not counted again by its hold",async t=>{
  const f=fixture(t);
  f.assign("a1","pm-1");
  f.state.working=["pm-1"];
  assert.equal(await f.capacity.admit(f.request("a2")),undefined);
  f.assign("a2","pm-2");
  f.state.working=["pm-1","pm-2"];
  assert.equal(await f.capacity.admit(f.request("a3")),undefined);
});

test("a hold keeps reserving its slot while the assignment chat is not yet working",async t=>{
  const f=fixture(t);
  f.assign("a1","pm-1");
  f.state.working=["pm-1"];
  assert.equal(await f.capacity.admit(f.request("a2")),undefined);
  f.assign("a2","pm-2");
  f.assign("a3","pm-3");
  f.state.working=["pm-1","pm-3"];
  const held=await f.capacity.admit(f.request("a4"));
  assert.equal(held.state,"capacity_full");
  assert.equal(held.reserved.admitted,1);
});

test("reconcile does not count a working assignment chat twice through its hold",async t=>{
  const f=fixture(t);
  f.assign("a1","pm-1");
  f.state.working=["pm-1"];
  assert.equal(await f.capacity.admit(f.request("a2")),undefined);
  f.assign("a2","pm-2");
  f.assign("a3","pm-3");
  f.state.working=["pm-1","pm-2","pm-3"];
  assert.equal((await f.capacity.admit(f.request("w1"))).state,"capacity_full");
  f.state.working=["pm-1","pm-2"];
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,1);
  assert.match(f.state.sent[0].text,/w1/);
});

// Orca 응답이 끊겨 보내지 못한 배정은 아무 기록도 없어, 비서가 남은 자리 예약을 보고 순서를 기다린다고 오해했다(2026-12-22 Item 180).
test("an assignment lost to an Orca timeout frees its slot and wakes the chat to send it again",async t=>{
  const f=fixture(t);
  assert.equal(await f.capacity.admit(f.request("a1")),undefined);
  const lost=f.capacity.resendLater(f.request("a1"));
  assert.equal(lost.state,"not_sent");
  assert.equal(lost.reason,"orca_timeout");
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM runtime_capacity_hold").get().n,0);
  await f.capacity.reconcile();
  assert.equal(f.state.sent.length,1);
  assert.match(f.state.sent[0].text,/응답이 늦어/u);
  assert.match(f.state.sent[0].text,/a1/u);
  assert.doesNotMatch(f.state.sent[0].text,/자리가 생겼습니다/u);
  // 다시 보내면 기다림이 끝난다.
  assert.equal(await f.capacity.admit(f.request("a1")),undefined);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM runtime_capacity_wait").get().n,0);
});

test("a busy PC holds new assignments while others work, and room wakes the secretary again",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE runtime_assignment(scope TEXT, goal TEXT, revision INTEGER, assignment TEXT, chat TEXT, sending INTEGER, body TEXT)");
  for(const id of [1,2,3])db.prepare("INSERT INTO runtime_assignment VALUES('s','g',1,?,?,1,'{}')").run("w"+id,"pm-"+id);
  const GB=1024**3, state={clock:1_000_000,working:["pm-1","pm-2","pm-3"],sent:[],idle:0,total:0,freeMemory:8*GB};
  const capacity=openWorkCapacity({db,now:()=>state.clock,pc:()=>({idle:state.idle,total:state.total,freeMemory:state.freeMemory}),
    orca:async()=>({ok:true,result:{agents:state.working.map(orcaSessionId=>({orcaSessionId}))}}),
    send:async({target,text,requestId,begin})=>{ if(!begin())return null; state.sent.push(text); return {ok:true,result:{receipt:{orcaSessionId:target.slice(16),requestId}}}; }});
  const request=(assignmentId,role="software_pm")=>({scope:"s",goalId:"g",revision:1,assignmentId,role,chat:"secretary"});
  const pass=async(seconds,used)=>{ for(let i=0;i<seconds;i+=15){ state.clock+=15_000; state.total+=15_000; state.idle+=15_000*(1-used); capacity.recordLoad(); await capacity.reconcile(); } };
  await pass(90,0.98);
  const held=await capacity.admit(request("a2"));
  assert.deepEqual([held.state,held.reason,held.pc.cpuPercent],["capacity_full","pc_busy",98]);
  // CPU만 바쁘면 독립 검수는 보낸다. 일하는 배정이 2개뿐이면 다른 배정도 보낸다.
  assert.equal(await capacity.admit(request("ot1","ot")),undefined);
  db.exec("DELETE FROM runtime_capacity_hold");
  state.working=["pm-1","pm-2"];
  assert.equal(await capacity.admit(request("light")),undefined);
  db.exec("DELETE FROM runtime_capacity_hold");
  state.working=["pm-1","pm-2","pm-3"];
  await pass(60,0.98);
  assert.equal(state.sent.length,0);
  await pass(120,0.3);
  assert.equal(state.sent.length,1);
  assert.equal(await capacity.admit(request("a2")),undefined);
  // 메모리만 모자라도 기다리고, 일하는 배정이 없으면 PC가 바빠도 하나는 보낸다.
  state.freeMemory=GB;
  assert.equal((await capacity.admit(request("a3","ot"))).pc.freeMemoryMB,1024);
  state.working=[]; state.clock+=4*60_000;
  assert.equal(await capacity.admit(request("a3")),undefined);
});

test("the host records CPU use on its own clock even while one slow check is still running",async t=>{
  t.mock.timers.enable({apis:["setInterval"]});
  let records=0, finish;
  const stop=startWakeReconciliation({reconcileWakes:()=>new Promise(done=>{finish=done;}),recordLoad:()=>{records+=1;}});
  t.mock.timers.tick(60_000);
  assert.equal(records,4);
  finish();
  await stop();
  t.mock.timers.tick(60_000);
  assert.equal(records,4);
});

// Item 225 재현: 다른 Item 5개가 일하는 동안 배포 실패 원인 조사가 26분을 기다렸다.
test("an assignment for an unfinished release gets one extra slot, is woken first and is not held by CPU alone",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE runtime_assignment(scope TEXT, goal TEXT, revision INTEGER, assignment TEXT, chat TEXT, sending INTEGER, body TEXT)");
  for(const id of [1,2,3,4,5,6])db.prepare("INSERT INTO runtime_assignment VALUES('s','g',1,?,?,1,'{}')").run("w"+id,"pm-"+id);
  const GB=1024**3, state={clock:1_000_000,working:[1,2,3,4,5].map(id=>"pm-"+id),sent:[],idle:0,total:0,freeMemory:8*GB};
  const capacity=openWorkCapacity({db,now:()=>state.clock,pc:()=>({idle:state.idle,total:state.total,freeMemory:state.freeMemory}),
    releasing:(scope,goal)=>scope==="s" && goal==="release",
    orca:async()=>({ok:true,result:{agents:state.working.map(orcaSessionId=>({orcaSessionId}))}}),
    send:async({target,text,requestId,begin})=>{ if(!begin())return null; state.sent.push(text); return {ok:true,result:{receipt:{orcaSessionId:target.slice(16),requestId}}}; }});
  const request=(assignmentId,goalId="g",tier="standard")=>({scope:"s",goalId,revision:1,assignmentId,tier,role:"software_pm",chat:"secretary"});
  for(let i=0;i<6;i++){ state.clock+=15_000; state.total+=15_000; state.idle+=150; capacity.recordLoad(); }
  assert.equal((await capacity.admit(request("other"))).state,"capacity_full");
  assert.equal(await capacity.admit(request("fix","release","deep")),undefined);
  // 여분은 하나뿐이고, 메모리가 모자라면 배포 배정도 기다린다.
  assert.equal((await capacity.admit(request("fix-2","release"))).state,"capacity_full");
  db.exec("DELETE FROM runtime_capacity_hold");
  state.freeMemory=GB;
  assert.equal((await capacity.admit(request("fix-3","release"))).reason,"pc_busy");
  state.freeMemory=8*GB; state.clock+=5*60_000;
  await capacity.reconcile();
  assert.equal(state.sent.length,1);
  assert.match(state.sent[0],/fix-2/u);
});

// 2026-12-23: 여러 Item이 자리를 나눠 써 모두 늦어졌고, 깨워 둔 배정이 30분 동안 빈자리를 잡았다.
function itemFixture(t, limits, pc) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE runtime_assignment(scope TEXT, goal TEXT, revision INTEGER, assignment TEXT, chat TEXT, sending INTEGER, body TEXT)");
  const state={clock:1_000_000,working:[],sent:[]};
  const capacity=openWorkCapacity({db,limits,pc,now:()=>state.clock,itemOf:(scope,goal)=>goal.split("-")[0],requested:(scope,goal)=>goal.startsWith("asked"),
    orca:async()=>({ok:true,result:{agents:state.working.map(orcaSessionId=>({orcaSessionId}))}}),
    send:async({target,text,requestId,begin})=>{ if(!begin())return null; state.sent.push(text.match(/배정 (\S+?)\(/u)[1]); return {ok:true,result:{receipt:{orcaSessionId:target.slice(16),requestId}}}; }});
  const start=(goal,assignment)=>db.prepare("INSERT INTO runtime_assignment VALUES('s',?,1,?,?,1,'{}')").run(goal,assignment,"pm-"+assignment);
  const admit=(goalId,assignmentId)=>capacity.admit({scope:"s",goalId,revision:1,assignmentId,chat:"secretary"});
  return {state,capacity,start,admit};
}

test("the Item that started first gets the next free slot, even when a newer Item asked earlier",async t=>{
  const f=itemFixture(t,{total:2,deep:1,items:5});
  for(const goal of ["old","mid","new"])f.start(goal,goal+"1");
  f.state.working=["pm-old1","pm-mid1"];
  assert.equal((await f.admit("new","new2")).state,"capacity_full");
  f.state.clock+=60_000;
  assert.equal((await f.admit("old-fix","old2")).state,"capacity_full");
  f.state.working=["pm-mid1"];
  // old-fix는 배정이 처음인 목표지만 먼저 시작한 Item에 속한다.
  assert.equal((await f.admit("new","new3")).state,"capacity_full");
  await f.capacity.reconcile();
  assert.deepEqual(f.state.sent,["old2"]);
  assert.equal(await f.admit("old-fix","old2"),undefined);
});

test("an Item a person asked for takes the next slot before older Items and does not wait for the started-Item limit",async t=>{
  const f=itemFixture(t,{total:3,deep:1,items:2});
  f.start("a","a1"); f.start("b","b1");
  f.state.working=["pm-a1","pm-b1"];
  assert.equal((await f.admit("new","new1")).reason,"finish_started_items");
  assert.equal(await f.admit("asked","asked1"),undefined);
  f.start("asked","asked1"); f.state.working.push("pm-asked1");
  await f.admit("a","a2"); await f.admit("asked2","asked2");
  f.state.working=["pm-a1","pm-b1"]; f.state.clock+=4*60_000;
  await f.capacity.reconcile();
  assert.deepEqual(f.state.sent,["asked2"]);
});

test("a woken assignment keeps its slot for five minutes, then the next one may use it",async t=>{
  const f=itemFixture(t,{total:1,deep:1,items:5});
  f.start("a","a1"); f.start("b","b1");
  f.state.working=["pm-b1"];
  await f.admit("a","a2"); await f.admit("b","b2");
  f.state.working=[];
  await f.capacity.reconcile();
  assert.deepEqual(f.state.sent,["a2"]);
  f.state.clock+=4*60_000;
  assert.equal((await f.admit("b","b2")).state,"capacity_full");
  f.state.clock+=2*60_000;
  assert.equal(await f.admit("b","b2"),undefined);
});

test("a new Item waits while three started Items are being worked on, but their own work goes on",async t=>{
  const f=itemFixture(t);
  for(const goal of ["a","b","c"])f.start(goal,goal+"1");
  f.state.working=["pm-a1","pm-b1","pm-c1"];
  const held=await f.admit("d","d1");
  assert.deepEqual([held.state,held.reason,held.activeItems],["capacity_full","finish_started_items",3]);
  await f.capacity.reconcile();
  assert.deepEqual(f.state.sent,[]);
  assert.equal(await f.admit("c-fix","c2"),undefined);
  f.state.working=["pm-a1","pm-b1"];
  f.state.clock+=4*60_000;
  await f.capacity.reconcile();
  assert.deepEqual(f.state.sent,["d1"]);
  assert.equal(await f.admit("d","d1"),undefined);
});

// 2026-12-31: CPU 28~46%, 메모리 3.4GB가 남았는데도 새 Item 6개가 Item 3개 제한 때문에 32~71분을 기다렸다.
test("with room on the PC new Items start up to the assignment slots, and without it a fourth waits",async t=>{
  const GB=1024**3, load={idle:0,total:0,freeMemory:3.4*GB};
  const f=itemFixture(t,undefined,()=>({...load}));
  const pass=async(seconds,used)=>{ for(let i=0;i<seconds;i+=15){ f.state.clock+=15_000; load.total+=15_000; load.idle+=15_000*(1-used); f.capacity.recordLoad(); await f.capacity.reconcile(); } };
  for(const goal of ["a","b","c"])f.start(goal,goal+"1");
  f.state.working=["pm-a1","pm-b1","pm-c1"];
  // CPU 기록이 없으면 여유가 있다고 보지 않는다. 바쁘지는 않지만 여유가 넉넉하지 않을 때도 기다린다.
  assert.equal((await f.admit("d","d1")).reason,"finish_started_items");
  await pass(300,0.7);
  assert.equal((await f.admit("d","d1")).reason,"finish_started_items");
  await pass(300,0.4);
  assert.deepEqual(f.state.sent,["d1"]);
  assert.equal(await f.admit("d","d1"),undefined);
  f.start("d","d1"); f.state.working.push("pm-d1");
  load.freeMemory=2*GB;
  assert.equal((await f.admit("e","e1")).reason,"finish_started_items");
  load.freeMemory=3*GB;
  assert.equal(await f.admit("e","e1"),undefined);
  f.start("e","e1"); f.state.working.push("pm-e1");
  // 여유가 있어도 배정 자리 5개를 넘지는 않는다.
  const full=await f.admit("g","g1");
  assert.deepEqual([full.state,full.reason],["capacity_full",undefined]);
});

// 2026-12-27 Item 286: 비서가 일하는 중이라 23:36의 자리 알림이 23:52에야 전달됐고, 그 사이 자리가 찼다.
test("an announced assignment is listed for its own chat until it is sent again or the notice lapses",async t=>{
  const f=fixture(t,{total:1, deep:1});
  f.assign("a1","pm-1");
  f.state.working=["pm-1"];
  assert.equal((await f.capacity.admit(f.request("a2"))).state,"capacity_full");
  assert.deepEqual(f.capacity.announced("secretary"),[]);
  f.state.working=[];
  await f.capacity.reconcile();
  assert.deepEqual(f.capacity.announced("secretary"),[{goalId:"g",revision:1,assignmentId:"a2"}]);
  assert.deepEqual(f.capacity.announced("other-secretary"),[]);
  f.state.clock+=30*60_000+1;
  assert.deepEqual(f.capacity.announced("secretary"),[]);
  await f.capacity.reconcile();
  assert.equal(f.capacity.announced("secretary").length,1);
  assert.equal(await f.capacity.admit(f.request("a2")),undefined);
  assert.deepEqual(f.capacity.announced("secretary"),[]);
});
