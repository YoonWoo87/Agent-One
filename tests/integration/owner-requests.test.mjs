// 사람이 한 요청이 운영에서 확인될 때까지 열려 있고, 봇이 찾은 일보다 먼저 시작되는지 확인한다.
import assert from "node:assert/strict";
import test from "node:test";
import {DatabaseSync} from "node:sqlite";
import {openOwnerRequests} from "../../packages/runtime/owner-requests.mjs";
import {openIssueBoard} from "../../packages/runtime/issue-board.mjs";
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
  const issues=openIssueBoard({db,scope:"s"});
  const requests=openOwnerRequests({db,scope:"s",listFinding:issues.listFinding,chat:"secretary",itemGoals,canonical:name=>name==="travel" ? "여행" : name,
    readItem:async number=>status.has(number) ? {uid:"i"+number,number,status:status.get(number)} : undefined});
  const board=openItemBoard({db,scope:"s",itemGoals,room:()=>({usage:[]}),requests:requests.shown});
  // 5분마다 하는 Item 확인을 흉내 낸다.
  const sample=()=>board.save([...status].filter(([,state])=>state!=="done").map(([number,state])=>({uid:"i"+number,number,status:state,title:"업무 "+number})),()=>[],Date.now()+1000);
  const assign=(number,reply=null)=>db.prepare("INSERT INTO runtime_assignment(scope,goal,revision,assignment,sending,reply) VALUES('s',?,1,'a',1,?)").run("i"+number,reply);
  const load=(bundle,number,foundByBots=false)=>{ releases.reserve("i"+bundle,{uid:"i"+number,number},{commit,change:"바뀜",postDeployCheck:"확인",foundByBots}); releases.settle("i"+number); };
  const add=(words,itemNumber)=>requests.manage({add:{name:words.slice(0,40),words,askedAt:"2026-12-15",project:"travel",...(itemNumber && {itemNumber})}});
  const stage=()=>requests.shown().map(entry=>entry.stage);
  return {db,status,releases,requests,issues,board,sample,assign,load,add,stage};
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
  const settle=outcome=>f.requests.manage({settle:{id:1,outcome,from:"첫 화면에서 검색을 누름",checked:"휴대폰에서 봄"}});
  assert.equal((await settle("works")).reason,"not_in_production");
  f.releases.lock("i300",commit); assert.deepEqual(f.stage(),["shipping"]);
  f.releases.record("i300",[{itemNumber:1,outcome:"applied",note:"운영 확인"}]);
  assert.deepEqual(f.stage(),["check"]);
  // 운영에 켠 배포 Item이 열려 있는 동안 확인을 끝낸다. 닫힌 뒤에는 깨울 곳이 없다.
  assert.deepEqual(f.requests.unchecked("i300").map(row=>row.id),[1]);
  assert.deepEqual(f.requests.unchecked("i9"),[]);
  assert.equal((await settle("not_working")).state,"reopened");
  assert.deepEqual(f.stage(),["new"]);
  f.status.set(2,"in_progress"); await f.requests.manage({link:{id:1,itemNumber:2}});
  f.sample(); assert.deepEqual(f.requests.unchecked("i2").map(row=>row.id),[1]);
  for (const from of [undefined," ","x".repeat(301)])
    assert.equal((await f.requests.manage({settle:{id:1,outcome:"works",from,checked:"휴대폰에서 봄"}})).reason,"walk_required");
  assert.deepEqual((await settle("works")).requests,[]);
  assert.deepEqual(f.requests.unchecked("i2"),[]);
  f.status.set(2,"done"); f.sample();
  const html=renderItemBoard(f.board.read(),Date.now());
  assert.match(html,/✓ 확인됨[\s\S]*12월 15일 요청\n여행지 사진이 나오게 해줘\n첫 화면에서 검색을 누름 → 휴대폰에서 봄/u);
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

test("a request done inside the release Item itself is settled there, only after the release is live",async t=>{
  const f=setup(t), settle=()=>f.requests.manage({settle:{id:1,outcome:"works",from:"메뉴를 누름",checked:"답이 나옴"}});
  f.status.set(300,"in_progress"); await f.add("메뉴가 나오게 해줘",300); f.sample();
  f.releases.open({uid:"i300",number:300},"여행");
  assert.equal((await settle()).reason,"not_in_production");
  f.db.exec("INSERT INTO runtime_release_entry(scope,bundle,item,item_number,commit_id,change,post_check,state,loaded_at) VALUES('s','i300','i300',300,'c','바뀜','확인','loaded',1)");
  f.releases.lock("i300",commit);
  assert.equal((await settle()).reason,"not_in_production");
  f.releases.record("i300",[{itemNumber:300,outcome:"applied",note:"운영 확인"}]);
  assert.deepEqual(f.requests.unchecked("i300").map(row=>row.id),[1]);
  assert.deepEqual((await settle()).requests,[]);
});

test("a request whose Item was closed without the check goes before work bots found",async t=>{
  const f=setup(t);
  f.status.set(1,"done"); await f.add("동료도 배포하게 해줘",1); f.sample();
  f.db.exec("UPDATE runtime_owner_request SET linked_at=1");
  f.status.set(5,"in_progress"); f.sample();
  assert.deepEqual(f.stage(),["check"]);
  assert.equal(f.requests.hold("i9","여행",{kind:"routine",why:"정기 점검"}).reason,"owner_request_waiting");
});

test("small faults bots found go onto the list instead of becoming work, except damage",async t=>{
  const f=setup(t), hold=(number,kind="found",why="확인 중 찾음")=>f.requests.hold("i"+number,"travel",kind ? {kind,why} : undefined)?.reason;
  // 배포 묶음을 쓰지 않는 프로젝트는 그대로 둔다.
  assert.equal(hold(10,null),undefined); assert.equal(hold(10),undefined);
  assert.ok(f.requests.foundByBots("i10"));
  f.releases.open({uid:"i300",number:300},"여행");
  assert.equal(hold(11,null),"source_required");
  assert.equal(hold(11,"found","달력 글자가 잘림"),"found_goes_to_list");
  assert.equal(hold(11,"found","달력 글자가 잘림"),"found_goes_to_list");
  const old=Date.now()-30*86_400_000;
  f.db.prepare("UPDATE runtime_issue SET at=?").run(old);
  const [finding,...rest]=f.issues.board({}).findings;
  assert.deepEqual([finding.text,rest.length],["달력 글자가 잘림",0]);
  assert.deepEqual(f.issues.board({answer:{id:finding.id,verdict:"accept",reason:"요청과 함께 고침"}}).findings,[]);
  assert.equal(hold(11,"damage"),undefined); assert.equal(hold(12,"routine"),undefined);
  f.assign(13,"{}"); assert.equal(hold(13),undefined);
});
