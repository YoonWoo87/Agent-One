// 사람이 한 요청이 운영에서 확인될 때까지 열려 있고, 봇이 찾은 일보다 먼저 시작되는지 확인한다.
import assert from "node:assert/strict";
import test from "node:test";
import {DatabaseSync} from "node:sqlite";
import {openOwnerRequests} from "../../packages/runtime/owner-requests.mjs";
import {openReleaseBundle} from "../../packages/runtime/release-bundle.mjs";
import {openItemBoard,renderItemBoard} from "../../packages/runtime/item-board.mjs";

const commit="c".repeat(40);
function setup(t) {
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(`CREATE TABLE runtime_assignment(scope TEXT,goal TEXT,revision INTEGER,assignment TEXT,role TEXT,title TEXT,chat TEXT,sending INTEGER,sending_at INTEGER,reply TEXT,replied_at INTEGER);
    CREATE TABLE runtime_item_time(scope TEXT,item TEXT,state TEXT,detail TEXT,started_at INTEGER,seen_at INTEGER,ended_at INTEGER)`);
  const status=new Map(), itemGoals=uid=>[{goal:uid,revision:1}];
  const releases=openReleaseBundle({db,scope:"s",transaction:change=>change()});
  const requests=openOwnerRequests({db,scope:"s",chat:"secretary",itemGoals,canonical:name=>name==="travel" ? "여행" : name,
    readItem:async number=>status.has(number) ? {uid:"i"+number,number,status:status.get(number)} : undefined});
  const board=openItemBoard({db,scope:"s",itemGoals,room:()=>({usage:[]}),requests:requests.shown});
  // 5분마다 하는 Item 확인을 흉내 낸다.
  const sample=()=>board.save([...status].filter(([,state])=>state!=="done").map(([number,state])=>({uid:"i"+number,number,status:state,title:"업무 "+number})),()=>[],Date.now()+1000);
  const assign=(number,reply=null)=>db.prepare("INSERT INTO runtime_assignment(scope,goal,revision,assignment,sending,reply) VALUES('s',?,1,'a',1,?)").run("i"+number,reply);
  const load=(bundle,number,foundByBots=false)=>{ releases.reserve("i"+bundle,{uid:"i"+number,number},{commit,change:"바뀜",postDeployCheck:"확인",foundByBots}); releases.settle("i"+number); };
  const add=(words,itemNumber)=>requests.manage({add:{words,askedAt:"2026-12-15",project:"travel",...(itemNumber && {itemNumber})}});
  const stage=()=>requests.shown().map(entry=>entry.stage);
  return {db,status,releases,requests,board,sample,assign,load,add,stage};
}

test("a request outlives its Item and its release, and closes only once it works in production",async t=>{
  const f=setup(t);
  f.status.set(1,"in_progress"); f.status.set(300,"planned");
  await f.add("여행지 사진이 나오게 해줘",1);
  assert.equal((await f.add("여행지 사진이 나오게 해줘",1)).requests.length,1);
  f.sample(); assert.deepEqual(f.stage(),["open"]);
  f.releases.open({uid:"i300",number:300},"여행");
  f.load(300,1); f.status.set(1,"done"); f.sample();
  assert.deepEqual(f.stage(),["next"]);
  const settle=outcome=>f.requests.manage({settle:{id:1,outcome,checked:"휴대폰에서 봄"}});
  assert.equal((await settle("works")).reason,"not_in_production");
  f.releases.lock("i300",commit); assert.deepEqual(f.stage(),["shipping"]);
  f.releases.record("i300",[{itemNumber:1,outcome:"applied",note:"운영 확인"}]);
  assert.deepEqual(f.stage(),["check"]);
  assert.equal(f.requests.remind([1],{state:"recorded"}).ownerRequests[0].itemNumber,1);
  assert.equal((await settle("not_working")).state,"reopened");
  assert.deepEqual(f.stage(),["new"]);
  f.status.set(2,"in_progress"); await f.requests.manage({link:{id:1,itemNumber:2}});
  f.sample(); assert.equal((await settle("works")).reason,"not_in_production");
  f.status.set(2,"done"); f.sample();
  assert.deepEqual((await settle("works")).requests,[]);
  const html=renderItemBoard(f.board.read(),Date.now());
  assert.match(html,/직접 요청하신 것[\s\S]*12월 15일 요청[\s\S]*여행지 사진이 나오게 해줘[\s\S]*✓ 되는 것을 확인함 · 휴대폰에서 봄/u);
  assert.equal(f.requests.shown(Date.now()+8*86_400_000).length,0);
});

test("work a bot found cannot start before a request that could start now",async t=>{
  const f=setup(t), hold=(number,notRequested)=>f.requests.hold("i"+number,"여행",notRequested)?.reason;
  assert.equal(hold(9),undefined);
  await f.add("봇을 Claude로 연결해줘");
  assert.equal(hold(9,{kind:"routine",why:"정기 점검"}),"owner_request_waiting");
  assert.equal(hold(8,{kind:"damage",why:"금액이 두 번 더해짐"}),undefined);
  f.assign(7,"{}"); assert.equal(hold(7),undefined);
  f.status.set(1,"planned"); await f.requests.manage({link:{id:1,itemNumber:1}}); f.sample();
  assert.equal(hold(1),undefined); assert.equal(hold(9),"owner_request_waiting");
  f.db.exec("INSERT INTO runtime_item_time VALUES('s','i1','owner','',1,1,NULL)");
  assert.equal(hold(9),undefined);
  f.db.exec("UPDATE runtime_item_time SET state='empty'"); assert.equal(hold(9),"owner_request_waiting");
  f.assign(1); assert.equal(hold(9),undefined);
  await f.add("달력 연결"); assert.equal(hold(9),"owner_request_waiting");
  await f.requests.manage({postpone:{id:2,ownerSaid:"다음 달에 하자"}}); assert.equal(hold(9),undefined);
});

test("small fixes bots found get one Item per release that carried a request",async t=>{
  const f=setup(t), hold=(number,kind="found")=>f.requests.hold("i"+number,"여행",kind ? {kind,why:"확인 중 찾음"} : undefined)?.reason;
  const ship=(bundle,...entries)=>{ f.releases.open({uid:"i"+bundle,number:bundle},"여행"); for (const [number,found] of entries) f.load(bundle,number,found);
    assert.equal(f.releases.lock("i"+bundle,commit).state,"locked"); };
  assert.equal(hold(10,null),undefined);
  ship(300,[1,false]);
  assert.equal(hold(10,null),"source_required");
  assert.equal(hold(10),undefined); assert.equal(hold(10),undefined);
  assert.ok(f.requests.foundByBots("i10"));
  assert.equal(hold(11),"one_round_per_release");
  assert.equal(hold(11,"damage"),undefined); assert.equal(hold(12,"routine"),undefined);
  ship(301,[10,true]);
  assert.equal(hold(13),"one_round_per_release");
  // 앞 배포에서 넘어온 확인은 새 요청이 나간 것으로 세지 않는다.
  assert.equal(f.releases.record("i300",[{itemNumber:1,outcome:"carried",note:"휴대폰",followUpItem:301}],()=>true).state,"recorded");
  assert.equal(hold(13),"one_round_per_release");
  ship(302,[2,false]); assert.equal(hold(13),undefined);
});
