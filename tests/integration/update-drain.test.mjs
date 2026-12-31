// 새 판본 설치 전 Agent-One 대화를 멈추게 하고 설치 뒤 이어서 하게 하는 비우기 절차를 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {DRAIN_FILE,EXPIRE_MS,GRACE_MS,activeDrain,agentOneBots,drain,finish,nasBusy,step} from "../../packages/runtime/update-drain.mjs";

const TAG="agent-one-v1.2.0", COMMIT="a".repeat(40);

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),"update-drain-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,"private"), botsRoot=join(root,"bots");
  mkdirSync(dir,{recursive:true});
  const bot=(name,role,id)=>{
    mkdirSync(join(botsRoot,name),{recursive:true});
    writeFileSync(join(botsRoot,name,"SOUL.md"),role ? `# ${name}\n\nAgent-One 역할 ID: ${role}\n` : `# ${name}\n`);
    writeFileSync(join(botsRoot,name,"bot.json"),JSON.stringify({id}));
  };
  bot("biseo","secretary","b-sec");
  bot("pm","software_pm","b-pm");
  bot("mine",null,"b-mine");
  const state={working:[],chats:{"b-sec":["sec-1"],"b-pm":["pm-1","pm-2"],"b-mine":["mine-1"]},sends:[],listOk:true,sendOk:true};
  const run=(file,args)=>{
    assert.equal(file,"orca");
    if (args[0]==="agent" && args[1]==="list") {
      if (!state.listOk) throw new Error("Orca is not running");
      return JSON.stringify({ok:true,result:{agents:state.working.map(orcaSessionId=>({orcaSessionId,state:"working"}))}});
    }
    if (args[0]==="bot" && args[1]==="chats") return JSON.stringify({ok:true,result:{chats:(state.chats[args[3]] ?? []).map(id=>({id}))}});
    if (args[0]==="agent" && args[1]==="send") { state.sends.push(args); return JSON.stringify({ok:state.sendOk}); }
    throw new Error("unexpected "+args.join(" "));
  };
  const base={dir,tag:TAG,commit:COMMIT,orca:"orca",run,botsRoot,dbPath:join(dir,"runtime.sqlite")};
  const file=()=>JSON.parse(readFileSync(join(dir,DRAIN_FILE),"utf8"));
  return {root,dir,botsRoot,state,base,file};
}

test("only bots with an Agent-One role ID are Agent-One bots",t=>{
  const f=fixture(t);
  assert.deepEqual(agentOneBots(f.botsRoot).sort(),["b-pm","b-sec"]);
  assert.deepEqual(agentOneBots(join(f.root,"none")),[]);
});

test("working Agent-One chats are asked once to stop at a checkpoint, a person's own chat is left alone",t=>{
  const f=fixture(t);
  f.state.working=["pm-1","mine-1","sec-1"];
  const first=step({...f.base,now:1000});
  assert.equal(first.state,"draining");
  assert.deepEqual(first.working,["pm-1","sec-1"]);
  assert.deepEqual(f.state.sends.map(args=>args[2]),["orca_session_id:pm-1","orca_session_id:sec-1"]);
  assert.ok(f.state.sends.every(args=>args.includes("--now")));
  assert.match(f.state.sends[0][3],/체크포인트/u);
  // The runtime sees the pending update and holds new assignments.
  assert.equal(activeDrain(f.dir,2000).tag,TAG);
  f.state.working=["pm-1","pm-2","mine-1"];
  assert.equal(step({...f.base,now:2000}).state,"draining");
  assert.deepEqual(f.state.sends.map(args=>args[2]).slice(2),["orca_session_id:pm-2"]);
  f.state.working=["mine-1"];
  assert.deepEqual(step({...f.base,now:3000}),{state:"ready",tag:TAG,forced:false,steered:["pm-1","sec-1","pm-2"]});
  const done=finish({dir:f.dir,orca:"orca",run:f.base.run,outcome:"installed",now:4000});
  assert.deepEqual(done.resumed,["pm-1","sec-1","pm-2"]);
  assert.ok(f.state.sends.slice(3).every(args=>!args.includes("--now") && /설치가 끝났습니다/u.test(args[3])));
  assert.equal(activeDrain(f.dir,5000),undefined);
  // The same release is not drained twice.
  f.state.working=["pm-1"];
  assert.equal(step({...f.base,now:6000}).state,"settled");
  assert.equal(f.state.sends.length,6);
});

test("a failed send is retried on the next look, and an unreadable Orca list is reported as unknown",t=>{
  const f=fixture(t);
  f.state.working=["pm-1"];
  f.state.sendOk=false;
  step({...f.base,now:1000});
  assert.deepEqual(f.file().steered,[]);
  f.state.sendOk=true;
  step({...f.base,now:2000});
  assert.deepEqual(f.file().steered,["pm-1"]);
  f.state.listOk=false;
  assert.equal(step({...f.base,now:3000}).state,"unknown");
});

test("after the grace period the install goes ahead, unless a NAS deployment is still running",t=>{
  const f=fixture(t);
  f.state.working=["pm-1"];
  step({...f.base,now:0});
  const db=new DatabaseSync(f.base.dbPath);
  db.exec("CREATE TABLE runtime_nas_request(last_state TEXT, updated_at INTEGER)");
  db.prepare("INSERT INTO runtime_nas_request VALUES('deploying',?)").run(GRACE_MS-1000);
  db.close();
  assert.equal(nasBusy(f.base.dbPath,GRACE_MS),true);
  assert.equal(step({...f.base,now:GRACE_MS}).state,"held_for_nas");
  const later=GRACE_MS+3*60*60_000;
  assert.equal(nasBusy(f.base.dbPath,later),false);
  // Past the 90-minute limit the drain is released, the chats are told to go on, and the old quiet wait applies.
  assert.equal(activeDrain(f.dir,EXPIRE_MS),undefined);
  assert.equal(step({...f.base,now:later}).state,"settled");
  assert.match(f.state.sends.at(-1)[3],/이전 판본으로 계속합니다/u);
  assert.equal(f.file().settled.outcome,"expired");
});

test("a forced install reports the chats still working",t=>{
  const f=fixture(t);
  f.state.working=["pm-1"];
  step({...f.base,now:0});
  const result=step({...f.base,now:GRACE_MS});
  assert.deepEqual([result.state,result.forced,result.working],["ready",true,["pm-1"]]);
});

test("a newer release replaces an unfinished drain and first resumes its chats",t=>{
  const f=fixture(t);
  f.state.working=["pm-1"];
  step({...f.base,now:0});
  step({...f.base,tag:"agent-one-v1.2.1",commit:"b".repeat(40),now:1000});
  assert.equal(f.file().tag,"agent-one-v1.2.1");
  assert.deepEqual(f.state.sends.map(args=>[args[2],args.includes("--now")]),
    [["orca_session_id:pm-1",true],["orca_session_id:pm-1",false],["orca_session_id:pm-1",true]]);
});

test("drain waits within one run and returns as soon as the chats are quiet",async t=>{
  const f=fixture(t);
  f.state.working=["pm-1"];
  let clock=0;
  const result=await drain({...f.base,settle:120_000,poll:30_000,clock:()=>clock,
    sleep:async ms=>{ clock+=ms; if (clock>=60_000) f.state.working=[]; }});
  assert.deepEqual([result.state,clock],["ready",60_000]);
  f.state.working=["pm-2"];
  const waiting=await drain({...f.base,settle:0,clock:()=>clock});
  assert.equal(waiting.state,"draining");
});

test("a deployment run as a script also holds the forced install, but an old mark does not",t=>{
  const f=fixture(t), db=new DatabaseSync(f.base.dbPath);
  db.exec("CREATE TABLE runtime_nas_script_run(state TEXT, started_at INTEGER)");
  db.prepare("INSERT INTO runtime_nas_script_run VALUES('running',?)").run(GRACE_MS-1000);
  db.close();
  assert.equal(nasBusy(f.base.dbPath,GRACE_MS),true);
  assert.equal(nasBusy(f.base.dbPath,GRACE_MS+3*60*60_000),false);
});
