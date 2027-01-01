// 합성 검토 회신의 정확한 귀속과 동일 사건 재전달 차단을 검증한다.
import assert from "node:assert/strict";
import {mkdirSync,mkdtempDisposableSync,readdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {execFileSync,spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";
import {receiveReview} from "../../packages/runtime/receive-github-review.mjs";
import {deniesDirectItemWait,secretaryPolicy} from "../../packages/runtime/orca-wait-command-hook.mjs";

test("the Agent-One tool hook denies direct Orca waiting and preserves normal writes",()=>{
  for(const command of [
    'orca bot item set 137 --status waiting --note "later"',
    '& "C:\\Program Files\\Orca\\orca.exe" bot item set 137 --expected-version 1 --status="WAITING"',
    "orca.exe 'bot' 'item' 'set' 137 '--status' 'waiting'",
    "Write-Output test; orca bot item set 137 --status waiting",
  ]) assert.equal(deniesDirectItemWait(command),true,command);
  for(const command of [
    "orca bot item show 137", "orca bot item set 137 --status in-progress",
    'orca bot item set 137 --comment "waiting for a review"',
  ]) assert.equal(deniesDirectItemWait(command),false,command);
});

test("the secretary cannot launch workers for a formal review or mark the Item done directly",()=>{
  const hook=(cmd)=>secretaryPolicy({hook_event_name:"PreToolUse",tool_name:"exec_command",tool_input:{cmd}});
  for(const project of ["V3","MyFolio","업무일지","가계부"]){
    assert.match(hook('"${ORCA_CLI_COMMAND:-orca}" orchestration worker-start --item 69 --task-title '+project),/assign_role/);
  }
  assert.match(hook('node /opt/Agent-One/named-worker.mjs A B C -- --item 69'),/assign_role/);
  assert.equal(hook('node "/opt/Agent-One/named-worker.mjs" --workspaces --repo name:V3'),null);
  assert.match(hook('node named-worker.mjs --workspaces; node named-worker.mjs A B C -- --item 69'),/assign_role/);
  for(const command of ["orca agent launch --agent codex","orca worktree create --agent codex",
    "orca orchestration dispatch --inject --task synthetic"])assert.match(hook(command),/assign_role/);
  assert.equal(hook("orca worktree list"),null);
  assert.match(hook('orca bot item done 69'),/complete_existing_item/);
  assert.match(hook('orca bot item set 69 --status=done'),/complete_existing_item/);
  assert.equal(hook('orca orchestration worker-start --help'),null);
  assert.equal(hook('orca bot item show 69'),null);
  assert.match(secretaryPolicy({hook_event_name:"PreToolUse",tool_name:"collaboration.spawn_agent"}),/PM/);
});

test("the secretary and an unknown role are kept from closing their own Item directly",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"agent-one-role-"));
  const hook=(role,cmd)=>{
    if(role)writeFileSync(join(dir.path,"SOUL.md"),"# SOUL\n\nAgent-One 역할 ID: "+role+"\n");
    return secretaryPolicy({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:cmd}},dir.path);
  };
  assert.match(hook(undefined,"orca bot item done 170"),/complete_existing_item/);
  assert.match(hook("secretary","orca bot item set 170 --status done"),/complete_existing_item/);
  for(const role of ["ot","wiki","technical_research"]){
    assert.equal(hook(role,"orca bot item done 170"),null,role);
    assert.equal(hook(role,"orca bot item set 170 --status done --comment closed"),null,role);
    assert.match(hook(role,"orca bot item set 170 --status waiting"),/advance_item/,role);
  }
});

test("a role outside the closing list cannot close its own Item directly",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"agent-one-role-"));
  const hook=(role,cmd)=>{
    writeFileSync(join(dir.path,"SOUL.md"),"# SOUL\n\nAgent-One 역할 ID: "+role+"\n");
    return secretaryPolicy({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:cmd}},dir.path);
  };
  // 알 수 없는 값, 비서를 닮은 값, PM 역할은 허용 목록에 없으므로 막힌다.
  for(const role of ["foo","secretary_x","secretary2","software_pm","audit_pm","ui_ux_pm","quant_pm"]){
    assert.match(hook(role,"orca bot item done 170"),/complete_existing_item/,role);
    assert.match(hook(role,"orca bot item set 170 --status=done"),/complete_existing_item/,role);
  }
});

test("a closing role cannot force-close an Item with an open PR, live worker or wait",()=>{
  using dir=mkdtempDisposableSync(join(tmpdir(),"agent-one-role-"));
  const hook=(role,cmd)=>{
    writeFileSync(join(dir.path,"SOUL.md"),"# SOUL\n\nAgent-One 역할 ID: "+role+"\n");
    return secretaryPolicy({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:cmd}},dir.path);
  };
  for(const role of ["ot","wiki","technical_research"]){
    for(const command of [
      "orca bot item done 170 --force --reason 'open PR'",
      "orca bot item done 170 --reason 'open PR' --force",
      "orca bot item done 170 --force=true --reason x",
      "orca bot item set 170 --status done --force --reason x",
      "orca bot item set 170 --status=done --force",
      '"C:\\Program Files\\Orca\\orca.exe" bot item done 170 --force --reason "x"',
    ])assert.match(hook(role,command),/--force/,role+" "+command);
    // 같은 역할의 평범한 닫기는 계속 허용된다.
    assert.equal(hook(role,"orca bot item done 170 --note 'forced nothing' --reason x"),null,role);
    assert.equal(hook(role,"orca bot item done 170"),null,role);
  }
});

test("a model check-in is scheduled at most two hours ahead",()=>{
  const now=Date.parse("2026-12-12T12:00:00+09:00");
  const hook=command=>secretaryPolicy({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command}},undefined,now);
  const create=by=>`orca automations create --name "회신 확인" --bot "Agent-One BISEO" --runs-in chat --once --by ${by} --prompt "Item 153 확인; 없으면 다시 예약"`;
  assert.equal(hook(create("2026-12-12T13:30:00+09:00")),null);
  assert.equal(hook(create("2026-12-12T14:00:00+09:00")),null);
  assert.match(hook(create("2026-12-12T16:30:00+09:00")),/2시간/);
  assert.match(hook(create('"2026-12-13 10:00"')),/2시간/);
  assert.match(hook('orca automations edit --id x --by=2026-12-13T01:00:00+09:00'),/advance_item/);
  assert.equal(hook('orca automations create --name review --bot B --on "github.pull_request" --prompt p'),null);
  assert.equal(hook('orca automations list --json'),null);
});

test("Claude Code and Antigravity inputs reach the same secretary policy",()=>{
  const claude=(tool_name,command)=>secretaryPolicy({hook_event_name:"PreToolUse",tool_name,tool_input:{command}});
  const antigravity=(name,CommandLine)=>secretaryPolicy({hookEventName:"PreToolUse",toolCall:{name,args:{CommandLine}}});
  for(const run of [command=>claude("Bash",command),command=>claude("PowerShell",command),command=>antigravity("run_command",command)]){
    assert.match(run("orca bot item set 137 --status waiting"),/advance_item/);
    assert.match(run("orca orchestration worker-start --item 69"),/assign_role/);
    assert.match(run("orca bot item done 69"),/complete_existing_item/);
    assert.equal(run("orca bot item show 69"),null);
  }
  for(const tool of ["Agent","Task","Workflow"])assert.match(claude(tool),/PM/);
  assert.match(antigravity("invoke_subagent"),/PM/);
  assert.equal(claude("TaskList"),null);
});

test("the tool hook installs beside existing settings of each provider",()=>{
  const source=fileURLToPath(new URL("../../packages/runtime/orca-wait-command-hook.mjs",import.meta.url));
  const command="orca bot item set 137 --status waiting";
  const own={type:"command",command:"user-hook",timeout:1};
  const cases={
    codex:{path:".codex/hooks.json",policy:".codex/agent-one-item-policy.mjs",
      before:{hooks:{PreToolUse:[{hooks:[own]}]}},read:config=>config.hooks.PreToolUse,
      input:{hook_event_name:"PreToolUse",tool_name:"exec_command",tool_input:{cmd:command}},
      denied:out=>out.hookSpecificOutput.permissionDecision},
    claude:{path:".claude/settings.json",policy:".claude/agent-one-item-policy.mjs",
      before:{model:"user-choice",hooks:{PreToolUse:[{matcher:"Edit",hooks:[own]}]}},read:config=>config.hooks.PreToolUse,
      input:{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command}},
      denied:out=>out.hookSpecificOutput.permissionDecision},
    antigravity:{path:".agents/hooks.json",policy:".agents/agent-one-role-policy.mjs",
      before:{"agent-one-item-wait":{PreToolUse:[{matcher:"run_command",hooks:[own]}]}},
      read:config=>[...config["agent-one-item-wait"].PreToolUse,...config["agent-one-role-policy"].PreToolUse],
      input:{hookEventName:"PreToolUse",toolCall:{name:"run_command",args:{CommandLine:command}}},
      denied:out=>out.decision},
  };
  for(const [provider,check] of Object.entries(cases)){
    using workspace=mkdtempDisposableSync(join(tmpdir(),"agent-one 봇 "));
    const config=join(workspace.path,check.path);
    mkdirSync(dirname(config));
    writeFileSync(config,JSON.stringify(check.before));
    const install=()=>execFileSync(process.execPath,[source,"--install","--provider="+provider,workspace.path]);
    install();
    const first=readFileSync(config,"utf8");
    install();
    assert.equal(readFileSync(config,"utf8"),first,provider);
    const saved=JSON.parse(first);
    const entries=check.read(saved);
    assert.equal(entries.length,2,provider);
    assert.deepEqual(entries[0].hooks,[own],provider);
    assert.equal(saved.model,check.before.model);
    const out=execFileSync(process.execPath,[join(workspace.path,check.policy)],{input:JSON.stringify(check.input),encoding:"utf8"});
    assert.equal(check.denied(JSON.parse(out)),"deny",provider);
  }
  using workspace=mkdtempDisposableSync(join(tmpdir(),"agent-one-hook-"));
  assert.throws(()=>execFileSync(process.execPath,[source,"--install","--provider=gemini",workspace.path],{stdio:"pipe"}),/antigravity/);
  assert.deepEqual(readdirSync(workspace.path),[]);
  const all=JSON.parse(execFileSync(process.execPath,[source,"--install","--provider=all",workspace.path],{encoding:"utf8"}));
  assert.equal(all.state,"installed");
  assert.deepEqual(all.providers.map(({provider})=>provider),Object.keys(cases));
  for(const check of Object.values(cases)){
    const out=execFileSync(process.execPath,[join(workspace.path,check.policy)],{input:JSON.stringify(check.input),encoding:"utf8"});
    assert.equal(check.denied(JSON.parse(out)),"deny");
  }
});

test("the tool hook upgrades the Stop command of earlier releases and keeps conflicting settings of one provider",()=>{
  const source=fileURLToPath(new URL("../../packages/runtime/orca-wait-command-hook.mjs",import.meta.url));
  const windows=process.platform==="win32";
  using workspace=mkdtempDisposableSync(join(tmpdir(),"agent-one-hook-"));
  const paths=["manager","root","config",...(windows?["orca","pwsh"]:[])].map(name=>join(workspace.path,name));
  const policy=join(workspace.path,".codex","agent-one-item-policy.mjs");
  const quote=arg=>"'"+arg.replaceAll("'",windows?"''":"'\\''")+"'";
  // This is the command text that v1.1.10 through v1.1.14 wrote.
  const released=digest=>(windows?"& ":"")+[process.execPath,policy].map(quote).join(" ")+" --turn-end "+[digest,...paths].map(quote).join(" ");
  const hooks=join(workspace.path,".codex","hooks.json");
  mkdirSync(dirname(hooks));
  writeFileSync(hooks,JSON.stringify({hooks:{Stop:[{hooks:[{type:"command",command:released("a".repeat(64)),timeout:60}]}]}}));
  const claude=join(workspace.path,".claude","settings.json");
  mkdirSync(dirname(claude));
  writeFileSync(claude,"\uFEFF"+JSON.stringify({model:"user-choice"}));
  const run=()=>spawnSync(process.execPath,[source,"--install","--provider=all",workspace.path,"b".repeat(64),...paths],{encoding:"utf8"});
  const upgraded=run();
  assert.equal(upgraded.status,0,upgraded.stderr);
  assert.deepEqual(JSON.parse(readFileSync(hooks,"utf8")).hooks.Stop,[{hooks:[{type:"command",command:released("b".repeat(64)),timeout:60}]}]);
  assert.equal(JSON.parse(readFileSync(claude,"utf8")).model,"user-choice");
  const manual=JSON.stringify({hooks:{PreToolUse:[{hooks:[{type:"command",command:"node agent-one-item-policy.mjs"}]}]}});
  writeFileSync(claude,manual);
  rmSync(join(workspace.path,".agents"),{recursive:true});
  const conflict=run();
  assert.equal(conflict.status,1);
  assert.deepEqual(JSON.parse(conflict.stdout).providers.map(({state})=>state),["installed","conflict","installed"]);
  assert.equal(readFileSync(claude,"utf8"),manual);
});

test("Secretary Stop calls the verified manager for the registered release and skips a rolled-back release",()=>{
  using workspace=mkdtempDisposableSync(join(tmpdir(),"agent-one-stop-"));
  const source=fileURLToPath(new URL("../../packages/runtime/orca-wait-command-hook.mjs",import.meta.url));
  const observed=join(workspace.path,"observed.json");
  const windows=process.platform==="win32";
  const digest="a".repeat(64);
  const manager=join(workspace.path,windows ? "manager.ps1" : "manager.mjs");
  const selected=join(workspace.path,"selected");
  writeFileSync(selected,digest);
  if (windows) writeFileSync(manager,`param($Action,$Root,$ConfigPath,$NodePath,$OrcaPath,$Mode,$ManifestSha256)
if ((Get-Content -LiteralPath (Join-Path $Root 'selected') -Raw) -ceq $ManifestSha256) {
  [IO.File]::WriteAllText($ConfigPath,$Mode+':'+$env:AGENT_ONE_BACKGROUND_WORK)
}`);
  else writeFileSync(manager,`import {readFileSync,writeFileSync} from "node:fs";
import {dirname,join} from "node:path";
const [action,root,config,mode,digest]=process.argv.slice(2);
if(action==="run" && readFileSync(join(root,"selected"),"utf8")===digest) writeFileSync(config,mode+":"+process.env.AGENT_ONE_BACKGROUND_WORK);`);
  const args=[digest,manager,workspace.path,observed];
  if (windows) args.push(process.execPath,execFileSync("where.exe",["pwsh.exe"],{encoding:"utf8"}).trim().split(/\r?\n/u)[0]);
  for (let i=0;i<2;i++) execFileSync(process.execPath,[source,"--install",workspace.path,...args]);
  const hooks=JSON.parse(readFileSync(join(workspace.path,".codex","hooks.json"),"utf8")).hooks;
  assert.equal(hooks.PreToolUse.length,1);
  assert.equal(hooks.Stop.length,1);
  assert.ok(hooks.Stop[0].hooks[0].command.includes("--turn-end"));
  const policy=join(workspace.path,".codex","agent-one-item-policy.mjs");
  const stop=(input={})=>execFileSync(process.execPath,[policy,"--turn-end",...args],
    {input:JSON.stringify({hook_event_name:"Stop",...input}),env:{...process.env,ORCA_AGENT_SESSION_ID:"synthetic-secretary"}});
  stop();
  assert.equal(readFileSync(observed,"utf8"),"item-turn-end:0");
  stop({background_tasks:[],session_crons:[]});
  assert.equal(readFileSync(observed,"utf8"),"item-turn-end:0");
  stop({background_tasks:[{id:"task-1",type:"shell",status:"running"}]});
  assert.equal(readFileSync(observed,"utf8"),"item-turn-end:1");
  writeFileSync(selected,"b".repeat(64));
  writeFileSync(observed,"stale candidate did not run");
  stop();
  assert.equal(readFileSync(observed,"utf8"),"stale candidate did not run");
});

test("the registered Mac review wakes the original Item chat just once",async()=>{
  using directory=mkdtempDisposableSync(join(tmpdir(),"agent-one-review-"));
  const args={issue:48,item:137,itemUid:"item-id",chat:"original-chat",commentId:10,ledger:join(directory.path,"receipt.sqlite")};
  const api="https://api.github.com/repos/YoonWoo87/Agent-One/issues/48";
  const url="https://github.com/YoonWoo87/Agent-One/issues/48";
  const reviewer={id:274031384,type:"User"};
  const review={id:10,user:reviewer,issue_url:api,html_url:url+"#issuecomment-10",body:"Synthetic signed review"};
  let sent=0;
  const github=path=>path.endsWith("/comments/10")?review:path.endsWith("/48")?
    {number:48,html_url:url,assignees:[reviewer]}:{id:1479445429,private:true};
  const completed=new Map();
  const orca=argv=>{
    if(argv[0]==="bot")return {ok:true,result:{item:{number:137,uid:"item-id",status:"planned",
      owner:{name:"Agent-One BISEO"},chat:{id:"original-chat"}}}};
    assert.equal(argv[2],"orca_session_id:original-chat");
    assert.equal(argv[4],"--retry-request");
    const stored=completed.get(argv[5]);
    return stored?.text===argv[3]?stored.reply:{ok:false};
  };
  const send=({target,text,requestId,begin},lost=false)=>{
    assert.equal(target,"orca_session_id:original-chat");
    if(!begin())return null;
    sent++;
    const reply={ok:true,result:{receipt:{orcaSessionId:"original-chat",requestId}}};
    completed.set(requestId,{text,reply});
    return lost?null:reply;
  };
  await assert.rejects(receiveReview({...args,chat:"other-chat"},{github,orca,send}),/Original/);
  await assert.rejects(receiveReview(args,{github:path=>path.endsWith("/comments/10")?{...review,user:{id:2,type:"User"}}:github(path),orca,send}),/outside/);
  const first=await receiveReview(args,{github,orca,send});
  assert.equal(first.state,"received");
  const unavailable=()=>{throw Error("No lookup should be needed to read a previous receipt");};
  assert.deepEqual(await receiveReview(args,{github:unavailable,orca:unavailable,send:unavailable}),{...first,duplicate:true});
  await assert.rejects(receiveReview({...args,chat:"other-chat"},{github:unavailable,orca:unavailable,send}),/already been bound/);
  assert.equal(sent,1);

  const lost={...args,ledger:join(directory.path,"lost.sqlite")};
  assert.equal((await receiveReview(lost,{github,orca,send:input=>send(input,true)})).state,"delivery_unconfirmed");
  assert.equal((await receiveReview(lost,{github:unavailable,orca,send:unavailable})).state,"received");
  assert.equal(sent,2);

  const unsent={...args,ledger:join(directory.path,"unsent.sqlite")};
  assert.equal((await receiveReview(unsent,{github,orca,send:unavailable})).state,"delivery_unconfirmed");
  const recovered=await Promise.all([
    receiveReview(unsent,{github,orca,send}),receiveReview(unsent,{github,orca,send}),
  ]);
  assert.equal(recovered[0].state,"received");
  assert.equal(recovered[1].requestId,recovered[0].requestId);
  assert.equal(sent,3);

  // The process stopped after arming the write gate, with no positive receipt.
  const uncertain={...args,ledger:join(directory.path,"uncertain.sqlite")};
  assert.equal((await receiveReview(uncertain,{github,orca,send:input=>{assert.equal(input.begin(),true);return null;}})).state,"delivery_unconfirmed");
  assert.equal((await receiveReview(uncertain,{github,orca,send:unavailable})).state,"delivery_unconfirmed");
  assert.equal(sent,3);
});

test("a Codex patch that mentions a blocked command is not blocked",()=>{
  const command="*** Begin Patch\n@@\n orca bot item set 1 --status waiting\n*** End Patch";
  assert.equal(secretaryPolicy({hook_event_name:"PreToolUse",tool_name:"apply_patch",tool_input:{command}}),null);
  assert.ok(secretaryPolicy({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command}}));
});
