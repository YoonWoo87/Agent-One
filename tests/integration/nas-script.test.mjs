// 소유자가 Item에서 승인한 해시 고정 NAS 관리 스크립트만 한 번 실행되는지 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {mkdtempDisposableSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {DatabaseSync} from "node:sqlite";
import {openNasScript} from "../../packages/runtime/nas-script.mjs";

const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const script=Buffer.from("print('swap app server')\n"), scriptSha=sha(script);

function fixture(t) {
  const dir=mkdtempDisposableSync(join(tmpdir(),"nas-script-"));
  const db=new DatabaseSync(":memory:");
  t.after(()=>{db.close(); dir.remove();});
  const runnerFile=join(dir.path,"pc-nas-admin.py"), scriptFile=join(dir.path,"family_fix4_apply.py");
  writeFileSync(runnerFile,"runner"); writeFileSync(scriptFile,script);
  const runner={python:process.execPath,runner:runnerFile,runnerSha256:sha(Buffer.from("runner"))};
  const write=(travel={bot:"biseo",readerRoot:dir.path,scriptRunner:runner})=>
    writeFileSync(join(dir.path,"nas-deployment.json"),JSON.stringify({travel}));
  write();
  const item={uid:"item-153",number:153,version:9,status:"in_progress",chat:{id:"chat-travel"},
    owner:{botId:"biseo"},assignee:{botId:"biseo"}};
  const events=[
    {id:"e10",kind:"commented",actor:{kind:"bot",botId:"biseo",chatId:"chat-travel"},
      data:{text:`승인이 필요한 범위 — family_fix4_apply.py sha256 ${scriptSha}, 실패 시 rollback`}},
    {id:"e11",kind:"commented",actor:{kind:"owner"},data:{text:"승인",answers:"e10"}},
    {id:"e12",kind:"commented",actor:{kind:"owner"},data:{text:"보류",answers:"e10"}},
    {id:"e13",kind:"commented",actor:{kind:"bot",botId:"biseo",chatId:"chat-travel"},data:{text:"승인",answers:"e10"}},
  ];
  const state={item,events,runs:[],write,scriptFile,dir:dir.path};
  state.orca=async args=>{
    const after=args.indexOf("--after");
    const from=after<0 ? 0 : Number(args[after+1].slice(1));
    return {ok:true,result:{item:structuredClone(state.item),events:state.events.filter(e=>Number(e.id.slice(1))>from)}};
  };
  state.open=(session="chat-travel")=>openNasScript({dir:dir.path,db,scope:"scope",nativeSession:session,orca:state.orca,
    runScript:async(registered,parameters)=>{
      state.runs.push({registered,parameters,bytes:readFileSync(parameters.script)});
      return {state:"completed",exit_code:0,request_id:"r".repeat(32),output:"ok"};
    }});
  state.input={itemNumber:153,expectedVersion:9,project:"travel",scriptPath:scriptFile,scriptSha256:scriptSha,
    approvalEventId:"e11",purpose:"앱 서버 교체",timeout:600};
  return state;
}

test("an owner-approved script runs once from a verified copy, and the same approval does not run it again",async t=>{
  const f=fixture(t);
  const first=await f.open().execute(f.input);
  assert.equal(first.state,"completed");
  assert.equal(f.runs.length,1);
  assert.deepEqual(f.runs[0].bytes,script);
  assert.notEqual(f.runs[0].parameters.script,f.scriptFile);
  assert.equal(f.runs[0].parameters.purpose,"Agent-One Item 153 앱 서버 교체");
  assert.equal(f.runs[0].parameters.timeout,600);
  const again=await f.open().execute(f.input);
  assert.equal(again.state,"already_run");
  assert.equal(again.result.state,"completed");
  assert.equal(f.runs.length,1);
});

test("only the owner's approving answer to this bot's question naming the exact hash admits a script",async t=>{
  const f=fixture(t);
  assert.equal((await f.open().execute({...f.input,approvalEventId:"e12"})).state,"approval_not_found");
  assert.equal((await f.open().execute({...f.input,approvalEventId:"e13"})).state,"approval_not_found");
  assert.equal((await f.open().execute({...f.input,approvalEventId:"e10"})).state,"approval_not_found");
  f.events[0].data.text="승인이 필요한 범위 — family_fix4_apply.py sha256 5e474f57…";
  assert.equal((await f.open().execute(f.input)).state,"approval_not_found");
  assert.equal(f.runs.length,0);
});

test("a changed script, changed runner, missing runner or another chat runs nothing",async t=>{
  const f=fixture(t);
  writeFileSync(f.scriptFile,"print('other')\n");
  const changed=await f.open().execute(f.input);
  assert.equal(changed.state,"script_hash_mismatch");
  assert.equal(changed.actualSha256,sha(Buffer.from("print('other')\n")));
  assert.match(changed.next,/새 sha256/u);
  writeFileSync(f.scriptFile,script);
  writeFileSync(join(f.dir,"pc-nas-admin.py"),"changed");
  assert.equal((await f.open().execute(f.input)).state,"script_runner_changed");
  f.write({bot:"biseo",readerRoot:f.dir});
  assert.equal((await f.open().execute(f.input)).state,"script_runner_not_registered");
  await assert.rejects(f.open("another-chat").execute(f.input),/original authenticated/u);
  assert.equal(f.runs.length,0);
});

test("a stale Item version, an open question or a waiting Item runs nothing",async t=>{
  const f=fixture(t);
  assert.equal((await f.open().execute({...f.input,expectedVersion:8})).state,"item_changed");
  f.item.question={decisions:[{question:"승인?"}]};
  assert.equal((await f.open().execute(f.input)).state,"decision_pending");
  delete f.item.question;
  f.item.status="needs_you";
  assert.equal((await f.open().execute(f.input)).state,"item_not_active");
  assert.equal(f.runs.length,0);
});

test("an open web deployment on the same NAS holds the script",async t=>{
  const f=fixture(t);
  const shared=new DatabaseSync(":memory:");
  t.after(()=>shared.close());
  shared.exec("CREATE TABLE runtime_nas_request (project TEXT, item INTEGER, last_state TEXT, updated_at INTEGER)");
  shared.prepare("INSERT INTO runtime_nas_request VALUES('travel',180,'running',?)").run(Date.now());
  const held=openNasScript({dir:f.dir,db:shared,scope:"scope",nativeSession:"chat-travel",orca:f.orca,
    runScript:async()=>{ throw Error("must not run"); }});
  const result=await held.execute(f.input);
  assert.equal(result.state,"nas_busy");
  assert.equal(result.blockingItem,180);
});
