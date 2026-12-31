// 한도가 일찍 풀린 것이 확인된 봇 대화만, 초기화 시각마다 한 번 깨우는지 확인한다.
import assert from "node:assert/strict";
import {mkdirSync,mkdtempDisposableSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {RESUME_TEXT,resumeStalled,stoppedByLimit} from "../../packages/runtime/limit-resume.mjs";

const HOUR=3600_000, FAILED=1_797_751_499_000, NOW=FAILED+45*HOUR, RESET=FAILED+90*HOUR;
const points=(at,percent,reset=RESET)=>({points:[[(FAILED-HOUR)/1000,99,reset/1000],[at/1000,percent,reset/1000]]});
const free={"local|claude|default|weekly":points(NOW-HOUR,0),"local|claude|default|session":points(NOW-HOUR,3,NOW+HOUR)};

// chats의 값은 기본 대화(주간 한도로 멈춤)에서 바꿀 부분이다.
function world(t,chats,series=free,{sendFails=false,probe}={}) {
  const folder=mkdtempDisposableSync(join(tmpdir(),"limit-resume-"));
  t.after(()=>folder.remove());
  const dataDir=join(folder.path,"orca"), botsRoot=join(folder.path,"bots");
  mkdirSync(dataDir); mkdirSync(join(botsRoot,"pm"),{recursive:true});
  writeFileSync(join(botsRoot,"pm","SOUL.md"),"# 봇\n\nAgent-One 역할 ID: software_pm\n");
  writeFileSync(join(botsRoot,"pm","bot.json"),JSON.stringify({id:"id-pm"}));
  writeFileSync(join(dataDir,"orca-usage-readings.json"),JSON.stringify({version:1,series}));
  const db=new DatabaseSync(join(dataDir,"agent-session-domain.db"));
  db.exec("CREATE TABLE agent_session_records(session_id TEXT,record_json TEXT); CREATE TABLE journal_items(session_id TEXT,kind TEXT,sequence INTEGER,payload_json TEXT)");
  for (const [id,{provider="claude",outcome="failure",turnAt=FAILED,scope="7d",resetsAt=RESET,account={route:"system"}}] of Object.entries(chats)) {
    db.prepare("INSERT INTO agent_session_records VALUES(?,?)").run(id,JSON.stringify({provider,launchedAccount:account,lastTurn:{state:"settled",at:turnAt,outcome}}));
    db.prepare("INSERT INTO journal_items VALUES(?,'status',1,?)").run(id,JSON.stringify({observedAt:FAILED,
      body:{kind:"status",failure:{kind:"usageLimitReached",usageLimit:{blockers:[{provider:"claude",scope,resetsAt}],resetsAt}}}}));
  }
  db.close();
  const sends=[], probes=[]; let failing=sendFails;
  const run=(file,args)=>{
    if (file==="claude") { probes.push(args); const answer=probe(); if (answer instanceof Error) throw answer; return answer.map(event=>JSON.stringify(event)).join("\n")+"\n"; }
    if (args[1]==="chats") return JSON.stringify({ok:true,result:{chats:Object.entries(chats).filter(([,chat])=>!chat.outside).map(([id,chat])=>({id,closed:Boolean(chat.closed)}))}});
    if (args[1]==="send") { if (failing) throw new Error("Orca is closed"); sends.push(args.slice(2)); return JSON.stringify({ok:true}); }
    throw new Error("unexpected "+args.join(" "));
  };
  // 깨운 대화가 이어서 일하다 같은 한도에 다시 걸린 것처럼 적는다.
  const failAgain=(id,at)=>{
    using ledger=new DatabaseSync(join(dataDir,"agent-session-domain.db"));
    ledger.prepare("UPDATE agent_session_records SET record_json=json_set(record_json,'$.lastTurn.at',?) WHERE session_id=?").run(at,id);
    ledger.prepare("UPDATE journal_items SET payload_json=json_set(payload_json,'$.observedAt',?) WHERE session_id=?").run(at,id);
  };
  return {dataDir,sends,probes,failAgain,recover:()=>{ failing=false; },check:(now=NOW)=>resumeStalled({statePath:join(folder.path,"limit-resume.json"),orca:"orca",...(probe && {claude:"claude"}),run,botsRoot,dataDir,now})};
}

test("a chat stopped by a limit that reset early is resumed once",t=>{
  const w=world(t,{a:{}});
  assert.deepEqual(w.check(),{state:"checked",resumed:["a"]});
  assert.deepEqual(w.sends,[["orca_session_id:a",RESUME_TEXT,"--json"]]);
  // 깨운 뒤에도 같은 멈춤이 그대로 남아 있으면 되풀이하지 않는다.
  assert.deepEqual(w.check(NOW+HOUR),{state:"waiting",chats:1});
  assert.equal(w.sends.length,1);
});

test("a chat counts as stopped only until its limit resets or a later turn works",t=>{
  const w=world(t,{a:{},worked:{outcome:"success"},other:{turnAt:FAILED+HOUR},codex:{provider:"codex"}});
  const stopped=(chat,now=NOW,dataDir=w.dataDir)=>stoppedByLimit(chat,{dataDir,now});
  assert.equal(stopped("a"),true);
  assert.equal(stopped("a",RESET),false);
  for (const chat of ["worked","other","codex","unknown"]) assert.equal(stopped(chat),false,chat);
  // 기록을 읽지 못하면 알림을 막지 않는다.
  assert.equal(stopped("a",NOW,join(w.dataDir,"missing")),false);
});

test("nothing is sent while the limit is still used up or has not been read since the stop",t=>{
  const weekly="local|claude|default|weekly", session="local|claude|default|session";
  for (const series of [{...free,[weekly]:points(NOW-HOUR,100)},{...free,[weekly]:points(FAILED-1000,60)},
    {...free,[session]:points(NOW-HOUR,100,NOW+HOUR)},{[session]:free[session]},undefined]) {
    const w=world(t,{a:{}},series ?? {});
    assert.deepEqual(w.check(),{state:"waiting",chats:1});
    assert.deepEqual(w.sends,[]);
  }
  // 다른 한도가 100%였어도 그 초기화 시각이 지났으면 막지 않는다.
  assert.deepEqual(world(t,{a:{}},{...free,[session]:points(FAILED,100,NOW-HOUR)}).check().resumed,["a"]);
});

test("chats that Orca resumes itself, that went on, or that are not open Agent-One chats are left alone",t=>{
  const w=world(t,{past:{resetsAt:NOW-1},moved:{outcome:"success"},otherFailure:{turnAt:FAILED+HOUR},codex:{provider:"codex"}});
  assert.deepEqual(w.check(),{state:"none"});
  const outside=world(t,{closed:{closed:true},mine:{outside:true}});
  assert.deepEqual(outside.check(),{state:"checked",resumed:[]});
  // 봇 대화 목록은 느리므로, 깨울 필요가 없는 대화 때문에 다음 실행에서 다시 읽지 않는다.
  assert.deepEqual(outside.check(),{state:"waiting",chats:2});
  const unknown=world(t,{fable:{scope:"fableWeekly"},managed:{account:{route:"managed",accountId:"x"}}});
  assert.deepEqual(unknown.check(),{state:"waiting",chats:2});
  assert.deepEqual([w,outside,unknown].flatMap(({sends})=>sends),[]);
});

test("a send that fails is tried again on the next run",t=>{
  const w=world(t,{a:{}},free,{sendFails:true});
  assert.deepEqual(w.check(),{state:"checked",resumed:[],failed:[{chat:"a",reason:"Orca is closed"}]});
  w.recover();
  assert.deepEqual(w.check().resumed,["a"]);
});

const allowed=(more={})=>[{type:"system",subtype:"init"},{type:"rate_limit_event",rate_limit_info:{status:"allowed",isUsingOverage:false,...more}},{type:"result",is_error:false}];

// Orca는 창이 앞에 있을 때만 사용량을 읽는다. 자리를 비운 채 리셋권을 쓰면 기록은 100%로 남는다.
test("a limit that Orca has not read again is checked with one small request",t=>{
  const stale={...free,"local|claude|default|weekly":points(FAILED+1000,100)};
  const w=world(t,{a:{},b:{}},stale,{probe:()=>allowed()});
  assert.deepEqual(w.check().resumed,["a","b"]);
  assert.equal(w.probes.length,1);
  assert.ok(w.probes[0].includes("haiku"));
  // 깨운 뒤에는 더 확인하지 않는다.
  w.check(NOW+HOUR);
  assert.equal(w.probes.length,1);
  for (const answer of [new Error("You've hit your weekly limit"),allowed({status:"rejected"}),allowed({isUsingOverage:true}),
    [{type:"result",is_error:false}],[...allowed().slice(0,2),{type:"result",is_error:true}]]) {
    const blocked=world(t,{a:{}},stale,{probe:()=>answer});
    assert.deepEqual(blocked.check(),{state:"waiting",chats:1});
    assert.equal(blocked.probes.length,1);
  }
});

test("no request is sent when Orca already read the reset, nothing waits, or the account or limit cannot be checked",t=>{
  for (const [chats,series] of [[{a:{}},free],[{a:{outcome:"success"}},{}],[{a:{scope:"fableWeekly"},b:{account:{route:"managed",accountId:"x"}}},{}]]) {
    const w=world(t,chats,series,{probe:()=>assert.fail("must not ask")});
    w.check();
    assert.equal(w.probes.length,0);
  }
});

// 리셋권을 써도 초기화 시각은 바뀌지 않는다. 같은 주에 다시 막히고 또 리셋하면 다시 깨워야 한다.
test("a chat that is stopped again before the same reset time is resumed again, but not within an hour",t=>{
  const w=world(t,{a:{}},{},{probe:()=>allowed()});
  assert.deepEqual(w.check().resumed,["a"]);
  w.failAgain("a",NOW+60_000);
  assert.deepEqual(w.check(NOW+HOUR/2),{state:"waiting",chats:1});
  assert.equal(w.probes.length,1);
  assert.deepEqual(w.check(NOW+HOUR).resumed,["a"]);
  assert.equal(w.sends.length,2);
});
