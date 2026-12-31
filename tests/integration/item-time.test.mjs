// Item의 시간이 어디로 갔는지 구간으로 남기는 기록과, 지난 배정에서 뽑는 할당 시간을 확인한다.
import assert from "node:assert/strict";
import test from "node:test";
import {DatabaseSync} from "node:sqlite";
import {openItemTime} from "../../packages/runtime/item-time.mjs";
import {allotTime,timeOver} from "../../packages/runtime/time-allotment.mjs";

const minute=60_000;
function ledger(t) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const state={items:[],working:[],assignees:{},slot:new Set(),bundle:new Set(),held:new Set(),reasons:{},listed:0,fail:false};
  const call=async args=>{
    if (args[0]==="agent") return {ok:true,result:{agents:state.working.map(orcaSessionId=>({orcaSessionId}))}};
    state.listed++;
    if (state.fail) return {ok:false};
    // 한 쪽에 두 개씩 돌려준다.
    const from=args.includes("--cursor") ? Number(args[args.indexOf("--cursor")+1]) : 0;
    return {ok:true,result:{botId:"bot",items:state.items.slice(from,from+2),...(from+2<state.items.length && {nextCursor:String(from+2)})}};
  };
  const time=openItemTime({db,scope:"s",call,bot:()=>"bot",readers:{assignees:({uid})=>state.assignees[uid] ?? [],
    waitedItem:item=>item.waits,slot:item=>state.slot.has(item.uid),bundle:uid=>state.bundle.has(uid),held:item=>state.held.has(item.uid),background:()=>false,
    scheduled:item=>Boolean(item.scheduled),idle:item=>Boolean(item.idle),waitReason:uid=>state.reasons[uid]}});
  const item=(number,status="in_progress",extra={})=>({uid:"i"+number,number,status,chat:{id:"secretary"},...extra});
  const states=()=>Object.fromEntries(db.prepare("SELECT item_number,state,detail FROM runtime_item_time WHERE ended_at IS NULL").all()
    .map(row=>[row.item_number,row.detail ? row.state+":"+row.detail : row.state]));
  return {db,state,time,item,states};
}

test("each open Item is recorded under the one thing it is waiting for",async t=>{
  const {state,time,item,states}=ledger(t);
  state.items=[item(1),item(2,"needs_you"),item(3,"waiting",{waits:"9"}),item(4),item(5,"planned"),item(6,"planned"),item(7),item(8),item(9,"needs_you")];
  state.assignees={i1:["pm-1"],i8:["pm-8"],i9:["pm-9"]};
  state.working=["pm-1","pm-9"];
  state.slot.add("i4"); state.bundle.add("i5");
  assert.equal((await time.sample(0)).state,"recorded");
  // 답을 기다리는 중에도 담당이 일하고 있으면(9) 일하는 시간이다.
  assert.deepEqual(states(),{1:"work",2:"owner",3:"item:9",4:"slot",5:"bundle",6:"planned",7:"empty",8:"assigned",9:"work"});
});

test("an old unanswered assignment does not hide a wait the secretary set",async t=>{
  const {state,time,item,states}=ledger(t);
  // 2026-12-31 Item 180: 소유자가 편한 때를 기다리는데 열이틀 전 배정의 회신이 없어 사흘째 움직임 없음으로 적혔다.
  state.items=[item(1,"waiting"),item(2,"waiting",{idle:true})];
  state.assignees={i1:["old"],i2:["old"]};
  await time.sample(0);
  assert.deepEqual(states(),{1:"hold",2:"assigned"});
});

test("time is added per state, unseen host time is not guessed, and a closed Item stops counting",async t=>{
  const {state,time,item,db}=ledger(t);
  state.items=[item(1)]; state.assignees={i1:["pm-1"]}; state.working=["pm-1"];
  await time.sample(0);
  assert.equal((await time.sample(minute)).state,"idle");
  await time.sample(5*minute); await time.sample(10*minute);
  state.items=[item(1,"needs_you")]; state.working=[];
  await time.sample(15*minute); await time.sample(20*minute);
  assert.deepEqual(time.view("i1").minutes,{work:15,owner:5});
  assert.deepEqual([time.view("i1").now.state,time.view("i1").now.minutes],["owner",5]);
  // 두 시간 동안 꺼져 있었다.
  await time.sample(140*minute); await time.sample(145*minute);
  assert.deepEqual(time.view("i1").minutes,{work:15,owner:10});
  // 목록을 읽지 못하면 닫힌 것으로 보지 않는다.
  state.fail=true;
  assert.equal((await time.sample(150*minute)).state,"unavailable");
  assert.equal(db.prepare("SELECT count(*) AS n FROM runtime_item_time WHERE ended_at IS NULL").get().n,1);
  state.fail=false; state.items=[];
  await time.sample(155*minute);
  assert.deepEqual(time.view("i1").minutes,{work:15,owner:20});
  assert.equal(time.view("i1").now,undefined);
  assert.equal(time.view("unknown"),undefined);
});

test("time allotted to an assignment comes from earlier assignments of the same kind",t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE runtime_assignment(scope TEXT,role TEXT,body TEXT,reply TEXT,sending_at INTEGER,replied_at INTEGER)");
  const add=(role,tier,minutes,disposition="ready")=>db.prepare("INSERT INTO runtime_assignment VALUES('s',?,?,?,1000,?)")
    .run(role,JSON.stringify(tier ? {tier} : {}),JSON.stringify({disposition}),1000+minutes*minute);
  for (const minutes of [10,20,30,40]) add("software_pm","standard",minutes);
  assert.equal(allotTime(db,"s",{role:"software_pm"}),undefined);
  // 막혀서 바로 돌아온 회신은 일한 시간이 아니다.
  add("software_pm","standard",1,"blocked");
  assert.equal(allotTime(db,"s",{role:"software_pm"}),undefined);
  add("software_pm",undefined,200);
  assert.deepEqual(allotTime(db,"s",{role:"software_pm"}),{typicalMinutes:30,limitMinutes:40,samples:5});
  // 견줄 배정이 적은 직급은 역할 전체의 기록을 쓴다.
  assert.deepEqual(allotTime(db,"s",{role:"software_pm",tier:"deep"}),{typicalMinutes:30,limitMinutes:40,samples:5});
  for (let index=0;index<5;index++) add("software_pm","deep",90);
  assert.deepEqual(allotTime(db,"s",{role:"software_pm",tier:"deep"}),{typicalMinutes:90,limitMinutes:90,samples:5});
  assert.equal(allotTime(db,"other",{role:"software_pm"}),undefined);
  assert.equal(allotTime(db,"s",{role:"ot"}),undefined);
});

test("a reply's reason for running over is read only in the agreed form",()=>{
  assert.deepEqual(timeOver(JSON.stringify({disposition:"ready",timeOver:{cause:"tests",note:" 웹 시험이\n오래 걸림 "}})),{cause:"tests",note:"웹 시험이 오래 걸림"});
  assert.deepEqual(timeOver(JSON.stringify({timeOver:{cause:"scope"}})),{cause:"scope",note:""});
  for (const reply of ["free text",JSON.stringify({}),JSON.stringify({timeOver:{cause:"mood"}}),null]) assert.equal(timeOver(reply),undefined);
});

test("the daily report counts only its own window and names waits that stay open for hours",async t=>{
  const {state,time,item}=ledger(t);
  state.items=[item(1),item(3,"waiting",{waits:"1"})]; state.assignees={i1:["pm-1"]}; state.working=["pm-1"];
  for (let at=0;at<=300;at+=5) await time.sample(at*minute);
  // 마지막 두 시간만 본다.
  assert.deepEqual(time.report(180*minute,300*minute),{spent:["작업 2시간","앞 Item 차례 2시간"],stuck:["Item 3 · 앞 Item 차례(Item 1) · 5시간째"]});
});

// 확인하고 다시 기다리면 기록이 나뉘어 20시간을 기다려도 짧아 보였다(2026-12-28 Item 253).
test("a wait renewed for the same Item is reported by its whole length and reason",async t=>{
  const {state,time,item}=ledger(t);
  state.reasons.i3="운영 주소";
  for (let at=0;at<300;at+=5) {
    state.items=[at%120===60 ? item(3) : item(3,"waiting",{waits:"1"})];
    await time.sample(at*minute);
  }
  assert.deepEqual(time.report(0,300*minute).stuck,["Item 3 · 앞 Item 차례(Item 1) · 4.8시간째 · 까닭: 운영 주소"]);
  assert.equal(time.waitedFor("i3",1),285);
  assert.equal(time.waitedFor("i3",2),0);
});

test("an Item with a scheduled wake is waiting, not left without work",async t=>{
  const {state,time,item,states}=ledger(t);
  state.items=[item(1,"in_progress",{scheduled:true}),item(2),item(3,"waiting",{idle:true}),item(4,"waiting")];
  await time.sample(0);
  assert.deepEqual(states(),{1:"hold",2:"empty",3:"empty",4:"hold"});
});
