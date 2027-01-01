// 열린 Item과 배포가 이어지는 모습을 보이는 화면이 기록에 있는 것만 말하는지 확인한다.
import assert from "node:assert/strict";
import test from "node:test";
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openItemBoard,itemBoardPage,readRoom,renderItemBoard} from "../../packages/runtime/item-board.mjs";
import {openReleaseBundle} from "../../packages/runtime/release-bundle.mjs";
import {openItemTime} from "../../packages/runtime/item-time.mjs";

const minute=60_000, now=new Date(2026,11,31,16,45).getTime();
function setup(t,requests=()=>[]) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE runtime_assignment(scope TEXT,goal TEXT,revision INTEGER,assignment TEXT,role TEXT,title TEXT,chat TEXT,sending INTEGER,sending_at INTEGER,reply TEXT,replied_at INTEGER);
    CREATE TABLE runtime_nas_request(scope TEXT,item_uid TEXT,last_state TEXT,updated_at INTEGER);
    CREATE TABLE runtime_item_repair(scope TEXT,item TEXT,assignment TEXT,plan TEXT,assigned INTEGER)`);
  const state={items:[],working:[]};
  const releases=openReleaseBundle({db,scope:"s",transaction:change=>change()});
  const board=openItemBoard({db,scope:"s",room:()=>({usage:[]}),requests,itemGoals:uid=>[{goal:uid,revision:1}]});
  const open=uid=>db.prepare("SELECT chat FROM runtime_assignment WHERE goal=? AND reply IS NULL").all(uid).map(row=>row.chat);
  const time=openItemTime({db,scope:"s",bot:()=>"bot",onSample:board.save,call:async args=>args[0]==="agent"
    ? {ok:true,result:{agents:state.working.map(orcaSessionId=>({orcaSessionId}))}} : {ok:true,result:{botId:"bot",items:state.items}},
    readers:{assignees:item=>open(item.uid),waitedItem:item=>/item:(\d+)/u.exec(item.wait?.text ?? "")?.[1],slot:()=>false,bundle:uid=>releases.get(uid)?.state==="open",held:()=>false,background:()=>false}});
  const item=(number,status="in_progress",extra={})=>({uid:"i"+number,number,status,title:"업무 "+number,chat:{id:"secretary-"+number},...extra});
  const send=(uid,role,chat,at,replied)=>db.prepare("INSERT INTO runtime_assignment VALUES('s',?,1,?,?,?,?,1,?,?,?)")
    .run(uid,chat+at,role,"[개발] V3 · Claude · "+chat+"의 일 · 3311041a",chat,at,replied ? "{}" : null,replied ?? null);
  const view=(at=now)=>Object.fromEntries(board.read(at).lanes.flatMap(lane=>[...lane.columns.flatMap(column=>column.cards),...lane.waiting]).map(card=>[card.number,card]));
  return {db,state,board,time,item,send,view,releases};
}

test("each Item shows its state and who is working or what it waits for",async t=>{
  const {state,time,item,send,view,board}=setup(t);
  state.items=[item(1),item(2),item(3,"waiting",{wait:{text:"Agent-One [item:1:i1] Item 1의 배포가 운영에 켜지면 재개 · 새 판"}}),
    item(5,"needs_you",{question:{text:"<b>어느 쪽</b>으로 할까요?"}}),item(6,"planned"),item(7),
    item(8,"waiting",{wait:{text:"Agent-One 대기 · 2027-01-01 09:45까지 · 첫 백업 사본"}})];
  send("i1","software_pm","pm-1",now-11*minute); send("i2","software_pm","pm-2",now-60*minute,now-30*minute); send("i2","ot","ot-2",now-6*minute);
  send("i7","software_pm","pm-7",now-20*minute);
  state.working=["pm-1","ot-2"];
  await time.sample(now);
  const seen=view();
  assert.deepEqual(Object.fromEntries(Object.entries(seen).map(([number,card])=>[number,card.status])),{1:"go",2:"go",3:"wait",5:"ask",6:"plan",7:"go",8:"wait"});
  assert.equal(seen[1].text,"개발 PM · pm-1의 일 · 11분째");
  assert.match(seen[2].text,/^검수 봇 · /u);
  assert.equal(seen[3].text,"1번의 배포가 운영에 켜지면 재개 · 새 판");
  assert.equal(seen[8].text,"내일 09:45 · 첫 백업 사본");
  assert.match(seen[7].text,/개발 PM에게 맡겼지만 움직임 없음/u);
  assert.deepEqual([seen[7].still,view(now+15*minute)[7].still],[false,true]);
  const html=renderItemBoard(board.read(now),now);
  assert.match(html,/16:45 확인/u);
  assert.match(html,/&lt;b&gt;어느 쪽/u); assert.doesNotMatch(html,/<b>어느 쪽/u);
  assert.match(renderItemBoard(board.read(now+20*minute),now+20*minute),/새로 확인하지 못했습니다/u);
});

test("a project reads from the finished release to the one going out and what follows",async t=>{
  const commit="c".repeat(40), asked=(id,name,itemNumber,stage="open")=>({id,name,words:`<원래 말 ${id}>`,project:"여행",itemNumber,stage,at:now});
  const requests=[asked(1,"장소 가이드",20,"shipping"),asked(2,"웹 줄 고치기",40),asked(3,"달력 연결",undefined,"new"),asked(4,"텔레그램 연결",10,"check"),asked(5,"별점",300)];
  const {state,time,item,view,board,releases}=setup(t,()=>requests);
  const load=(bundle,number)=>{ releases.reserve("i"+bundle,{uid:"i"+number,number,title:"여행: 수정 "+number},{commit,change:"바뀜",postDeployCheck:"확인"}); releases.settle("i"+number); };
  releases.open({uid:"i200",number:200,title:"[배포 묶음] 여행 (앱 1.43)"},"여행"); releases.settle("i200");
  releases.open({uid:"i300",number:300,title:"[배포 묶음] 여행 (200 다음)"},"여행"); load(300,20); load(300,21); releases.lock("i300",commit);
  releases.open({uid:"i400",number:400},"여행");
  state.items=[item(300,"in_progress",{title:"[배포 묶음] 여행 (앱 1.44)"}),item(40,"planned"),item(400,"planned"),
    item(50,"waiting",{wait:{text:"Agent-One [item:300:i300] Item 300의 배포가 운영에 켜지면 재개 · 새 판"}})];
  state.working=["secretary-300"];
  await time.sample(now);
  const lane=()=>board.read(now).lanes.find(entry=>entry.project==="여행");
  assert.deepEqual(lane().columns.map(column=>[column.link,...column.cards.map(card=>[card.title,card.status])]),
    [[undefined,["여행 앱 1.43 배포","done"]],["다음 배포",["여행 앱 1.44 배포","go"]],["그다음",["웹 줄 고치기","plan"],["달력 연결","plan"]]]);
  assert.deepEqual([view()[300].requests.map(row=>[row.name,row.state]),view()[300].fixes],[[["별점","확인 전"],["장소 가이드","확인 전"]],[{name:"수정 21",state:"확인 전"}]]);
  releases.record("i300",[{itemNumber:20,outcome:"applied",note:"운영 확인"},{itemNumber:21,outcome:"applied",note:"운영 확인"}]);
  assert.deepEqual([view()[300].requests[1].state,view()[300].fixes[0].state],["확인 남음","✓ 확인됨"]);
  assert.deepEqual(board.read(now).unconfirmed.map(row=>row.name),["텔레그램 연결"]);
  const html=renderItemBoard(board.read(now),now);
  for (const {name} of requests) assert.equal(html.split(name).length,2,name);
  assert.match(html,/&lt;원래 말 1&gt;/u);
  load(400,22);
  assert.deepEqual(lane().columns[2].cards.map(card=>[card.title,card.status,card.fixes[0].state]),[["여행 배포","plan","고침 끝"]]);
});

test("a busy secretary chat is not proof that each of its Items is moving",async t=>{
  const {db,state,time,item,send,view}=setup(t);
  state.items=[item(1,"in_progress",{chat:{id:"shared"}}),item(2,"in_progress",{chat:{id:"shared"}}),item(3)];
  state.working=["shared","secretary-3"];
  await time.sample(now);
  assert.deepEqual([1,2,3].map(number=>/알 수 없음/u.test(view()[number].text)),[true,true,false]);
  // 확인한 뒤 회신이 오면 다음 확인 전까지 움직임 없음으로 떨어뜨리지 않는다.
  send("i1","software_pm","pm-1",now); state.working=["shared","pm-1"];
  await time.sample(now+5*minute);
  db.exec("UPDATE runtime_assignment SET reply='{}',replied_at="+(now+6*minute));
  assert.deepEqual([view(now+7*minute)[1].status,view(now+7*minute)[1].text],["go","비서가 개발 PM의 회신을 확인할 차례"]);
});

test("the secretary's turn starts at the last reply",async t=>{
  const {state,time,item,send,view}=setup(t);
  state.items=[item(1)]; state.working=["secretary-1"];
  send("i1","ot","ot-1",now-30*minute,now+3*minute);
  await time.sample(now); await time.sample(now+5*minute);
  assert.equal(view(now+5*minute)[1].text,"비서가 처리 중 · 2분째");
});

test("only the owner can open the page",async()=>{
  const page=itemBoardPage({authenticate:async request=>request.headers.get("who"),allows:who=>who==="owner",read:()=>({lanes:[]})});
  const ask=(who,method="GET",path="")=>page(new Request("https://example.invalid/items"+path,{method,headers:who ? {who} : {}}));
  assert.deepEqual([(await ask()).status,(await ask("other")).status,(await ask("owner","POST")).status],[401,401,405]);
  const reply=await ask("owner"), nonce=/script-src 'nonce-([^']+)'/u.exec(reply.headers.get("content-security-policy"))[1];
  assert.equal(reply.status,200);
  const html=await reply.text();
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  // 대화 앱에서 들어왔을 때만 돌아가는 단추를 보인다.
  assert.match(html,/<a class="back" href="\/">[\s\S]*location\.hash==="#app"/u);
  // 휴대폰 홈 화면에 추가하는 데 쓰는 파일도 소유자에게만 준다.
  assert.match(html,/<link rel="manifest" href="items\/app\.webmanifest"/u);
  assert.match(reply.headers.get("content-security-policy"),/img-src 'self'; manifest-src 'self'/u);
  assert.equal((await ask("other","GET","/icon.png")).status,401);
  const app=await (await ask("owner","GET","/app.webmanifest")).json(), at="https://example.invalid/items/app.webmanifest";
  assert.deepEqual([app.display,new URL(app.start_url,at).pathname,new URL(app.icons[0].src,at).pathname],["standalone","/items","/items/icon-192.png"]);
  const icon=Buffer.from(await (await ask("owner","GET","/icon.png")).arrayBuffer());
  assert.deepEqual([icon.toString("latin1",1,4),icon.readUInt32BE(16),icon.readUInt32BE(20)],["PNG",512,512]);
  const small=Buffer.from(await (await ask("owner","GET","/icon-192.png")).arrayBuffer());
  assert.deepEqual([small.readUInt32BE(16),small.readUInt32BE(20)],[192,192]);
  // 삼성 인터넷의 설치 표시에 필요한 서비스 워커. 화면 전체를 맡되 아무것도 저장하지 않는다.
  const worker=await ask("owner","GET","/worker.js");
  assert.deepEqual([worker.status,worker.headers.get("service-worker-allowed")],[200,"/"]);
  assert.doesNotMatch(await worker.text(),/caches/u);
  assert.equal((await ask("other","GET","/worker.js")).status,401);
});

test("a question comes first with the recommended answer",async t=>{
  const {state,time,item,send,board}=setup(t);
  state.items=[item(3),item(4,"needs_you",{doneMeans:"두 화면이 <같은> 값을 보인다",question:{text:"긴 설명 ".repeat(300),decisions:[{question:"어느 쪽으로 할까요?",replies:[{label:"그대로 둔다"},{label:"새로 만든다",recommended:true}]}]}})];
  send("i4","software_pm","pm-4",now-9*minute,now-5*minute); send("other","ot","ot-9",now-9*minute);
  state.working=["ot-9","secretary-7"];
  await time.sample(now);
  const html=renderItemBoard(board.read(now),now);
  assert.match(html,/<b>1<\/b><strong>내 차례<\/strong>.*어느 쪽으로 할까요\?<\/h3><p>추천: 새로 만든다<\/p><p>다른 답: 그대로 둔다<\/p>.*긴 설명.*<main/su);
  assert.match(html,/<summary>목표<\/summary><p>두 화면이 &lt;같은&gt; 값을/u);
  assert.match(html,/봇 1\/5/u);
});

test("the top line shows usage with its reading time and drops what it cannot read",t=>{
  const dataDir=mkdtempSync(join(tmpdir(),"item-board-")); t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
  const show=room=>renderItemBoard({checkedAt:now,room,lanes:[]},now), at=offset=>(now+offset*minute)/1000;
  assert.deepEqual(readRoom({dataDir,pc:()=>({})}),{usage:[],freeMemory:undefined});
  assert.doesNotMatch(show(readRoom({dataDir,pc:()=>({})})),/class="room"/u);
  const write=(session,weekly)=>writeFileSync(join(dataDir,"orca-usage-readings.json"),JSON.stringify({series:{
    "local|claude|default|session":{points:[[at(-99),1,at(9)],session]},"local|claude|default|weekly":{points:[weekly]}}}));
  write([at(-5),42.4,at(60)],[at(-5),83,at(120)]);
  const html=show(readRoom({dataDir,pc:()=>({freeMemory:1024**3})}));
  assert.match(html,/Claude 5시간 42% · <b class="old">주간 83% \(18:45 초기화\)<\/b> \(16:40\) · <b class="old">메모리 1\.0GB/u);
  write([at(-90),97,at(-30)],[at(-90),50,at(120)]);
  assert.match(show(readRoom({dataDir,pc:()=>({})})),/5시간 한도는 16:15에 초기화됨 · 주간 50% \(15:15\)<\/p>/u);
});
