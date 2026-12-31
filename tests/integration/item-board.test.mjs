// 열린 Item을 단계와 움직임으로 나눠 보이는 화면이 기록에 있는 것만 말하는지 확인한다.
import assert from "node:assert/strict";
import test from "node:test";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openItemBoard,itemBoardPage,readRoom,renderItemBoard} from "../../packages/runtime/item-board.mjs";
import {openItemTime} from "../../packages/runtime/item-time.mjs";

const minute=60_000, now=new Date(2026,11,31,16,45).getTime();
function setup(t,room=()=>({usage:[]})) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE runtime_assignment(scope TEXT,goal TEXT,revision INTEGER,assignment TEXT,role TEXT,title TEXT,chat TEXT,sending INTEGER,sending_at INTEGER,reply TEXT,replied_at INTEGER);
    CREATE TABLE runtime_nas_request(scope TEXT,item_uid TEXT,last_state TEXT,updated_at INTEGER);
    CREATE TABLE runtime_item_repair(scope TEXT,item TEXT,assignment TEXT,plan TEXT,assigned INTEGER)`);
  const state={items:[],working:[]};
  const board=openItemBoard({db,scope:"s",room,itemGoals:uid=>[{goal:uid,revision:1}]});
  const open=uid=>db.prepare("SELECT chat FROM runtime_assignment WHERE goal=? AND reply IS NULL").all(uid).map(row=>row.chat);
  const time=openItemTime({db,scope:"s",bot:()=>"bot",onSample:board.save,call:async args=>args[0]==="agent"
    ? {ok:true,result:{agents:state.working.map(orcaSessionId=>({orcaSessionId}))}} : {ok:true,result:{botId:"bot",items:state.items}},
    readers:{assignees:item=>open(item.uid),waitedItem:item=>/item:(\d+)/u.exec(item.wait?.text ?? "")?.[1],slot:()=>false,bundle:()=>false,held:()=>false,background:()=>false}});
  const item=(number,status="in_progress",extra={})=>({uid:"i"+number,number,status,title:"업무 "+number,chat:{id:"secretary-"+number},...extra});
  const send=(uid,role,chat,at,replied)=>db.prepare("INSERT INTO runtime_assignment VALUES('s',?,1,?,?,?,?,1,?,?,?)")
    .run(uid,chat+at,role,"[개발] V3 · Claude · "+chat+"의 일 · 3311041a",chat,at,replied ? "{}" : null,replied ?? null);
  const view=(at=now)=>Object.fromEntries(board.read(at).groups.flatMap(group=>group.items.map(entry=>[entry.number,{group:group.id,...entry}])));
  return {db,state,board,time,item,send,view};
}

test("each Item shows its step, who is working and what it waits for",async t=>{
  const {db,state,time,item,send,view,board}=setup(t);
  state.items=[item(1),item(2),item(3,"waiting",{wait:{text:"Agent-One [item:1:i1] Item 1의 배포가 운영에 켜지면 재개 · 새 판"}}),
    item(4,"waiting",{wait:{text:"Agent-One 대기 · 2027-01-02 10:00까지 · 소유자가 휴대폰을 비울 수 있는 때"}}),
    item(5,"needs_you",{question:{text:"<b>어느 쪽</b>으로 할까요?"}}),item(6,"planned"),item(7),
    item(8,"waiting",{wait:{text:"Agent-One 대기 · 2027-01-01 09:45까지 · 첫 백업 사본"}})];
  send("i1","software_pm","pm-1",now-11*minute); send("i2","software_pm","pm-2",now-60*minute,now-30*minute); send("i2","ot","ot-2",now-6*minute);
  send("i4","ot","ot-4",now-90*minute,now-80*minute); db.exec(`INSERT INTO runtime_nas_request VALUES('s','i4','deployed',${now-70*minute})`);
  send("i7","software_pm","pm-7",now-20*minute);
  state.working=["pm-1","ot-2"];
  await time.sample(now);
  const seen=view();
  assert.deepEqual(Object.fromEntries(Object.entries(seen).map(([number,entry])=>[number,[entry.group,entry.step]])),
    {1:["go",1],2:["go",2],3:["wait",0],4:["me",4],5:["me",0],6:["plan",0],7:["still",1],8:["wait",0]});
  assert.deepEqual([seen[1].who,seen[1].text],["개발 PM","pm-1의 일 · 11분째"]);
  assert.equal(seen[2].who,"검수 봇");
  assert.deepEqual([seen[3].text,seen[3].where],["1번의 배포가 운영에 켜지면 재개 · 새 판","일하는 중"]);
  assert.equal(seen[4].text,"1월 2일 10:00 · 소유자가 휴대폰을 비울 수 있는 때");
  assert.match(seen[7].text,/개발 PM에게 맡겼지만 움직임 없음/u);
  assert.deepEqual(seen[2].history.map(entry=>entry.text),["개발 PM에게 맡김 · pm-2의 일","개발 PM이 회신함","검수 봇에게 맡김 · ot-2의 일"]);
  const html=renderItemBoard(board.read(now),now);
  assert.match(html,/16:45에 확인한 상태/u);
  assert.match(html,/&lt;b&gt;어느 쪽/u); assert.doesNotMatch(html,/<b>어느 쪽/u);
  assert.match(renderItemBoard(board.read(now+20*minute),now+20*minute),/새로 확인하지 못했습니다/u);
});

test("a busy secretary chat is not proof that each of its Items is moving",async t=>{
  const {db,state,time,item,send,view}=setup(t);
  state.items=[item(1,"in_progress",{chat:{id:"shared"}}),item(2,"in_progress",{chat:{id:"shared"}}),item(3)];
  state.working=["shared","secretary-3"];
  await time.sample(now);
  assert.deepEqual([view()[1].group,view()[2].group,view()[3].group,view()[3].who],["still","still","go","비서"]);
  // 확인한 뒤 회신이 오면 다음 확인 전까지 움직임 없음으로 떨어뜨리지 않는다.
  send("i1","software_pm","pm-1",now); state.working=["shared","pm-1"];
  await time.sample(now+5*minute);
  db.exec("UPDATE runtime_assignment SET reply='{}',replied_at="+(now+6*minute));
  assert.deepEqual([view(now+7*minute)[1].group,view(now+7*minute)[1].text],["go","개발 PM의 회신을 확인할 차례"]);
});

test("the secretary's turn starts at the last reply, and a postponed Item is not called unassigned",async t=>{
  const {state,time,item,send,view}=setup(t);
  state.items=[item(1),item(2,"planned"),item(3,"planned")]; state.working=["secretary-1"];
  send("i1","ot","ot-1",now-30*minute,now+3*minute); send("i2","software_pm","pm-2",now-90*minute,now-80*minute);
  state.items[2].status="needs_you";
  for (let at=now-24*60*minute; at<now; at+=15*minute) await time.sample(at);
  state.items[2].status="planned";
  await time.sample(now); await time.sample(now+5*minute);
  const seen=view(now+5*minute);
  assert.equal(seen[1].text,"처리 중 · 2분째");
  assert.deepEqual([seen[2].text,seen[3].text],["뒤로 미룸","아직 맡기지 않음"]);
  assert.deepEqual(seen[3].history[0],{time:"12월 30일 16:45~오늘 16:45",text:"내 답을 기다림"});
});

test("only the owner can open the page",async()=>{
  const page=itemBoardPage({authenticate:async request=>request.headers.get("who"),allows:who=>who==="owner",read:()=>({groups:[]})});
  const ask=(who,method="GET")=>page(new Request("https://example.invalid/items",{method,headers:who ? {who} : {}}));
  assert.deepEqual([(await ask()).status,(await ask("other")).status,(await ask("owner","POST")).status],[401,401,405]);
  const reply=await ask("owner"), nonce=/script-src 'nonce-([^']+)'/u.exec(reply.headers.get("content-security-policy"))[1];
  assert.equal(reply.status,200);
  assert.ok((await reply.text()).includes(`<script nonce="${nonce}">`));
});

test("Items the owner can clear at once share one card, and a question leads with its choices",async t=>{
  const {db,state,time,item,send,view,board}=setup(t);
  const wait=(day,why)=>({wait:{text:`Agent-One 대기 · 2027-01-0${day} 10:00까지 · ${why}`}}), phone="소유자가 휴대폰을 비울 수 있는 때";
  state.items=[item(1,"waiting",wait(2,phone)),item(2,"waiting",wait(3,phone)),item(3,"waiting",wait(2,"소유자가 결제를 확인할 때")),
    item(4,"needs_you",{doneMeans:"두 화면이 <같은> 값을 보인다",question:{text:"긴 설명 ".repeat(300),decisions:[{question:"어느 쪽으로 할까요?",replies:[{label:"그대로 둔다"},{label:"새로 만든다",recommended:true}]}]}}),
    item(5,"waiting",wait(2,"첫 백업 사본")),item(6,"waiting",wait(2,"첫 백업 사본"))];
  send("i4","software_pm","pm-4",now-9*minute,now-5*minute); send("other","ot","ot-9",now-9*minute);
  state.working=["ot-9","secretary-7"];
  await time.sample(now);
  assert.deepEqual([view()[1].group,view()[5].group],["me","wait"]);
  const html=renderItemBoard(board.read(now),now);
  assert.match(html,/<a href="#me"><b>3<\/b>내 차례/u);
  assert.match(html,/<a href="#wait"><b>2<\/b>/u);
  assert.match(html,/<details class="same" id="g1">.*Item 2개가 같은 이유로 기다림 · 1, 2.*<details id="i1">.*<details id="i2">.*<\/details><\/details><details id="i3">/su);
  assert.match(html,/어느 쪽으로 할까요\?<\/b><ul><li>그대로 둔다<\/li><li class="r">새로 만든다 \(추천\)<\/li><\/ul><\/div><p class="q">긴 설명/u);
  assert.match(html,/이해한 목표<\/b>두 화면이 &lt;같은&gt; 값을/u);
  assert.match(html,/봇 자리 5개 중 1개 사용/u);
});

test("the top line shows usage with its reading time and drops what it cannot read",t=>{
  const dataDir=mkdtempSync(join(tmpdir(),"item-board-")); t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
  const show=room=>renderItemBoard({checkedAt:now,room,groups:[]},now), at=offset=>(now+offset*minute)/1000;
  assert.deepEqual(readRoom({dataDir,pc:()=>({})}),{usage:[],freeMemory:undefined});
  assert.doesNotMatch(show(readRoom({dataDir,pc:()=>({})})),/class="room"/u);
  const write=(session,weekly)=>writeFileSync(join(dataDir,"orca-usage-readings.json"),JSON.stringify({series:{
    "local|claude|default|session":{points:[[at(-99),1,at(9)],session]},"local|claude|default|weekly":{points:[weekly]}}}));
  write([at(-5),42.4,at(60)],[at(-5),83,at(120)]);
  const html=show(readRoom({dataDir,pc:()=>({freeMemory:1024**3})}));
  assert.match(html,/Claude 사용량 5시간 42%, <b class="old">주간 83% \(18:45 초기화\)<\/b> · 16:40에 읽음 · <b class="old">PC 메모리 1\.0GB 남음/u);
  write([at(-90),97,at(-30)],[at(-90),50,at(120)]);
  assert.match(show(readRoom({dataDir,pc:()=>({})})),/5시간 한도는 16:15에 초기화됨, 주간 50% · 15:15에 읽음<\/p>/u);
});
