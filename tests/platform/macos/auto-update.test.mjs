// Mac 자동 업데이트가 서명·해시를 확인하고 조용할 때만 업그레이드하는지 가짜 GitHub와 Orca로 시험한다.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {copyFileSync,existsSync,mkdirSync,mkdtempDisposableSync,readdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {alertBots,autopilotArgs,checkOnce,ensureAutopilot,latestTag,secretaryBot,setup,TRUSTED_KEY} from "../../../platform/macos/auto-update.mjs";

const sshKeygen=[ "/usr/bin/ssh-keygen", "C:/Windows/System32/OpenSSH/ssh-keygen.exe" ].find(path=>existsSync(path));
const OLD="a".repeat(40), NEW="b".repeat(40);
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");

test("the newest Mac release is picked and Windows-only or ambiguous tags are not trusted",()=>{
  assert.equal(latestTag(["agent-one-v1.1.16","agent-one-windows-x64-v1.1.20","agent-one-v1.2.0","agent-one-v1.1.9"]),"agent-one-v1.2.0");
  assert.equal(latestTag(["agent-one-v1.1.23","agent-one-windows-x64-v1.1.25","agent-one-macos-arm64-v1.1.24"]),"agent-one-macos-arm64-v1.1.24");
  assert.throws(()=>latestTag(["agent-one-windows-x64-v1.1.20"]),/No stable Mac release/u);
  assert.equal(latestTag(["agent-one-v1.2.0","agent-one-v01.3.0"]),"agent-one-v1.2.0");
  assert.ok(readFileSync(new URL("../../../release/allowed_signers",import.meta.url),"utf8").includes(`agent-one-release namespaces="agent-one-release" ${TRUSTED_KEY}`));
});

test("the secretary is found by the role line in its SOUL",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"bots-"));
  t.after(()=>folder.remove());
  for (const [name,role] of [["one","producer"],["two","secretary"]]) {
    mkdirSync(join(folder.path,name));
    writeFileSync(join(folder.path,name,"SOUL.md"),`# 봇\nAgent-One 역할 ID: ${role}\n`);
    writeFileSync(join(folder.path,name,"bot.json"),JSON.stringify({id:name+"-id"}));
  }
  assert.equal(secretaryBot(folder.path),"two-id");
  assert.equal(secretaryBot(join(folder.path,"missing")),null);
  assert.equal(alertBots(folder.path),"two-id");
  mkdirSync(join(folder.path,"three"));
  writeFileSync(join(folder.path,"three","SOUL.md"),"# 봇\nAgent-One 역할 ID: software_pm\n");
  writeFileSync(join(folder.path,"three","bot.json"),JSON.stringify({id:"three-id"}));
  assert.equal(alertBots(folder.path),"three-id,two-id");
  assert.equal(alertBots(join(folder.path,"missing")),null);
});

test("setup records the installed release as the starting point and writes a private LaunchAgent that runs every 10 minutes",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"setup-"));
  t.after(()=>folder.remove());
  const install=join(folder.path,"install"), digest="1".repeat(64), calls=[], config=join(folder.path,"private","config.json");
  mkdirSync(join(install,"releases",digest),{recursive:true});
  mkdirSync(join(folder.path,"private"));
  writeFileSync(join(install,"selected"),digest+"\n");
  writeFileSync(join(install,"releases",digest,"manifest.json"),JSON.stringify({commit:OLD}));
  const run=(file,args)=>{ calls.push([file,...args]);
    if (args[1]==="--paginate") return "agent-one-v1.1.15\nagent-one-windows-x64-v1.1.20\nagent-one-v1.1.16\n";
    if (args[0]==="api") return (args[1].endsWith("v1.1.15") ? OLD : NEW)+"\n";
    return ""; };
  const options={installRoot:install,config,launchers:"/Users/me/launchers",gh:"/opt/homebrew/bin/gh",
    orca:"/Applications/Orca.app/orca",node:"/usr/local/bin/node",home:folder.path,uid:501,run};
  const result=setup(options);
  assert.deepEqual(result.baseline,{tag:"agent-one-v1.1.15",commit:OLD});
  const plist=readFileSync(result.plist,"utf8"), runner=join(folder.path,"private","updater","run");
  assert.match(plist,/<key>StartInterval<\/key><integer>600<\/integer>/u);
  assert.match(plist,/<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/local\/bin:\/Applications\/Orca\.app:\/usr\/bin:/u);
  assert.match(readFileSync(runner,"utf8"),/releases\/\$selected\/platform\/macos\/auto-update\.mjs" run '.+settings\.json'/u);
  assert.equal(JSON.parse(readFileSync(result.settings,"utf8")).sshKeygen,"/usr/bin/ssh-keygen");
  assert.deepEqual(calls.at(-1),["/bin/launchctl","bootstrap","gui/501",result.plist]);
  if (process.platform==="darwin") {
    execFileSync("/usr/bin/plutil",["-lint",result.plist]);
    execFileSync("/bin/sh",["-n",runner]);
  }
  // 다시 켜도 이미 적용한 기록은 바꾸지 않는다.
  writeFileSync(join(folder.path,"private","updater","last-applied.json"),JSON.stringify({tag:"agent-one-v1.1.16",commit:NEW}));
  assert.deepEqual(setup(options).baseline,{tag:"agent-one-v1.1.16",commit:NEW});
  assert.throws(()=>setup({...options,installRoot:"relative"}),/absolute/u);
});

// 서명된 가짜 정식판을 만든다. 실제 ssh-keygen으로 서명하고 확인한다.
function world(root,{working=false,signWith,archiveBytes,manifestCommit=NEW,assetsListed=true,orcaDown=false}={}) {
  const install=join(root,"install"), state=join(root,"state"), assets=join(root,"assets"), keys=join(root,"keys");
  for (const dir of [install,state,assets,keys]) mkdirSync(dir,{recursive:true});
  const oldDigest="1".repeat(64);
  mkdirSync(join(install,"releases",oldDigest),{recursive:true});
  writeFileSync(join(install,"releases",oldDigest,"manifest.json"),JSON.stringify({commit:OLD}));
  writeFileSync(join(install,"selected"),oldDigest+"\n");
  writeFileSync(join(state,"last-applied.json"),JSON.stringify({tag:"agent-one-v1.1.16",commit:OLD}));
  for (const name of ["release","other"]) execFileSync(sshKeygen,["-q","-t","ed25519","-N","","-C",name,"-f",join(keys,name)]);
  const key=readFileSync(join(keys,"release.pub"),"utf8").trim().split(" ").slice(0,2).join(" ");
  const manifest=Buffer.from(JSON.stringify({commit:manifestCommit,files:[]})+"\n");
  const archive=Buffer.from("signed mac package");
  const short=NEW.slice(0,7), archiveName=`Agent-One-macos-arm64-${short}.tar.gz`, sums=`SHA256SUMS-${short}.txt`;
  writeFileSync(join(assets,archiveName),archiveBytes ?? archive);
  writeFileSync(join(assets,sums),`${sha(archive)}  ${archiveName}\n`);
  execFileSync(sshKeygen,["-q","-Y","sign","-f",join(keys,signWith||"release"),"-n","agent-one-release",join(assets,sums)]);
  const calls=[];
  const run=(file,args,options)=>{
    calls.push([file,...args]);
    if (file==="gh" && args[0]==="api" && args[1]==="--paginate") return "agent-one-v1.1.16\nagent-one-windows-x64-v1.1.20\nagent-one-v1.2.0\n";
    if (file==="gh" && args[0]==="release" && args[1]==="view") return JSON.stringify({targetCommitish:NEW,isDraft:false,isPrerelease:false,
      assets:(assetsListed ? [archiveName,sums,sums+".sig"] : ["Agent-One-windows-x64.zip"]).map(name=>({name}))});
    if (file==="gh" && args[0]==="api") return NEW+"\n";
    if (file==="gh" && args[1]==="download") { const dir=args[args.indexOf("--dir")+1]; for (const name of [archiveName,sums,sums+".sig"]) copyFileSync(join(assets,name),join(dir,name)); return ""; }
    if (file==="ssh") return execFileSync(sshKeygen,args,{input:options.input,stdio:["pipe","pipe","pipe"]}).toString();
    if (file==="orca") {
      if (orcaDown) throw new Error("Orca is not running");
      if (args[0]==="bot" && args[1]==="chats") return JSON.stringify({ok:true,result:{chats:[{id:"busy"}]}});
      if (args[0]==="agent" && args[1]==="send") return JSON.stringify({ok:true});
      return JSON.stringify({ok:true,result:{agents:working ? [{orcaSessionId:"busy"}] : []}});
    }
    if (file==="/usr/bin/pgrep") { if (args[0]==="-x") { const error=new Error("none"); error.status=1; throw error; }
      return `1 node ${install}/releases/x/platform/macos/operate.mjs viewer\n`+(working ? `2 node ${install}/releases/x/platform/macos/operate.mjs producer\n` : ""); }
    if (file==="tar") { const dir=args[3]; mkdirSync(join(dir,"Agent-One","package"),{recursive:true}); writeFileSync(join(dir,"Agent-One","package","manifest.json"),manifest);
      writeFileSync(join(dir,"Agent-One","manifest.sha256"),sha(manifest)+"\n"); return ""; }
    if (file==="node") { writeFileSync(join(install,"selected"),sha(manifest)); return "noise\n"+JSON.stringify({selected:sha(manifest),briefing:{state:"briefed"}})+"\n"; }
    throw new Error("unexpected "+file);
  };
  // Agent-One PM 봇 하나. 일하는 대화 "busy"가 이 봇의 대화다.
  mkdirSync(join(root,"bots","pm"),{recursive:true});
  mkdirSync(join(root,"private"),{recursive:true});
  writeFileSync(join(root,"bots","pm","SOUL.md"),"# PM\n\nAgent-One 역할 ID: software_pm\n");
  writeFileSync(join(root,"bots","pm","bot.json"),JSON.stringify({id:"bot-1"}));
  const settings={installRoot:install,config:join(root,"private","config.json"),launchers:join(root,"launchers"),gh:"gh",orca:"orca",node:"node",sshKeygen:"ssh",tar:"tar"};
  return {settings,state,run,calls,key,base:{settings,stateDir:state,run,trustedKey:key,arch:"arm64",botsRoot:join(root,"bots"),drainOptions:{settle:0}}};
}

test("a signed newer release asks a working bot to stop at a checkpoint, upgrades once it is quiet, then resumes it",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const busy=world(folder.path,{working:true});
  assert.equal((await checkOnce(busy.base)).status,"verified_draining_running_work");
  assert.ok(!busy.calls.some(call=>call[0]==="node"));
  const sends=()=>busy.calls.filter(call=>call[0]==="orca" && call[1]==="agent" && call[2]==="send");
  assert.equal(sends().length,1);
  assert.ok(sends()[0].includes("--now"));
  assert.match(sends()[0][4],/체크포인트/u);
  // 다음 확인에서도 일하고 있으면 같은 대화에 다시 보내지 않는다.
  assert.equal((await checkOnce(busy.base)).status,"verified_draining_running_work");
  assert.equal(sends().length,1);
  const calm={...busy.base,run:(file,args,options)=>file==="orca" && args[1]==="list" ? JSON.stringify({ok:true,result:{agents:[]}}) : busy.run(file,args,options)};
  const installed=await checkOnce(calm);
  assert.deepEqual([installed.status,installed.tag,installed.previous,installed.briefing.state],["installed","agent-one-v1.2.0",OLD,"briefed"]);
  assert.deepEqual(installed.resumed.resumed,["busy"]);
  assert.equal(sends().length,2);
  assert.ok(!sends()[1].includes("--now"));
  assert.match(sends()[1][4],/설치가 끝났습니다/u);
  assert.ok(JSON.parse(readFileSync(join(folder.path,"private","update-drain.json"),"utf8")).settled);
  const upgrade=busy.calls.find(call=>call[0]==="node");
  assert.deepEqual(upgrade.slice(-4),[busy.settings.installRoot,busy.settings.config,busy.settings.launchers,"--upgrade"]);
  assert.deepEqual(JSON.parse(readFileSync(join(busy.state,"last-applied.json"),"utf8")),{tag:"agent-one-v1.2.0",commit:NEW});
  assert.ok(!existsSync(join(busy.state,"update.lock")));
});

test("a checksum signed by another key is refused and nothing is installed",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const forged=world(folder.path,{signWith:"other"});
  await assert.rejects(checkOnce(forged.base),/signature rejected/u);
  assert.ok(!forged.calls.some(call=>call[0]==="tar" || call[0]==="node"));
});

test("a failed upgrade is not retried for the same release, and a local rollback is held",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const w=world(folder.path);
  const failing={...w.base,run:(file,args,options)=>{ if (file==="node") throw new Error("prepare failed"); return w.run(file,args,options); }};
  await assert.rejects(checkOnce(failing),/prepare failed/u);
  assert.equal((await checkOnce(w.base)).status,"held_after_activation_attempt");
  writeFileSync(join(w.state,"last-applied.json"),JSON.stringify({tag:"agent-one-v1.2.0",commit:NEW}));
  assert.equal((await checkOnce(w.base)).status,"held_after_local_rollback");
  writeFileSync(join(w.state,"last-applied.json"),JSON.stringify({tag:"agent-one-v1.3.0",commit:NEW}));
  await assert.rejects(checkOnce(w.base),/regressed/u);
});

test("an install already on the newest release only retries a missing briefing",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const w=world(folder.path), digest="1".repeat(64), release=join(w.settings.installRoot,"releases",digest);
  writeFileSync(join(release,"manifest.json"),JSON.stringify({commit:NEW}));
  writeFileSync(join(w.state,"last-applied.json"),JSON.stringify({tag:"agent-one-v1.2.0",commit:NEW}));
  mkdirSync(join(release,"packages","runtime"),{recursive:true});
  writeFileSync(join(release,"packages","runtime","update-briefing.mjs"),"export const deliverBriefing=options=>({state:'briefed',tag:options.toTag,bot:options.botId,platform:options.platform});\n");
  writeFileSync(join(release,"packages","runtime","item-health.mjs"),"export const checkItems=options=>({state:'checked',tag:options.tag,bot:options.botId,state_file:options.statePath.endsWith('item-health.json')});\n");
  mkdirSync(join(folder.path,"bots","s"),{recursive:true});
  writeFileSync(join(folder.path,"bots","s","SOUL.md"),"Agent-One 역할 ID: secretary\n");
  writeFileSync(join(folder.path,"bots","s","bot.json"),JSON.stringify({id:"sec"}));
  const result=await checkOnce(w.base);
  assert.deepEqual([result.status,result.briefing],["current",{state:"briefed",tag:"agent-one-v1.2.0",bot:"sec",platform:"mac"}]);
  assert.deepEqual(result.items,{state:"checked",tag:"agent-one-v1.2.0",bot:"sec",state_file:true});
  assert.ok(!w.calls.some(call=>call[1]==="download"));
});

test("another project on the same install moved it already, so this project still runs its own upgrade",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const w=world(folder.path);
  writeFileSync(join(w.settings.installRoot,"releases","1".repeat(64),"manifest.json"),JSON.stringify({commit:NEW}));
  assert.equal((await checkOnce(w.base)).status,"installed");
  assert.ok(w.calls.some(call=>call[0]==="node" && call.includes(w.settings.config)));
});

test("without a starting point, or from an untagged build, nothing is installed",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const w=world(folder.path);
  rmSync(join(w.state,"last-applied.json"));
  assert.equal((await checkOnce(w.base)).status,"held_without_baseline");
  writeFileSync(join(w.state,"last-applied.json"),JSON.stringify({tag:null,commit:OLD}));
  assert.equal((await checkOnce(w.base)).status,"held_untagged_install");
  assert.ok(!w.calls.some(call=>call[1]==="download"));
});

test("a wrong archive, a package bound to another commit, or a release without a Mac package is not installed",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  for (const [options,expected] of [[{archiveBytes:Buffer.from("swapped")},/checksum rejected/u],[{manifestCommit:"c".repeat(40)},/not bound/u]]) {
    const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
    t.after(()=>folder.remove());
    const w=world(folder.path,options);
    await assert.rejects(checkOnce(w.base),expected);
    assert.ok(!w.calls.some(call=>call[0]==="node"));
    assert.ok(!readdirSync(join(w.state,"releases"),{recursive:true}).some(name=>String(name).includes(".install-")));
  }
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  assert.equal((await checkOnce(world(folder.path,{assetsListed:false}).base)).status,"no_mac_package");
});

test("when Orca is closed only a running non-viewer Agent-One process blocks the upgrade, and a stale lock is cleared",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const busy=world(folder.path,{orcaDown:true,working:true});
  mkdirSync(join(busy.state,"update.lock"));
  assert.equal((await checkOnce(busy.base)).status,"busy");
  assert.equal((await checkOnce({...busy.base,now:Date.now()+4*3600_000})).status,"verified_waiting_for_quiet_window");
  const other=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>other.remove());
  assert.equal((await checkOnce(world(other.path,{orcaDown:true}).base)).status,"installed");
});

test("the GitHub autopilot LaunchAgent is written once and runs the selected release as mac",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"pilot-"));
  t.after(()=>folder.remove());
  const digest="2".repeat(64), install=join(folder.path,"install"), updater=join(folder.path,"updater"), calls=[];
  mkdirSync(join(install,"releases",digest),{recursive:true});
  mkdirSync(updater);
  writeFileSync(join(install,"selected"),digest+"\n");
  const settings={installRoot:install,config:join(folder.path,"config.json"),gh:"/opt/bin/gh",orca:"/opt/bin/orca",node:"/opt/bin/node",agentOneRepo:"/src/Agent-One"};
  const settingsPath=join(updater,"settings.json");
  const run=(file,args)=>{ calls.push([file,...args]); return ""; };
  const first=ensureAutopilot({settingsPath,settings,home:folder.path,uid:501,run});
  assert.equal(first.state,"enabled");
  assert.match(readFileSync(first.plist,"utf8"),/<key>StartInterval<\/key><integer>300<\/integer>/u);
  assert.match(readFileSync(join(updater,"autopilot"),"utf8"),/auto-update\.mjs" autopilot /u);
  assert.equal(ensureAutopilot({settingsPath,settings,home:folder.path,uid:501,run}).state,"present");
  assert.equal(calls.filter(call=>call[1]==="bootstrap").length,1);
  // 예전 1분 주기 항목은 감시기가 쉬고 있을 때만 5분으로 바꿔 다시 올린다.
  const plistText=readFileSync(first.plist,"utf8");
  writeFileSync(first.plist,plistText.replace("<integer>300</integer>","<integer>60</integer>"));
  const busy=(file,args)=>{ calls.push([file,...args]); return args[0]==="print" ? "\tstate = running\n" : ""; };
  assert.equal(ensureAutopilot({settingsPath,settings,home:folder.path,uid:501,run:busy}).state,"interval_pending");
  assert.match(readFileSync(first.plist,"utf8"),/<integer>60<\/integer>/u);
  assert.equal(ensureAutopilot({settingsPath,settings,home:folder.path,uid:501,run}).state,"interval_updated");
  assert.equal(readFileSync(first.plist,"utf8"),plistText);
  assert.deepEqual(calls.slice(-2).map(call=>call[1]),["bootout","bootstrap"]);
  assert.equal(ensureAutopilot({settingsPath,settings,home:folder.path,uid:501,run}).state,"present");
  assert.equal(ensureAutopilot({settingsPath,settings:{...settings,autopilot:"off"},home:folder.path,uid:501,run}).state,"off");
  const args=autopilotArgs({settingsPath,settings,botsRoot:join(folder.path,"no-bots")});
  assert.equal(args[0],join(install,"releases",digest,"packages/runtime/github-autopilot.mjs"));
  assert.deepEqual(args.slice(1),[join(updater,"autopilot.json"),"mac","/opt/bin/gh","/opt/bin/orca","-","/usr/bin/git","/src/Agent-One"]);
});

test("after the grace period a bot that is still working no longer holds the upgrade back",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const busy=world(folder.path,{working:true});
  assert.equal((await checkOnce(busy.base)).status,"verified_draining_running_work");
  const later=Date.now()+16*60_000;
  const installed=await checkOnce({...busy.base,drainOptions:{settle:0,clock:()=>later}});
  assert.equal(installed.status,"installed");
  assert.deepEqual(installed.resumed.resumed,["busy"]);
});

// 설치해도 되는 때(비우기 완료 또는 조용함)가 된 뒤 설치를 시도하기 전에 실패해도 멈춘 대화가 바로 풀려야 한다(새 배정이 90분 묶이지 않게).
for (const [mode,stillWorking] of [["the bots went quiet",false],["the grace period ended with a bot still working",true]])
for (const [name,options,tweak,expected] of [
  ["the package manifest is bound to another commit",{manifestCommit:"c".repeat(40)},run=>run,/not bound/u],
  ["the installed release pointer moved meanwhile",{},(run,root)=>(file,args,opts)=>{
    const out=run(file,args,opts);
    if (file==="tar") writeFileSync(join(root,"selected"),"2".repeat(64)+"\n");
    return out;
  },undefined]
]) test(`an upgrade that fails before the install attempt still resumes the stopped bot (${mode}): ${name}`,{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const busy=world(folder.path,{working:true,...options});
  assert.equal((await checkOnce(busy.base)).status,"verified_draining_running_work");
  const failing=tweak((file,args,opts)=>busy.run(file,args,opts),busy.settings.installRoot);
  const next=stillWorking
    ? {...busy.base,run:failing,drainOptions:{settle:0,clock:()=>Date.now()+16*60_000}}
    : {...busy.base,run:(file,args,opts)=>file==="orca" && args[1]==="list" ? JSON.stringify({ok:true,result:{agents:[]}}) : failing(file,args,opts)};
  if (expected) await assert.rejects(checkOnce(next),expected);
  else assert.equal((await checkOnce(next)).status,"verified_waiting_for_quiet_window");
  assert.ok(!busy.calls.some(call=>call[0]==="node"),"the upgrade must not have started");
  const drain=JSON.parse(readFileSync(join(folder.path,"private","update-drain.json"),"utf8"));
  assert.deepEqual([drain.settled?.outcome,drain.settled?.resumed],["failed",["busy"]]);
  const sends=busy.calls.filter(call=>call[0]==="orca" && call[1]==="agent" && call[2]==="send");
  assert.equal(sends.length,2);
  assert.match(sends[1][4],/설치가 되지 않아/u);
  assert.ok(!existsSync(join(busy.state,"update.lock")));
});

// dev 채널: Mac 빌드가 통과한 가장 최근 dev 푸시의 CI 산출물을 서명 없이, 빌드 기록과 대조해 설치한다.
function devWorld(root,{working=false,record,placement="ahead"}={}) {
  const w=world(root,{working});
  const archive=Buffer.from("dev mac package"), short=NEW.slice(0,7);
  const artifact=join(root,"artifact");
  mkdirSync(artifact);
  writeFileSync(join(artifact,`Agent-One-macos-arm64-${short}.tar.gz`),archive);
  writeFileSync(join(artifact,"macos-core.json"),JSON.stringify(record ?? {commit:NEW,sha256:sha(archive)}));
  const run=(file,args,options)=>{
    if (file==="gh" && args[0]==="run" && args[1]==="list")
      return JSON.stringify([{databaseId:9,headSha:"c".repeat(40),status:"completed"},{databaseId:8,headSha:NEW,status:"completed"}]);
    if (file==="gh" && args[0]==="api" && /\/runs\/9\/jobs/u.test(args[1])) return "failure\n";
    if (file==="gh" && args[0]==="api" && /\/runs\/8\/jobs/u.test(args[1])) return "success\n";
    if (file==="gh" && args[0]==="api" && /\/compare\//u.test(args[1])) return placement+"\n";
    if (file==="gh" && args[0]==="run" && args[1]==="download") { const dir=args[args.indexOf("--dir")+1]; for (const name of readdirSync(artifact)) copyFileSync(join(artifact,name),join(dir,name)); return ""; }
    if (file==="gh") throw new Error("the dev channel must not read releases");
    return w.run(file,args,options);
  };
  w.calls.length=0;
  const calls=w.calls;
  return {...w,base:{...w.base,settings:{...w.settings,channel:"dev"},run:(f,a,o)=>{ calls.push([f,...a]); return run(f,a,o); }}};
}

test("the dev channel installs the newest dev build whose Mac build passed, without a signature, once it is quiet",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const dev=devWorld(folder.path);
  const installed=await checkOnce(dev.base);
  assert.deepEqual([installed.status,installed.tag,installed.commit],["installed",`dev-${NEW.slice(0,7)}`,NEW]);
  assert.ok(dev.calls.some(call=>call[0]==="gh" && call[1]==="run" && call[2]==="download" && call[3]==="8"));
  assert.ok(!dev.calls.some(call=>call[0]==="ssh"));
  // 정식판 기록은 그대로 두고 dev 기록만 남긴다.
  assert.deepEqual(JSON.parse(readFileSync(join(dev.state,"last-applied.json"),"utf8")),{tag:"agent-one-v1.1.16",commit:OLD});
  assert.deepEqual(JSON.parse(readFileSync(join(dev.state,"dev-applied.json"),"utf8")),{tag:`dev-${NEW.slice(0,7)}`,commit:NEW});
});

test("a dev build installs while bots work without stopping them and waits only for a NAS deployment, and a build off dev or unlike its record is refused",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const busy=devWorld(join(folder.path,"busy"),{working:true});
  const now=Date.parse("2026-12-19T00:00:00Z");
  const db=new DatabaseSync(join(dirname(busy.base.settings.config),"runtime.sqlite"));
  db.exec("CREATE TABLE runtime_nas_request(last_state TEXT, updated_at INTEGER)");
  db.prepare("INSERT INTO runtime_nas_request VALUES('deploying',?)").run(now);
  assert.equal((await checkOnce({...busy.base,now})).status,"dev_held_for_nas");
  db.exec("DELETE FROM runtime_nas_request");
  db.close();
  assert.equal((await checkOnce({...busy.base,now})).status,"installed");
  assert.ok(!busy.calls.some(call=>call[0]==="orca" && call[2]==="send"));
  const outside=devWorld(join(folder.path,"outside"),{placement:"diverged"});
  await assert.rejects(checkOnce(outside.base),/not on the dev branch/u);
  const altered=devWorld(join(folder.path,"altered"),{record:{commit:NEW,sha256:"0".repeat(64)}});
  await assert.rejects(checkOnce(altered.base),/differs from its build record/u);
});
