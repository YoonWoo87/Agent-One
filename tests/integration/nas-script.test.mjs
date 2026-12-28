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
  f.events.push({id:"e12",kind:"commented",actor:{kind:"owner"},data:{text:"보류",answers:"e10"}},
    {id:"e13",kind:"commented",actor:{kind:"bot",botId:"biseo",chatId:"chat-travel"},data:{text:"승인",answers:"e10"}});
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

test("a stale Item version, an open question or an Item awaiting the owner runs nothing",async t=>{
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

test("a script held by a busy NAS joins the NAS line, and the same approval runs it once the NAS is free",async t=>{
  const f=fixture(t);
  const shared=new DatabaseSync(":memory:");
  t.after(()=>shared.close());
  shared.exec("CREATE TABLE runtime_nas_request (project TEXT, item INTEGER, last_state TEXT, updated_at INTEGER)");
  shared.prepare("INSERT INTO runtime_nas_request VALUES('travel',180,'running',?)").run(Date.now());
  const line=[];
  const queue={queueScript:(config,project,item,sha)=>{ line.push(["join",project,item.uid,sha]); return 1; },
    leaveScriptQueue:(project,uid,sha)=>line.push(["leave",project,uid,sha])};
  const runs=[];
  const open=()=>openNasScript({dir:f.dir,db:shared,scope:"scope",nativeSession:"chat-travel",orca:f.orca,queue,
    runScript:async(registered,parameters)=>{ runs.push(parameters); return {state:"completed",exit_code:0}; }});
  const held=await open().execute(f.input);
  assert.equal(held.state,"nas_busy");
  assert.equal(held.position,1);
  assert.match(held.next,/같은 승인/u);
  assert.deepEqual(line,[["join","travel","item-153",f.input.scriptSha256]]);
  shared.prepare("UPDATE runtime_nas_request SET last_state='succeeded'").run();
  const done=await open().execute(f.input);
  assert.equal(done.state,"completed");
  assert.equal(runs.length,1);
  assert.deepEqual(line.at(-1),["leave","travel","item-153",f.input.scriptSha256]);
});

// Item 180(2026-12-19)의 실제 기록 모양: 비서가 댓글로 sha256을 적어 승인을 청했고, 소유자는 Item 댓글로 "승인"이라고만 답했다.
test("an owner's plain 승인 comment to the secretary's written request admits the script (Item 180 replay)",async t=>{
  const f=fixture(t);
  const bot={kind:"bot",botId:"biseo",chatId:"chat-travel"};
  f.item.status="waiting";
  f.events.splice(0,f.events.length,
    {id:"e5392",kind:"commented",actor:bot,data:{text:`소유자 승인 요청 — 운영 DB에 빠진 새 표 적용\n- 적용 apply_missing.py ${scriptSha}\n- 되돌리기 rollback_missing.py`}},
    {id:"e5393",kind:"commented",actor:bot,data:{text:"차단됨 (blocked_no_wake)"}},
    {id:"e5394",kind:"status",actor:bot,data:{from:"waiting",to:"waiting",note:"Agent-One 막힘"}},
    {id:"e5416",kind:"commented",actor:{kind:"owner"},data:{text:"승인",requestId:"f8f5f833-08e5-48b2-b0c7-15c66a6ce227",plain:true}},
    {id:"e5417",kind:"status",actor:bot,data:{from:"waiting",to:"working"}});
  const ran=await f.open().execute({...f.input,approvalEventId:"e5416"});
  assert.equal(ran.state,"completed");
  assert.equal(f.runs.length,1);
});

test("a plain comment approves only the latest written request that names the hash and was not superseded",async t=>{
  const f=fixture(t);
  const bot={kind:"bot",botId:"biseo",chatId:"chat-travel"};
  const request={id:"e20",kind:"commented",actor:bot,data:{text:`승인 요청 — sha256 ${scriptSha}`}};
  const plain=id=>({id,kind:"commented",actor:{kind:"owner"},data:{text:"승인",requestId:"r",plain:true}});
  // 요청 뒤 새 카드 질문이 끼면 그 "승인"은 새 질문의 답일 수 있다.
  f.events.splice(0,f.events.length,request,
    {id:"e21",kind:"commented",actor:bot,data:{text:"다른 질문",ask:{questions:[{prompt:"화면 A?",options:[{label:"승인"},{label:"보류"}]}]}}},plain("e22"));
  assert.equal((await f.open().execute({...f.input,approvalEventId:"e22"})).state,"approval_not_found");
  // 해시가 없는 요청 글에는 승인할 수 없다.
  f.events.splice(0,f.events.length,{...request,data:{text:"승인 요청 — 스크립트 실행"}},plain("e22"));
  assert.equal((await f.open().execute({...f.input,approvalEventId:"e22"})).state,"approval_not_found");
  // 승인 뒤 소유자가 보류하면 그 승인은 쓰지 않는다.
  f.events.splice(0,f.events.length,request,plain("e22"),{id:"e23",kind:"commented",actor:{kind:"owner"},data:{text:"잠깐 보류",plain:true}});
  assert.equal((await f.open().execute({...f.input,approvalEventId:"e22"})).state,"approval_not_found");
  // 다른 봇의 요청 글에 단 승인도 아니다.
  f.events.splice(0,f.events.length,{...request,actor:{kind:"bot",botId:"pm",chatId:"chat-pm"}},plain("e22"));
  assert.equal((await f.open().execute({...f.input,approvalEventId:"e22"})).state,"approval_not_found");
  assert.equal(f.runs.length,0);
});

// Item 180의 실제 카드 여러 답: "질문 → 답" 줄마다 고른 답이 적힌다.
test("a multi-question card answer approves only through an approving choice",async t=>{
  const f=fixture(t);
  const bot={kind:"bot",botId:"biseo",chatId:"chat-travel"};
  const ask={questions:[{prompt:"운영 스크립트를 실행할까요?",options:[{label:"진행"},{label:"보류"}]},
    {prompt:"스크롤은 이번에 줄일까요?",options:[{label:"이번에 줄이기"},{label:"다음에 줄이기"}]}]};
  const answer=text=>({id:"e31",kind:"commented",actor:{kind:"owner"},data:{text,requestId:"r",answers:"e30"}});
  f.events.splice(0,f.events.length,{id:"e30",kind:"commented",actor:bot,data:{text:`범위 — sha256 ${scriptSha}`,ask}},
    answer("운영 스크립트를 실행할까요? → 보류\n스크롤은 이번에 줄일까요? → 이번에 줄이기"));
  assert.equal((await f.open().execute({...f.input,approvalEventId:"e31"})).state,"approval_not_found");
  f.events[1]=answer("운영 스크립트를 실행할까요? → 진행\n스크롤은 이번에 줄일까요? → 다음에 줄이기");
  assert.equal((await f.open().execute({...f.input,approvalEventId:"e31"})).state,"completed");
});

// 2026-12-20 점검: 앱 서버 교체 스크립트를 배포마다 새로 써 승인을 8번 다시 물었다. 템플릿을 한 번 등록하면 배포마다 묻지 않는다.
const template=Buffer.from("IMAGE='travel:{{AGENT_ONE_CANDIDATE}}'\nprint('swap', IMAGE)\n"), templateSha=sha(template);
const deployed="5892dd527c1b48aba63ff209c6ed28ce9b969f56", notDeployed="98b7cb77".padEnd(40,"0");

function operationFixture(t) {
  const f=fixture(t);
  const shared=new DatabaseSync(":memory:");
  t.after(()=>shared.close());
  shared.exec("CREATE TABLE runtime_nas_request (project TEXT, item INTEGER, candidate TEXT, last_state TEXT, updated_at INTEGER)");
  shared.prepare("INSERT INTO runtime_nas_request VALUES('travel',224,?,'deployed',?)").run(deployed,Date.now()-3_600_000);
  const templateFile=join(f.dir,"app_server_swap.py");
  writeFileSync(templateFile,template);
  f.events.push(
    {id:"e20",kind:"commented",actor:{kind:"bot",botId:"biseo",chatId:"chat-travel"},
      data:{text:`등록할 운영 절차 — app-server-swap, 템플릿 sha256 ${templateSha}, 실패 시 자동 복귀`}},
    {id:"e21",kind:"commented",actor:{kind:"owner"},data:{text:"승인",answers:"e20"}});
  const runs=[];
  f.openShared=()=>openNasScript({dir:f.dir,db:shared,scope:"scope",nativeSession:"chat-travel",orca:f.orca,
    runScript:async(registered,parameters)=>{ runs.push({...parameters,bytes:readFileSync(parameters.script,"utf8")}); return {state:"completed",exit_code:0}; }});
  f.shared=shared; f.opRuns=runs; f.templateFile=templateFile;
  f.registration={itemNumber:153,project:"travel",operation:"app-server-swap",templatePath:templateFile,templateSha256:templateSha,approvalEventId:"e21",writes:true};
  f.run={itemNumber:153,expectedVersion:9,project:"travel",operation:"app-server-swap",candidate:deployed,timeout:600};
  return f;
}

test("a registered operation template runs for a deployed commit without asking again, once per commit",async t=>{
  const f=operationFixture(t);
  assert.equal((await f.openShared().runOperation(f.run)).state,"operation_not_registered");
  const registered=await f.openShared().registerOperation(f.registration);
  assert.equal(registered.state,"registered");
  // 등록 뒤 원본 파일이 바뀌어도 원장에 보관한 바이트를 쓴다.
  writeFileSync(f.templateFile,"print('changed')\n");
  const result=await f.openShared().runOperation(f.run);
  assert.equal(result.state,"completed");
  assert.equal(result.writes,true);
  assert.equal(f.opRuns.length,1);
  assert.equal(f.opRuns[0].bytes,`IMAGE='travel:${deployed}'\nprint('swap', IMAGE)\n`);
  assert.match(f.opRuns[0].purpose,/app-server-swap 5892dd52/u);
  assert.equal((await f.openShared().runOperation(f.run)).state,"already_run");
  assert.equal(f.opRuns.length,1);
  assert.deepEqual((await f.openShared().listOperations("travel")).operations.map(o=>[o.operation,o.templateSha256,o.writes]),
    [["app-server-swap",templateSha,true]]);
});

test("an operation runs only for a commit whose web deployment succeeded, and waits in the NAS line while busy",async t=>{
  const f=operationFixture(t);
  await f.openShared().registerOperation(f.registration);
  assert.equal((await f.openShared().runOperation({...f.run,candidate:notDeployed})).state,"candidate_not_deployed");
  f.shared.prepare("INSERT INTO runtime_nas_request VALUES('travel',225,?,'running',?)").run(notDeployed,Date.now());
  const line=[];
  const queue={queueScript:(config,project,item,s)=>{ line.push(["join",s]); return 1; },leaveScriptQueue:(project,uid,s)=>line.push(["leave",s])};
  const open=()=>openNasScript({dir:f.dir,db:f.shared,scope:"scope",nativeSession:"chat-travel",orca:f.orca,queue,
    runScript:async()=>({state:"completed"})});
  const held=await open().runOperation(f.run);
  assert.equal(held.state,"nas_busy");
  assert.match(held.next,/nas_operation_run/u);
  f.shared.prepare("UPDATE runtime_nas_request SET last_state='deployed' WHERE item=225").run();
  const done=await open().runOperation(f.run);
  assert.equal(done.state,"completed");
  assert.equal(line[0][1],done.renderedSha256);
  assert.deepEqual(line.at(-1),["leave",done.renderedSha256]);
});

test("registration needs the owner's approval of a request naming the operation and full template hash, and a candidate placeholder",async t=>{
  const f=operationFixture(t);
  f.events.push({id:"e22",kind:"commented",actor:{kind:"bot",botId:"biseo",chatId:"chat-travel"},data:{text:`템플릿 sha256 ${templateSha}`}},
    {id:"e23",kind:"commented",actor:{kind:"owner"},data:{text:"승인",answers:"e22"}},
    {id:"e24",kind:"commented",actor:{kind:"owner"},data:{text:"보류",answers:"e20"}});
  assert.equal((await f.openShared().registerOperation({...f.registration,approvalEventId:"e23"})).state,"approval_not_found");
  assert.equal((await f.openShared().registerOperation({...f.registration,approvalEventId:"e24"})).state,"approval_not_found");
  const fixed=Buffer.from("print('swap travel:5892dd52')\n");
  writeFileSync(f.templateFile,fixed);
  assert.equal((await f.openShared().registerOperation({...f.registration,templateSha256:sha(fixed)})).state,"template_without_candidate");
  assert.equal((await f.openShared().runOperation(f.run)).state,"operation_not_registered");
  assert.equal(f.opRuns.length,0);
});

test("a new template version needs a new approval, and the same version is not registered twice",async t=>{
  const f=operationFixture(t);
  assert.equal((await f.openShared().registerOperation(f.registration)).state,"registered");
  assert.equal((await f.openShared().registerOperation(f.registration)).state,"already_registered");
  const next=Buffer.from("IMAGE='travel:{{AGENT_ONE_CANDIDATE}}'\nprint('swap v2', IMAGE)\n");
  writeFileSync(f.templateFile,next);
  // 앞 승인(e21)은 앞 판의 sha256만 담았으므로 새 판을 등록하지 못한다.
  assert.equal((await f.openShared().registerOperation({...f.registration,templateSha256:sha(next)})).state,"approval_not_found");
  assert.equal((await f.openShared().listOperations("travel")).operations[0].templateSha256,templateSha);
});
