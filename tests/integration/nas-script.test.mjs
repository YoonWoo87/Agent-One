// 소유자가 Item에서 승인한 해시 고정 NAS 관리 스크립트만 한 번 실행되는지 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {mkdtempDisposableSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {DatabaseSync} from "node:sqlite";
import {candidatePlaceholder,openNasScript,runnerDeadline} from "../../packages/runtime/nas-script.mjs";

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
  shared.exec("CREATE TABLE runtime_nas_request (project TEXT, item INTEGER, candidate TEXT, last_state TEXT, updated_at INTEGER, baseline TEXT NOT NULL DEFAULT '{\"main\":1}')");
  shared.prepare("INSERT INTO runtime_nas_request(project,item,candidate,last_state,updated_at) VALUES('travel',224,?,'deployed',?)").run(deployed,Date.now()-3_600_000);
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
  f.shared.prepare("INSERT INTO runtime_nas_request(project,item,candidate,last_state,updated_at) VALUES('travel',225,?,'running',?)").run(notDeployed,Date.now());
  const line=[];
  const queue={queueScript:(config,project,item,s)=>{ line.push(["join",s]); return 1; },leaveScriptQueue:(project,uid,s)=>line.push(["leave",s])};
  const open=()=>openNasScript({dir:f.dir,db:f.shared,scope:"scope",nativeSession:"chat-travel",orca:f.orca,queue,
    runScript:async()=>({state:"completed"})});
  const held=await open().runOperation(f.run);
  assert.equal(held.state,"nas_busy");
  assert.match(held.next,/nas_operation_run/u);
  f.shared.prepare("UPDATE runtime_nas_request SET last_state='failed' WHERE item=225").run();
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

// 되돌릴 수 있는 운영 작업은 비서가 정해 실행한다(2026-12-22 소유자 결정).
function ownFixture(t,{source="GRANT SELECT ON a TO app;",entry={},outcomes={}}={}) {
  const f=fixture(t), db=new DatabaseSync(":memory:"), files={}, decisions=[], runs=[];
  t.after(()=>db.close());
  for (const [name,body] of Object.entries({apply:source,rollback:"REVOKE SELECT ON a FROM app;",check:"SELECT 1;"})) {
    const path=join(f.dir,name+".py");
    writeFileSync(path,body); files[name]={path,sha256:sha(Buffer.from(body))};
  }
  const reported={...files.apply,writes:true,rollbackScript:files.rollback,checkScript:files.check,...entry};
  db.exec("CREATE TABLE runtime_assignment (scope TEXT, reply TEXT)");
  db.prepare("INSERT INTO runtime_assignment VALUES('scope',?)").run(JSON.stringify({disposition:"ready",requiredOutputs:{operationScripts:[reported]}}));
  const nas=openNasScript({dir:f.dir,db,scope:"scope",nativeSession:"chat-travel",orca:f.orca,recordDecision:row=>decisions.push(row),
    runScript:async(registered,{script:path})=>{
      const name=path.split(/[\\/]/u).at(-1).replace(".py","");
      runs.push(name);
      return {state:"completed",exit_code:0,...outcomes[name]};
    }});
  const input={itemNumber:153,expectedVersion:9,project:"travel",scriptPath:files.apply.path,scriptSha256:files.apply.sha256,
    ownDecision:true,purpose:"표 권한 추가",timeout:60};
  return {...f,db,nas,runs,decisions,files,input};
}

test("the secretary runs a reported reversible script without the owner, checks it and records the decision",async t=>{
  const f=ownFixture(t);
  const result=await f.nas.execute(f.input);
  assert.equal(result.state,"completed");
  assert.equal(result.decidedBy,"secretary");
  assert.deepEqual(f.runs,["apply","check"]);
  assert.match(f.decisions[0].text,/표 권한 추가 \(결과: 성공\)/u);
  assert.equal((await f.nas.execute(f.input)).state,"already_run");
  assert.deepEqual(f.runs,["apply","check"]);
  await assert.rejects(f.nas.execute({...f.input,approvalEventId:"e11"}),/either/u);
});

for (const [name,outcomes,state,runs] of [
  ["the apply step fails",{apply:{exit_code:1}},"rolled_back",["apply","rollback"]],
  ["the check fails",{check:{exit_code:1}},"rolled_back",["apply","check","rollback"]],
  ["the rollback fails too",{check:{exit_code:1},rollback:{exit_code:1}},"rollback_failed",["apply","check","rollback"]],
  ["the apply result is unknown",{apply:{state:"unknown",exit_code:null}},"apply_unconfirmed",["apply"]],
]) test("a secretary-decided script ends safely when "+name,async t=>{
  const f=ownFixture(t,{outcomes});
  assert.equal((await f.nas.execute(f.input)).state,state);
  assert.deepEqual(f.runs,runs);
});

test("collecting a reply names every script that needs the owner, so they are asked at once",async t=>{
  const f=ownFixture(t,{source:"DELETE FROM trips;"});
  const reply=scripts=>JSON.stringify({requiredOutputs:{operationScripts:scripts}});
  const {apply,rollback}=f.files;
  assert.deepEqual(f.nas.ownerScripts(reply([apply,rollback])),[{name:"apply.py",sha256:apply.sha256,reasons:["데이터 삭제"]}]);
  assert.deepEqual(f.nas.ownerScripts(reply([rollback,{...apply,sha256:"0".repeat(64)},null])),[]);
  assert.deepEqual(f.nas.ownerScripts("회신 원문"),[]);
});

test("the secretary cannot decide unreported, irreversible or owner-only scripts",async t=>{
  for (const [options,state] of [
    [{entry:{sha256:"0".repeat(64)}},"operation_not_reported"],
    [{entry:{rollbackScript:undefined}},"rollback_not_ready"],
    [{entry:{checkScript:{path:"/missing.py",sha256:"1".repeat(64)}}},"rollback_not_ready"],
    [{entry:{writes:false,rollbackScript:undefined}},"rollback_not_ready"],
    [{source:"DELETE FROM trips;"},"owner_approval_required"],
    [{source:"ALTER ROLE app SUPERUSER;"},"owner_approval_required"],
    [{source:"import smtplib"},"owner_approval_required"],
  ]) {
    const f=ownFixture(t,options);
    assert.equal((await f.nas.execute(f.input)).state,state,JSON.stringify(options));
    assert.deepEqual(f.runs,[]);
  }
  const read=ownFixture(t,{source:"SELECT count(*) FROM trips;",entry:{writes:false,rollbackScript:undefined,checkScript:undefined}});
  assert.equal((await read.nas.execute(read.input)).state,"completed");
  assert.deepEqual(read.runs,["apply"]);
});

test("the secretary registers a reported template that restores itself, and no other",async t=>{
  const f=ownFixture(t), path=join(f.dir,"swap.py"), body=`swap ${candidatePlaceholder}`, hash=sha(Buffer.from(body));
  writeFileSync(path,body);
  const input={itemNumber:153,project:"travel",operation:"worker-swap",templatePath:path,templateSha256:hash,ownDecision:true,writes:true};
  assert.equal((await f.nas.registerOperation(input)).state,"operation_not_reported");
  const report=entry=>f.db.prepare("INSERT INTO runtime_assignment VALUES('scope',?)").run(JSON.stringify({requiredOutputs:{operationTemplates:[entry]}}));
  report({operation:"worker-swap",path,sha256:hash,writes:true,effect:"작업기 교체",rollback:""});
  assert.equal((await f.nas.registerOperation(input)).state,"operation_not_reported");
  report({operation:"worker-swap",path,sha256:hash,writes:true,effect:"작업기 교체",rollback:"실패하면 이전 컨테이너로 복귀"});
  assert.equal((await f.nas.registerOperation(input)).state,"registered");
  assert.equal(f.nas.listOperations("travel").operations[0].approval,"secretary");
});

// Item 225 재현: 수신기가 준비되지 않아 아무것도 바꾸지 않고 거절된 정산을, 수신기를 고친 뒤 그대로 다시 실행한다.
test("a script that was rolled back runs again with the same values once its condition is met",async t=>{
  const outcomes={apply:{exit_code:1,output:'{"reason":"receiver_not_ready"}'}};
  const f=ownFixture(t,{outcomes});
  assert.equal((await f.nas.execute(f.input)).state,"rolled_back");
  outcomes.apply={};
  assert.equal((await f.nas.execute(f.input)).state,"completed");
  assert.deepEqual(f.runs,["apply","rollback","apply","check"]);
  assert.equal((await f.nas.execute(f.input)).state,"already_run");
});

test("the same rolled-back script stops after three runs, and an unconfirmed or half-restored one never repeats",async t=>{
  const f=ownFixture(t,{outcomes:{apply:{exit_code:1}}});
  for (let run=0;run<3;run++) assert.equal((await f.nas.execute(f.input)).state,"rolled_back");
  const stopped=await f.nas.execute(f.input);
  assert.deepEqual([stopped.state,stopped.runState,stopped.attempts],["already_run","rolled_back",3]);
  for (const outcomes of [{apply:{state:"unknown",exit_code:null}},{check:{exit_code:1},rollback:{exit_code:1}}]) {
    const other=ownFixture(t,{outcomes});
    await other.nas.execute(other.input);
    assert.equal((await other.nas.execute(other.input)).state,"already_run");
  }
});

test("a reported read-only script can be read again",async t=>{
  const f=ownFixture(t,{source:"SELECT 2;",entry:{writes:false,rollbackScript:undefined,checkScript:undefined}});
  assert.equal((await f.nas.execute(f.input)).state,"completed");
  assert.equal((await f.nas.execute(f.input)).state,"completed");
  assert.deepEqual(f.runs,["apply","apply"]);
});

// Item 225 재현: 승인받은 게이트웨이 시작이 공용 잠금 때문에 쓰기 전에 거절되자 소유자에게 같은 승인을 다시 물었다.
test("an approved script that refused before writing runs again under the same approval, up to three times",async t=>{
  const refused={state:"completed",exit_code:1,output:'읽는 중\n{"stage":"precheck","state":"refused","reason":"publisher_lock_held"}\n'};
  const open=outcomes=>{
    const f=fixture(t), db=new DatabaseSync(":memory:"); let runs=0;
    t.after(()=>db.close());
    const nas=openNasScript({dir:f.dir,db,scope:"scope",nativeSession:"chat-travel",orca:f.orca,runScript:async()=>outcomes[Math.min(runs++,outcomes.length-1)]});
    return {...f,run:()=>nas.execute(f.input),runs:()=>runs};
  };
  const recovered=open([refused,{state:"completed",exit_code:0,output:'{"state":"applied"}'}]);
  assert.match((await recovered.run()).next,/다시 묻지 않습니다/u);
  assert.equal((await recovered.run()).exit_code,0);
  assert.equal((await recovered.run()).state,"already_run");
  const stuck=open([refused]);
  for (let i=0;i<3;i++) await stuck.run();
  const stopped=await stuck.run();
  assert.deepEqual([stopped.state,stopped.attempts,stuck.runs()],["already_run",3,3]);
  // 바꾸지 않았다는 말이 없거나 결과를 모르면 새 승인이 필요하다.
  for (const outcome of [{state:"completed",exit_code:1,output:'{"stage":"start","state":"failed"}'},{state:"completed",exit_code:1,output:"Traceback"},
    {state:"runner_failed",reason:"timeout"},{state:"completed",exit_code:0,output:'{"state":"refused"}'}]) {
    const other=open([outcome]);
    await other.run();
    assert.equal((await other.run()).state,"already_run");
  }
});

test("a registered operation that refused before writing runs again for the same commit",async t=>{
  const f=operationFixture(t);
  await f.openShared().registerOperation(f.registration);
  const outcomes=[{state:"completed",exit_code:1,output:'{"state":"refused","reason":"publisher_lock_held"}'},{state:"completed",exit_code:0}];
  const nas=openNasScript({dir:f.dir,db:f.shared,scope:"scope",nativeSession:"chat-travel",orca:f.orca,runScript:async()=>outcomes.shift()});
  assert.equal((await nas.runOperation(f.run)).exit_code,1);
  assert.equal((await nas.runOperation(f.run)).exit_code,0);
  assert.equal((await nas.runOperation(f.run)).state,"already_run");
});

// 같은 값으로 다시 실행하는 규칙. 끝난 상태를 모두 적어 두고, 승인 방식과 등록 여부에 상관없이 같은 답이 나오는지 본다.
const ended=(exit_code,last)=>({state:"completed",exit_code,...(last===undefined ? {} : {output:"진행 기록\n"+(typeof last==="string" ? last : JSON.stringify(last))+"\n"})});
const endings=[
  // [이름, 실행 결과, 운영에 남은 영향, 모두 실행할 수 있는 횟수]
  ["쓰기 전 거절",ended(1,{state:"refused",reason:"publisher_lock_held"}),"unchanged",3],
  // Item 225 재현: 사본 연습의 마지막 확인만 제한 시간을 넘겼고 운영은 그대로였다.
  ["운영을 바꾸지 않은 사본 연습 실패",ended(1,{state:"failed_helper_alive",mode:"rehearse",production_unchanged:true}),"unchanged",3],
  ["운영을 바꾸지 않은 사본 연습 성공",ended(0,{state:"rehearsed",production_unchanged:true}),"unchanged",3],
  ["적용 성공",ended(0,{state:"applied"}),"applied",1],
  ["출력 없는 성공",ended(0),"applied",1],
  ["0으로 끝난 refused",ended(0,{state:"refused"}),"applied",1],
  ["운영이 바뀐 실패",ended(1,{state:"failed",production_unchanged:false}),"unknown",1],
  ["운영이 바뀌었다는 refused",ended(1,{state:"refused",production_unchanged:false}),"unknown",1],
  ["true가 아닌 값",ended(1,{state:"failed",production_unchanged:"true"}),"unknown",1],
  ["말없는 실패",ended(1,{state:"failed"}),"unknown",1],
  ["예외로 끝남",ended(1,"Traceback"),"unknown",1],
  ["마지막 줄이 아닌 말",ended(1,'{"production_unchanged":true}\nTraceback'),"unknown",1],
  ["종료 코드 없음",{...ended(null,{production_unchanged:true})},"unknown",1],
  ["실행기 실패",{state:"runner_failed",reason:"timeout"},"unknown",1],
  ["전송 시간 초과",{state:"transport_timeout"},"unknown",1],
  ["전송 오류",{state:"transport_error",exit_code:1,output:'{"production_unchanged":true}'},"unknown",1],
  ["모르는 상태",{state:"something_new",exit_code:0},"unknown",1],
];

test("whether a NAS run may repeat depends only on what it left in production, for every way it can end",async t=>{
  for (const [name,outcome,effect,limit] of endings) {
    const f=fixture(t), db=new DatabaseSync(":memory:"); let runs=0;
    t.after(()=>db.close());
    const nas=openNasScript({dir:f.dir,db,scope:"scope",nativeSession:"chat-travel",orca:f.orca,runScript:async()=>{ runs++; return outcome; }});
    let last;
    for (let call=0;call<5;call++) last=await nas.execute(f.input);
    assert.deepEqual([last.state,last.effect,runs],["already_run",effect,limit],"approved: "+name);
  }
  for (const [name,outcome,effect,limit] of endings) {
    const f=operationFixture(t); let runs=0;
    await f.openShared().registerOperation(f.registration);
    const nas=openNasScript({dir:f.dir,db:f.shared,scope:"scope",nativeSession:"chat-travel",orca:f.orca,runScript:async()=>{ runs++; return outcome; }});
    let last;
    for (let call=0;call<5;call++) last=await nas.runOperation(f.run);
    assert.deepEqual([last.state,last.effect,runs],["already_run",effect,limit],"operation: "+name);
  }
});

test("a secretary-decided run follows the same rule, and one that changed nothing is not rolled back",async t=>{
  // 적용 결과가 모르는 실패면 되돌리고, 되돌린 것이 확인되면 다시 실행할 수 있다.
  for (const [name,outcome,effect] of endings) {
    const f=ownFixture(t,{outcomes:{apply:{exit_code:undefined,...outcome}}});
    const undone=effect==="unknown" && outcome.state==="completed", stopped=effect==="unchanged" && outcome.exit_code!==0;
    let last;
    for (let call=0;call<5;call++) last=await f.nas.execute(f.input);
    assert.deepEqual([last.state,last.effect],["already_run",undone ? "undone" : effect],name);
    assert.equal(f.runs.filter(run=>run==="apply").length,undone || effect==="unchanged" ? 3 : 1,name);
    assert.equal(f.runs.filter(run=>run==="rollback").length,undone ? 3 : 0,name);
    if (stopped) assert.match(f.decisions[0].text,/바꾸지 않고 멈춤/u,name);
  }
  // 되돌리기까지 실패하면 운영 상태를 모르므로 막는다.
  const half=ownFixture(t,{outcomes:{apply:{exit_code:1},rollback:{exit_code:1}}});
  assert.equal((await half.nas.execute(half.input)).state,"rollback_failed");
  assert.equal((await half.nas.execute(half.input)).effect,"unknown");
});

test("an interrupted run never overlaps, and only a read-only one may start again later",async t=>{
  for (const [writes,later] of [[true,"already_run"],[false,"completed"]]) {
    const f=ownFixture(t,writes ? {} : {source:"SELECT 3;",entry:{writes:false,rollbackScript:undefined,checkScript:undefined}});
    await f.nas.execute(f.input);
    const interrupt=started=>f.db.prepare("UPDATE runtime_nas_script_run SET state='running',result=NULL,finished_at=NULL,started_at=?").run(started);
    interrupt(Date.now());
    assert.equal((await f.nas.execute(f.input)).state,"already_run");
    interrupt(Date.now()-3_600_000);
    assert.equal((await f.nas.execute(f.input)).state,later);
  }
});

// 등록 실행기는 서명 최대 20초와 전송 제한(스크립트 제한+40초)을 쓴다. Agent-One이 먼저 끊으면 요청 ID와 결과를 잃는다.
test("Agent-One outwaits the registered runner's own limits, with room for a slow PC",()=>{
  for (const timeout of [1,60,600]) assert.ok(runnerDeadline(timeout)>=(20+timeout+40+30)*1000);
});

test("the secretary cannot register a template whose reported recovery says there is none",async t=>{
  for (const rollback of ["없음","없음."," 없습니다","없음 (수동 복구)","자동 복귀 없음","복귀 불가","해당 없음","불가능","미정","none","None","N/A","no","-"]) {
    const f=ownFixture(t), path=join(f.dir,"swap.py"), body=`swap ${candidatePlaceholder}`, hash=sha(Buffer.from(body));
    writeFileSync(path,body);
    f.db.prepare("INSERT INTO runtime_assignment VALUES('scope',?)").run(JSON.stringify({requiredOutputs:{operationTemplates:[{operation:"worker-swap",sha256:hash,effect:"작업기 교체",rollback}]}}));
    const result=await f.nas.registerOperation({itemNumber:153,project:"travel",operation:"worker-swap",templatePath:path,templateSha256:hash,ownDecision:true,writes:true});
    assert.equal(result.state,"operation_not_reported",rollback);
  }
});

test("the secretary's own decision does not overwrite a template the owner approved",async t=>{
  const f=operationFixture(t);
  await f.openShared().registerOperation(f.registration);
  const next=Buffer.from("IMAGE='travel:{{AGENT_ONE_CANDIDATE}}'\nprint('swap v2', IMAGE)\n");
  writeFileSync(f.templateFile,next);
  f.shared.exec("CREATE TABLE runtime_assignment (scope TEXT, reply TEXT)");
  f.shared.prepare("INSERT INTO runtime_assignment VALUES('scope',?)").run(JSON.stringify({requiredOutputs:{operationTemplates:[
    {operation:"app-server-swap",sha256:sha(next),effect:"앱 서버 교체",rollback:"이전 컨테이너로 복귀"}]}}));
  const {approvalEventId,...own}={...f.registration,templateSha256:sha(next),ownDecision:true};
  assert.equal((await f.openShared().registerOperation(own)).state,"owner_approval_required");
  assert.equal((await f.openShared().listOperations("travel")).operations[0].templateSha256,templateSha);
  // 소유자가 새 판을 승인하면 바꾼다.
  f.events.push({id:"e22",kind:"commented",actor:{kind:"bot",botId:"biseo",chatId:"chat-travel"},data:{text:`app-server-swap 새 판 sha256 ${sha(next)}`}},
    {id:"e23",kind:"commented",actor:{kind:"owner"},data:{text:"승인",answers:"e22"}});
  assert.equal((await f.openShared().registerOperation({...f.registration,templateSha256:sha(next),approvalEventId:"e23"})).state,"registered");
});

test("a registered operation runs only the latest successfully deployed commit",async t=>{
  const f=operationFixture(t);
  await f.openShared().registerOperation(f.registration);
  f.shared.prepare("INSERT INTO runtime_nas_request(project,item,candidate,last_state,updated_at) VALUES('travel',225,?,'deployed',?)").run(notDeployed,Date.now()-60_000);
  const old=await f.openShared().runOperation(f.run);
  assert.deepEqual([old.state,old.latestCandidate,f.opRuns.length],["candidate_superseded",notDeployed,0]);
  // 더 새 배포가 실패해 NAS가 이전 판으로 돌아온 경우에는 마지막 성공 후보를 그대로 쓴다.
  f.shared.prepare("INSERT INTO runtime_nas_request(project,item,candidate,last_state,updated_at) VALUES('travel',226,?,'failed',?)").run("c".repeat(40),Date.now());
  assert.equal((await f.openShared().runOperation({...f.run,candidate:notDeployed})).state,"completed");
});

test("a script the secretary already applied does not run again from another Item",async t=>{
  const f=ownFixture(t);
  assert.equal((await f.nas.execute(f.input)).state,"completed");
  f.item.uid="item-154"; f.item.number=154;
  const again=await f.nas.execute({...f.input,itemNumber:154});
  assert.deepEqual([again.state,again.effect,again.item],["already_run","applied",153]);
  assert.deepEqual(f.runs,["apply","check"]);
});

test("another Item may still run a script that only reads or that was rolled back",async t=>{
  for (const options of [{source:"SELECT 4;",entry:{writes:false,rollbackScript:undefined,checkScript:undefined}},{outcomes:{apply:{exit_code:1}}}]) {
    const f=ownFixture(t,options);
    const first=(await f.nas.execute(f.input)).state;
    f.item.uid="item-154"; f.item.number=154;
    assert.equal((await f.nas.execute({...f.input,itemNumber:154})).state,first);
  }
});

test("file deletions need the owner unless every literal target is under /tmp",async t=>{
  const ask=["rm -f /srv/travel/data.db","rm -f \"$DATA\"","rm --force /srv/a","rm -v -f /tmp/a /srv/b","rm -f /tmp/../srv/a",
    "find /srv/uploads -type f -delete","os.remove(path)","os.unlink('/srv/a')"];
  const pass=["rm -f /tmp/swap.lock","rm -f -- /tmp/a /tmp/b 2>/dev/null","rm -f '/tmp/a'; echo done","find /tmp/build -name '*.log' -delete",
    "os.remove('/tmp/swap.lock')","docker run --rm -f x","print('find the delete button')"];
  const f=ownFixture(t);
  for (const [sources,expected] of [[ask,["데이터 삭제"]],[pass,undefined]]) for (const source of sources) {
    const path=join(f.dir,"probe.py"); writeFileSync(path,source);
    const found=f.nas.ownerScripts(JSON.stringify({requiredOutputs:{operationScripts:[{path,sha256:sha(Buffer.from(source))}]}}));
    assert.deepEqual(found[0]?.reasons,expected,source);
  }
});

test("looking an older deployment up late does not make it the latest again",async t=>{
  const f=operationFixture(t);
  await f.openShared().registerOperation(f.registration);
  f.shared.prepare("INSERT INTO runtime_nas_request(project,item,candidate,last_state,updated_at) VALUES('travel',225,?,'deployed',?)").run(notDeployed,Date.now()-60_000);
  // 옛 배포의 상태를 늦게 확인해도 접수 순서는 그대로다.
  f.shared.prepare("UPDATE runtime_nas_request SET updated_at=? WHERE item=224").run(Date.now());
  assert.equal((await f.openShared().runOperation(f.run)).latestCandidate,notDeployed);
  f.shared.prepare("INSERT INTO runtime_nas_request VALUES('travel',200,?,'deployed',?,'{}')").run("d".repeat(40),Date.now());
  // 접수 뒤에 가져온 과거 기록은 밖에서 나중에 배포한 것일 수 있어 어느 쪽이 최신인지 모른다.
  for (const candidate of [notDeployed,"d".repeat(40)]) {
    const unknown=await f.openShared().runOperation({...f.run,candidate});
    assert.deepEqual([unknown.state,unknown.latestCandidate],["candidate_superseded",null]);
    assert.match(unknown.next,/approvalEventId/u);
  }
  // 다음 접수가 성공하면 다시 정해진다.
  f.shared.prepare("INSERT INTO runtime_nas_request(project,item,candidate,last_state,updated_at) VALUES('travel',226,?,'deployed',?)").run("e".repeat(40),Date.now());
  assert.equal((await f.openShared().runOperation({...f.run,candidate:"e".repeat(40)})).state,"completed");
});

test("with only imported history, different successful candidates leave the latest unknown",async t=>{
  const f=operationFixture(t);
  await f.openShared().registerOperation(f.registration);
  f.shared.prepare("UPDATE runtime_nas_request SET baseline='{}'").run();
  f.shared.prepare("INSERT INTO runtime_nas_request VALUES('travel',200,?,'deployed',?,'{}')").run("d".repeat(40),Date.now());
  const result=await f.openShared().runOperation(f.run);
  assert.deepEqual([result.state,result.latestCandidate,f.opRuns.length],["candidate_superseded",null,0]);
});

test("going back to an older deployed commit stays possible with the owner's approval",async t=>{
  const f=operationFixture(t);
  await f.openShared().registerOperation(f.registration);
  f.shared.prepare("INSERT INTO runtime_nas_request(project,item,candidate,last_state,updated_at) VALUES('travel',225,?,'deployed',?)").run(notDeployed,Date.now());
  const refused=await f.openShared().runOperation(f.run);
  assert.match(refused.next,/nas_script_run[^]*approvalEventId/u);
  // 안내대로 옛 커밋을 넣은 스크립트를 소유자가 승인하면 실행된다.
  const rendered=template.toString("utf8").replaceAll(candidatePlaceholder,deployed), hash=sha(Buffer.from(rendered));
  writeFileSync(f.templateFile,rendered);
  f.events.push({id:"e22",kind:"commented",actor:{kind:"bot",botId:"biseo",chatId:"chat-travel"},data:{text:`이전 판 복귀 sha256 ${hash}`}},
    {id:"e23",kind:"commented",actor:{kind:"owner"},data:{text:"승인",answers:"e22"}});
  const ran=await f.openShared().execute({itemNumber:153,expectedVersion:9,project:"travel",scriptPath:f.templateFile,scriptSha256:hash,approvalEventId:"e23",purpose:"이전 판 복귀",timeout:600});
  assert.equal(ran.state,"completed");
});

test("each step of a secretary-decided run renews the running mark, so a long rollback still holds the NAS",async t=>{
  const f=ownFixture(t);
  let clock=1_000_000_000_000; const ages=[];
  const nas=openNasScript({dir:f.dir,db:f.db,scope:"scope",nativeSession:"chat-travel",orca:f.orca,now:()=>clock,
    runScript:async(registered,{script:path})=>{
      clock+=12*60_000;
      ages.push(clock-f.db.prepare("SELECT started_at FROM runtime_nas_script_run").get().started_at);
      return {state:"completed",exit_code:path.endsWith("check.py") ? 1 : 0};
    }});
  assert.equal((await nas.execute(f.input)).state,"rolled_back");
  assert.deepEqual(ages,[12*60_000,12*60_000,12*60_000]);
});

test("a template registers without the owner only when its recovery text plainly says it restores",async t=>{
  const register=async rollback=>{
    const f=ownFixture(t), path=join(f.dir,"swap.py"), body=`swap ${candidatePlaceholder}`, hash=sha(Buffer.from(body));
    writeFileSync(path,body);
    f.db.prepare("INSERT INTO runtime_assignment VALUES('scope',?)").run(JSON.stringify({requiredOutputs:{operationTemplates:[{operation:"worker-swap",sha256:hash,effect:"작업기 교체",rollback}]}}));
    return (await f.nas.registerOperation({itemNumber:153,project:"travel",operation:"worker-swap",templatePath:path,templateSha256:hash,ownDecision:true,writes:true})).state;
  };
  for (const rollback of ["복귀하지 않음","안 함","no rollback","No automatic rollback","not available","rollback is not available","복귀는 수동","자동 복귀 안 됨",
    "되돌리기 없음","복원 불가","롤백 생략","롤백 대상 아님","복귀 TBD","복귀 스크립트 미작성","실패하면 복귀 안 만듦","자동 복귀: -","복귀; 없음","rollback is TBD",
    "생략한 롤백","restore previous TBD","롤백 미지원","이전 판으로 복귀하지 못함","사람이 직접 되돌림","without rollback","does not restore","복귀 필요","안 되돌림","스크립트 참고"])
    assert.equal(await register(rollback),"operation_not_reported",rollback);
  for (const rollback of ["실패하면 이전 컨테이너로 복귀","이전 컨테이너로 복귀","실패하면 이전 판으로 스스로 복귀한다","새 컨테이너가 뜨지 않으면 이전 컨테이너로 복귀",
    "상태 확인 실패 시 이전 이미지로 되돌림","자동 롤백","이전 접속문을 복원합니다","restores the previous container on failure","rolls back to the previous image"])
    assert.equal(await register(rollback),"registered",rollback);
});

test("line continuations and quoted, redirected or commented /tmp cleanups are read correctly",async t=>{
  const ask=["find /data -name x \\\n  -delete","rm -f \\\n /srv/b","rm -f /tmp/a \\\n /srv/b","rm \\\n -rf /srv/a","# note \\\nrm -f /srv/b",
    "rm -f /tmp/a; rm -f /data/b","trap 'rm -f /data/a' EXIT","trap 'rm -f /tmp/a; rm -f /data/b' EXIT","trap 'rm -f /tmp/a '\"$D\" EXIT",
    "rm -f /tmp/a /data/b # clean","rm -f /tmp/../data/a 2> /dev/null","rm -f /tmp/a > /data/b","rm -f /tmp/a 2>/dev/null /data/b","run(\"rm -f /tmp/a \"+path)",
    "rm -f /volume1/data \\","rm -rf /volume1/data \\","rm -f /volume1/data \\\n"];
  const pass=["trap 'rm -f /tmp/a' EXIT","trap \"rm -f /tmp/a\" EXIT INT TERM","rm -f /tmp/a 2> /dev/null","rm -f /tmp/a >/dev/null 2>&1","rm -f /tmp/a # clean",
    "rm -f /tmp/a \\\n /tmp/b","find /tmp/build -name x \\\n -delete"];
  const f=ownFixture(t);
  for (const [sources,expected] of [[ask,["데이터 삭제"]],[pass,undefined]]) for (const source of sources) {
    const path=join(f.dir,"probe.py"); writeFileSync(path,source);
    const found=f.nas.ownerScripts(JSON.stringify({requiredOutputs:{operationScripts:[{path,sha256:sha(Buffer.from(source))}]}}));
    assert.deepEqual(found[0]?.reasons,expected,source);
  }
});

test("a failure to renew the running mark never stops the check or the rollback",async t=>{
  const f=ownFixture(t,{outcomes:{check:{exit_code:1}}});
  f.db.exec("CREATE TRIGGER locked BEFORE UPDATE OF started_at ON runtime_nas_script_run BEGIN SELECT RAISE(ABORT,'database is locked'); END");
  assert.equal((await f.nas.execute(f.input)).state,"rolled_back");
  assert.deepEqual(f.runs,["apply","check","rollback"]);
});

// V2·V3를 여행과 함께 등록하면 세 비서가 같은 봇을 쓰므로 봇 ID만으로는 프로젝트가 갈리지 않는다.
test("a chat runs scripts only for the project it is registered for",async t=>{
  const f=fixture(t), runner=JSON.parse(readFileSync(join(f.dir,"nas-deployment.json"),"utf8")).travel.scriptRunner;
  const register=projects=>writeFileSync(join(f.dir,"nas-deployment.json"),JSON.stringify(Object.fromEntries(Object.entries(projects)
    .map(([name,chats])=>[name,{bot:"biseo",readerRoot:f.dir,scriptRunner:{...runner,...(chats ? {chats} : {})}}]))));
  const state=async project=>(await f.open().execute({...f.input,project})).state;
  // 이 대화는 여행 대화다. 소유자가 승인한 스크립트라도 다른 프로젝트 이름으로는 실행하지 않는다.
  register({travel:["chat-travel"],v2:["chat-v2"]});
  assert.equal(await state("v2"),"chat_not_registered");
  // 대화를 적지 않은 프로젝트라도 다른 프로젝트에 등록된 대화는 받지 않는다.
  register({travel:["chat-travel"],v3:undefined});
  assert.equal(await state("v3"),"chat_not_registered");
  // 잘못 적은 값은 제한 없음으로 읽지 않는다.
  register({travel:"chat-travel"});
  assert.equal(await state("travel"),"chat_not_registered");
  register({travel:["chat-travel"]});
  assert.equal(await state("v4"),"script_runner_not_registered");
  assert.equal(f.runs.length,0);
  assert.equal(await state("travel"),"completed");
  assert.equal(f.runs.length,1);
});

test("the registered chat also bounds registered operations",async t=>{
  const f=operationFixture(t), path=join(f.dir,"nas-deployment.json"), config=JSON.parse(readFileSync(path,"utf8"));
  config.travel.scriptRunner.chats=["chat-other"];
  writeFileSync(path,JSON.stringify(config));
  assert.equal((await f.openShared().registerOperation(f.registration)).state,"chat_not_registered");
  assert.equal((await f.openShared().runOperation(f.run)).state,"chat_not_registered");
});

test("the secretary decides only on scripts a PM reported to the project's own chat",async t=>{
  for (const [sender,expected] of [["orca_session_id:chat-v3","operation_not_reported"],["orca_session_id:chat-travel","completed"]]) {
    const f=ownFixture(t), path=join(f.dir,"nas-deployment.json"), config=JSON.parse(readFileSync(path,"utf8"));
    config.travel.scriptRunner.chats=["chat-travel"];
    writeFileSync(path,JSON.stringify(config));
    f.db.exec("ALTER TABLE runtime_assignment ADD COLUMN sender TEXT");
    f.db.prepare("UPDATE runtime_assignment SET sender=?").run(sender);
    assert.equal((await f.nas.execute(f.input)).state,expected);
  }
});

// NAS에서 따로 도는 긴 단계(이미지 빌드, DB 복원)는 시작만 하고 끝나며, 확인은 도는 동안 종료 코드 3과 running을 낸다(V3 a40·a50, V2 30·40).
const going={exit_code:3,output:'{"state":"running","step":"a50"}'};
test("a long step still running on the NAS is checked again, not rolled back or applied twice",async t=>{
  const outcomes={apply:{output:'{"state":"running"}'},check:going}, f=ownFixture(t,{outcomes});
  for (let call=0;call<5;call++) assert.equal((await f.nas.execute(f.input)).state,"still_running");
  assert.deepEqual(f.runs,["apply",...Array(5).fill("check")]);
  assert.match(f.decisions[0].text,/아직 진행 중/u);
  assert.equal(f.decisions.length,1);
  // 확인하다 연결이 끊긴 것은 단계가 실패했다는 뜻이 아니다.
  outcomes.check={state:"transport_timeout"};
  assert.equal((await f.nas.execute(f.input)).state,"still_running");
  outcomes.check={exit_code:0};
  assert.equal((await f.nas.execute(f.input)).state,"completed");
  assert.equal((await f.nas.execute(f.input)).effect,"applied");
  assert.equal(f.runs.filter(run=>run==="apply").length,1);
  assert.ok(!f.runs.includes("rollback"));
});

test("a long step that ends in failure is rolled back, and the wait does not use up its runs",async t=>{
  const outcomes={check:going}, f=ownFixture(t,{outcomes});
  for (let call=0;call<4;call++) await f.nas.execute(f.input);
  outcomes.check={exit_code:1,output:'{"state":"failed"}'};
  assert.equal((await f.nas.execute(f.input)).state,"rolled_back");
  outcomes.check={exit_code:0};
  assert.equal((await f.nas.execute(f.input)).state,"completed");
  assert.equal(f.runs.filter(run=>run==="apply").length,2);
});

test("another Item does not take over or repeat a step that is still running",async t=>{
  const f=ownFixture(t,{outcomes:{check:going}});
  await f.nas.execute(f.input);
  f.item.uid="item-154"; f.item.number=154;
  const other=await f.nas.execute({...f.input,itemNumber:154});
  assert.equal(other.state,"already_run");
  assert.equal(other.item,153);
  assert.deepEqual(f.runs,["apply","check"]);
});

test("an owner-approved check may repeat while it reports running; any other script may not",async t=>{
  const cases=[
    ["PM이 적은 확인 스크립트",sha=>({path:"C:/a.py",sha256:"0".repeat(64),writes:true,checkScript:{path:"C:/c.py",sha256:sha}}),5],
    ["읽기로 적은 스크립트",sha=>({path:"C:/c.py",sha256:sha,writes:false}),5],
    ["쓰는 스크립트",sha=>({path:"C:/c.py",sha256:sha,writes:true}),1],
    ["되돌리기 스크립트",sha=>({path:"C:/a.py",sha256:"0".repeat(64),rollbackScript:{path:"C:/c.py",sha256:sha}}),1],
    ["회신에 없는 스크립트",()=>({}),1],
  ];
  for (const [name,entry,expected] of cases) {
    const f=fixture(t), db=new DatabaseSync(":memory:"); let runs=0;
    t.after(()=>db.close());
    // 되돌리기·적용과 코드를 함께 담은 확인 파일은 쓰는 명령이 보여 읽기 스크립트로 인정되지 않는다.
    const source=Buffer.from("docker('volume','rm'); sh('docker run x')\n"); writeFileSync(f.scriptFile,source);
    f.events[0].data.text=f.events[0].data.text.replace(scriptSha,sha(source));
    db.exec("CREATE TABLE runtime_assignment (scope TEXT, reply TEXT)");
    db.prepare("INSERT INTO runtime_assignment VALUES('scope',?)").run(JSON.stringify({requiredOutputs:{operationScripts:[entry(sha(source))]}}));
    let outcome={state:"completed",...going};
    const nas=openNasScript({dir:f.dir,db,scope:"scope",nativeSession:"chat-travel",orca:f.orca,runScript:async()=>{ runs++; return outcome; }});
    const input={...f.input,scriptSha256:sha(source)};
    for (let call=0;call<5;call++) await nas.execute(input);
    assert.equal(runs,expected,name);
    // 끝난 뒤에는 원래 규칙대로 되풀이하지 않는다.
    outcome={state:"completed",exit_code:0,output:'{"state":"ok"}'};
    await nas.execute(input); await nas.execute(input);
    assert.equal(runs,expected===1 ? 1 : expected+1,name);
  }
});

// 2026-12-27 소유자 요청: 같은 목적과 범위 안에서 고친 스크립트는 다시 묻지 않는다.
// 글자 대조로는 삭제 범위를 보장할 수 없어, 같은 범위는 주석 줄과 sleep 숫자만 다른 판으로 한정한다.
function carriedFixture(t,source,{outcomes={},entry={}}={}) {
  const f=ownFixture(t,{source,outcomes,entry}), {apply}=f.files;
  f.events[0].data.text=`승인이 필요한 범위 — apply.py sha256 ${apply.sha256}`;
  assert.equal(f.nas.reviewAsk(f.events[0].data.text),undefined);
  const revise=(body,extra={})=>{
    const path=join(f.dir,"fixed.py"), hash=sha(Buffer.from(body));
    writeFileSync(path,body);
    const reported={path,sha256:hash,writes:true,rollbackScript:f.files.rollback,checkScript:f.files.check,...extra};
    f.db.prepare("INSERT INTO runtime_assignment VALUES('scope',?)").run(JSON.stringify({disposition:"ready",requiredOutputs:{operationScripts:[reported]}}));
    return f.nas.execute({...f.input,ownDecision:undefined,approvalEventId:"e11",scriptPath:path,scriptSha256:hash});
  };
  return {...f,revise};
}
const approvedSource="def run(argv):\n  subprocess.run(argv,timeout=30)\ndef clean(path):\n  os.remove(path)\nOLD='/volume1/travel/a'\nMAP={'old':'/tmp/x'}\nLIST=['/tmp/y']\nresult={}\nclean(OLD)\nclean(MAP['old'])\nfor item in LIST:\n  clean(item)\nWAIT=10\ntime.sleep(10)\nTARGET='/volume1/travel/old'\nrun('docker stop web')\nos.remove(TARGET)\nsql('''DELETE FROM sessions\nWHERE app='travel';''')\n";

const fixedSource=approvedSource.replace("WAIT=10\ntime.sleep(10)","# 대기를 늘렸다\nWAIT=10\ntime.sleep(60)");

test("a corrected script keeps the owner's approval when only comment lines and sleep numbers differ",async t=>{
  const f=carriedFixture(t,approvedSource);
  const result=await f.revise(fixedSource);
  assert.deepEqual([result.state,result.approvalEventId,result.carriedFrom],["completed","e11",f.files.apply.sha256]);
  assert.deepEqual(f.runs,["fixed","check"]);
  // 같은 승인으로 두 번 적용하지 않는다.
  assert.equal((await f.revise(fixedSource)).state,"already_run");
});

test("a shell script keeps the approval when a comment line and a sleep number change",async t=>{
  const source="#!/bin/sh\n# 이전 설명\nsleep 5\nrm -rf /volume1/travel/old\n";
  const f=carriedFixture(t,source);
  assert.equal((await f.revise(source.replace("이전","새").replace("sleep 5","sleep 30"))).state,"completed");
});

test("one approval does not apply a corrected script, another correction and the original",async t=>{
  const f=carriedFixture(t,approvedSource);
  assert.equal((await f.revise(fixedSource)).state,"completed");
  assert.equal((await f.revise("# 둘째 고친 판\n"+approvedSource)).state,"approval_not_found");
  assert.equal((await f.nas.execute({...f.input,ownDecision:undefined,approvalEventId:"e11"})).state,"approval_not_found");
  assert.deepEqual(f.runs,["fixed","check"]);
});

test("scripts named together in one approval each still run",async t=>{
  const f=carriedFixture(t,approvedSource);
  f.events[0].data.text+=" / second.py sha256 "+scriptSha;
  const input={...f.input,ownDecision:undefined,approvalEventId:"e11"};
  assert.equal((await f.nas.execute(input)).state,"completed");
  assert.equal((await f.nas.execute({...input,scriptPath:f.scriptFile,scriptSha256:scriptSha})).state,"completed");
});

test("a corrected script that fails is rolled back under the carried approval",async t=>{
  const f=carriedFixture(t,approvedSource,{outcomes:{check:{exit_code:1}}});
  assert.equal((await f.revise(fixedSource)).state,"rolled_back");
  assert.deepEqual(f.runs,["fixed","check","rollback"]);
});

for (const [name,body,extra] of [
  ["another deletion",approvedSource+"os.remove('/volume1/travel/photos')\n"],
  ["another target in the same variable",approvedSource.replace("/travel/old","/travel/db")],
  ["a wider condition on the next line",approvedSource.replace("WHERE app='travel'","WHERE true")],
  ["a permission change",approvedSource+"sql('ALTER ROLE app SUPERUSER')\n"],
  ["sending outside",approvedSource+"import smtplib\n"],
  ["another call of the function that deletes",approvedSource+"clean('/volume1/travel/db')\n"],
  ["another value for that call",approvedSource.replace("clean(OLD)","clean(NEXT)")],
  ["a target from the command line",approvedSource.replace("OLD='/volume1/travel/a'","OLD=sys.argv[1]")],
  ["another item in the list that is deleted",approvedSource.replace("clean(OLD)","clean(OLD)\nLIST.append('/volume1/travel/db')")],
  ["another value in the map that is deleted",approvedSource.replace("clean(OLD)","clean(OLD)\nMAP['old']='/volume1/travel/db'")],
  ["a target passed to a shell function",approvedSource+"sh('clean() { rm -f $1; }')\n"],
  ["no rollback",fixedSource,{rollbackScript:undefined}],
]) test("a corrected script needs the owner again for "+name,async t=>{
  const f=carriedFixture(t,approvedSource);
  assert.equal((await f.revise(body,extra)).state,extra ? "rollback_not_ready" : "approval_not_found");
  assert.deepEqual(f.runs,[]);
});

const removal="rm -rf /tmp/a /volume1/travel/old\n";
for (const [name,source,from,to] of [
  ["a removed existence check","if os.path.exists(FLAG):\n  os.remove('/volume1/travel/a')\n","if os.path.exists(FLAG):\n",""],
  ["another pushd directory","pushd /tmp/scratch\nrm -rf cache\n","/tmp/scratch","/volume1/travel"],
  ["another file the target is read from","read T < /tmp/target\nrm -rf \"$T\"\n","/tmp/target","/tmp/other"],
  ["a committed rehearsal","sql('BEGIN; DELETE FROM a; ROLLBACK;')\n","ROLLBACK","COMMIT"],
  ["added shred and mv",removal,removal,removal+"shred /volume1/travel/db\nmv /volume1/travel/x /dev/null\n"],
  ["a changed shebang","#!/bin/sh\n"+removal,"/bin/sh","/bin/bash"],
  ["a commented-out guard","cd /tmp/a || exit 1\nrm -rf cache\n","cd /tmp","# cd /tmp"],
  ["a comment after a continued line","rm -rf /tmp/a \\\n  /volume1/travel/old\n","  /volume1","# x\n  /volume1"],
  ["a number on a continued line","rm -rf /volume1/travel/a \\\nsleep 5\n","sleep 5","sleep 6"],
  ["a # line inside a heredoc","cat > /tmp/l <<EOF\n#keep\nEOF\n"+removal,"#keep","#drop"],
  ["a # line inside a quoted string","LIST='\n#/volume1/travel/a\n'\n"+removal,"#/volume1/travel/a","#/volume1/travel/db"],
  ["a # line inside a triple-quoted string","P='''\n# a\n'''\nos.remove(P)\n","# a","# b"],
  ["an encoding declaration",removal,removal,"# coding: utf-7\n"+removal],
  ["a comment the script reads back","#/volume1/travel/a\nrm -rf \"$(sed -n 1p \"$0\")\"\n","travel/a","travel/db"],
  ["a redefined sleep","sleep() { rm -rf \"/volume1/travel/$1\"; }\nsleep 1\n","sleep 1\n","sleep 2\n"],
]) test("a corrected script needs the owner again for "+name,async t=>{
  const f=carriedFixture(t,source);
  assert.equal((await f.revise(source.replace(from,to))).state,"approval_not_found");
  assert.deepEqual(f.runs,[]);
});

test("a carried approval runs a check or rollback that deletes only when the approval named it",async t=>{
  for (const [role,named] of [["rollbackScript",false],["checkScript",false],["rollbackScript",true]]) {
    const f=carriedFixture(t,approvedSource,{outcomes:{check:{exit_code:1}}});
    const path=join(f.dir,"wipe.py"), body="rm -rf /volume1/travel\n", hash=sha(Buffer.from(body));
    writeFileSync(path,body);
    if (named) f.events[0].data.text+=" / wipe.py sha256 "+hash;
    const result=await f.revise(fixedSource,{[role]:{path,sha256:hash}});
    if (named) assert.equal(result.state,"rolled_back");
    else { assert.equal(result.state,"owner_approval_required"); assert.deepEqual(f.runs,[]); }
  }
});

test("an approval is not carried once the approved script was applied, was withdrawn or belongs to an unseen script",async t=>{
  const fixed=fixedSource;
  const applied=carriedFixture(t,approvedSource);
  assert.equal((await applied.nas.execute({...applied.input,ownDecision:undefined,approvalEventId:"e11"})).state,"completed");
  assert.equal((await applied.revise(fixed)).state,"approval_not_found");
  const withdrawn=carriedFixture(t,approvedSource);
  withdrawn.events.push({id:"e12",kind:"commented",actor:{kind:"owner"},data:{text:"보류"}});
  assert.equal((await withdrawn.revise(fixed)).state,"approval_not_found");
  const unseen=carriedFixture(t,approvedSource);
  unseen.db.exec("DELETE FROM runtime_nas_script_asked");
  assert.equal((await unseen.revise(fixed)).state,"approval_not_found");
});

test("a question whose scripts are all the secretary's to decide is not put to the owner",async t=>{
  const own=ownFixture(t), {apply,rollback,check}=own.files;
  const text=`apply ${apply.sha256} / check ${check.sha256} / rollback ${rollback.sha256}`;
  assert.equal(own.nas.reviewAsk(text).reason,"decide_yourself");
  // 회신에 없는 스크립트나 삭제가 섞이면 그대로 묻는다.
  assert.equal(own.nas.reviewAsk(text+" "+"0".repeat(64)),undefined);
  assert.equal(own.nas.reviewAsk("해시가 없는 질문"),undefined);
  const deletes=ownFixture(t,{source:"DELETE FROM trips;"});
  assert.equal(deletes.nas.reviewAsk(deletes.files.apply.sha256),undefined);
});

test("runs recorded before this version keep their approval and running state",async t=>{
  const f=ownFixture(t), {apply}=f.files;
  const record=(approval,hash,state,result)=>f.db.prepare(`INSERT INTO runtime_nas_script_run(scope,project,item_uid,approval,script_sha256,item,purpose,state,result,started_at,finished_at)
    VALUES('scope','travel','item-153',?,?,153,'DB 복원',?,?,?,?)`).run(approval,hash,state,JSON.stringify(result),Date.now()-3_600_000,Date.now()-3_500_000);
  record("secretary",apply.sha256,"still_running",{state:"still_running",applied:{state:"completed",exit_code:0}});
  record("e11",scriptSha,"completed",{state:"completed",exit_code:0});
  assert.equal((await f.nas.execute(f.input)).state,"completed");
  assert.deepEqual(f.runs,["check"]);
  const approved=await f.nas.execute({...f.input,ownDecision:undefined,approvalEventId:"e11",scriptPath:f.scriptFile,scriptSha256:scriptSha});
  assert.equal(approved.state,"already_run");
});
