// Mac 자동 업데이트가 서명·해시를 확인하고 조용할 때만 업그레이드하는지 가짜 GitHub와 Orca로 시험한다.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync,mkdirSync,mkdtempDisposableSync,readFileSync,writeFileSync,copyFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {checkOnce,latestTag,secretaryBot,setup,TRUSTED_KEY} from "../../../platform/macos/auto-update.mjs";

const sshKeygen=[ "/usr/bin/ssh-keygen", "C:/Windows/System32/OpenSSH/ssh-keygen.exe" ].find(path=>existsSync(path));
const OLD="a".repeat(40), NEW="b".repeat(40);
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");

test("the newest joint release is picked and Windows-only or ambiguous tags are not trusted",()=>{
  assert.equal(latestTag(["agent-one-v1.1.16","agent-one-windows-x64-v1.1.20","agent-one-v1.2.0","agent-one-v1.1.9"]),"agent-one-v1.2.0");
  assert.throws(()=>latestTag(["agent-one-windows-x64-v1.1.20"]),/No stable joint release/u);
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
});

test("setup writes a private hourly LaunchAgent that runs the selected release's updater",t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"setup-"));
  t.after(()=>folder.remove());
  const calls=[], config=join(folder.path,"private","config.json");
  mkdirSync(join(folder.path,"private"));
  const result=setup({installRoot:"/Users/me/Agent-One",config,launchers:"/Users/me/launchers",gh:"/opt/homebrew/bin/gh",
    orca:"/Applications/Orca.app/orca",node:"/usr/local/bin/node",home:folder.path,uid:501,run:(file,args)=>{ calls.push([file,...args]); return ""; }});
  const plist=readFileSync(result.plist,"utf8");
  assert.match(plist,/<key>StartInterval<\/key><integer>3600<\/integer>/u);
  assert.match(readFileSync(join(folder.path,"private","updater","run"),"utf8"),/releases\/\$selected\/platform\/macos\/auto-update\.mjs" run '.+settings\.json'/u);
  assert.equal(JSON.parse(readFileSync(result.settings,"utf8")).sshKeygen,"/usr/bin/ssh-keygen");
  assert.deepEqual(calls.at(-1),["/bin/launchctl","bootstrap","gui/501",result.plist]);
  assert.throws(()=>setup({installRoot:"relative",config,launchers:"/x",gh:"/x",orca:"/x",run:()=>""}),/absolute/u);
});

// 서명된 가짜 정식판을 만든다. 실제 ssh-keygen으로 서명하고 확인한다.
function world(root,{working=false,signWith}={}) {
  const install=join(root,"install"), state=join(root,"state"), assets=join(root,"assets"), keys=join(root,"keys");
  for (const dir of [install,state,assets,keys]) mkdirSync(dir,{recursive:true});
  const oldDigest="1".repeat(64);
  mkdirSync(join(install,"releases",oldDigest),{recursive:true});
  writeFileSync(join(install,"releases",oldDigest,"manifest.json"),JSON.stringify({commit:OLD}));
  writeFileSync(join(install,"selected"),oldDigest+"\n");
  for (const name of ["release","other"]) execFileSync(sshKeygen,["-q","-t","ed25519","-N","","-C",name,"-f",join(keys,name)]);
  const key=readFileSync(join(keys,"release.pub"),"utf8").trim().split(" ").slice(0,2).join(" ");
  const manifest=Buffer.from(JSON.stringify({commit:NEW,files:[]})+"\n");
  const archive=Buffer.from("signed mac package");
  const short=NEW.slice(0,7), archiveName=`Agent-One-macos-arm64-${short}.tar.gz`, sums=`SHA256SUMS-${short}.txt`;
  writeFileSync(join(assets,archiveName),archive);
  writeFileSync(join(assets,sums),`${sha(archive)}  ${archiveName}\n`);
  execFileSync(sshKeygen,["-q","-Y","sign","-f",join(keys,signWith||"release"),"-n","agent-one-release",join(assets,sums)]);
  const calls=[];
  const run=(file,args,options)=>{
    calls.push([file,...args]);
    if (file==="gh" && args[0]==="api" && args[1]==="--paginate") return "agent-one-v1.1.16\nagent-one-windows-x64-v1.1.20\nagent-one-v1.2.0\n";
    if (file==="gh" && args[0]==="release" && args[1]==="view") return JSON.stringify({targetCommitish:NEW,isDraft:false,isPrerelease:false,
      assets:[archiveName,sums,sums+".sig"].map(name=>({name}))});
    if (file==="gh" && args[0]==="api") return NEW+"\n";
    if (file==="gh" && args[1]==="download") { const dir=args[args.indexOf("--dir")+1]; for (const name of [archiveName,sums,sums+".sig"]) copyFileSync(join(assets,name),join(dir,name)); return ""; }
    if (file==="ssh") return execFileSync(sshKeygen,args,{input:options.input,stdio:["pipe","pipe","pipe"]}).toString();
    if (file==="orca") return JSON.stringify({ok:true,result:{agents:working ? [{id:"busy"}] : []}});
    if (file==="tar") { const dir=args[3]; mkdirSync(join(dir,"Agent-One","package"),{recursive:true}); writeFileSync(join(dir,"Agent-One","package","manifest.json"),manifest);
      writeFileSync(join(dir,"Agent-One","manifest.sha256"),sha(manifest)+"\n"); return ""; }
    if (file==="node") { writeFileSync(join(install,"selected"),sha(manifest)); return "noise\n"+JSON.stringify({selected:sha(manifest),briefing:{state:"briefed"}})+"\n"; }
    throw new Error("unexpected "+file);
  };
  const settings={installRoot:install,config:join(root,"private","config.json"),launchers:join(root,"launchers"),gh:"gh",orca:"orca",node:"node",sshKeygen:"ssh",tar:"tar"};
  return {settings,state,run,calls,key,base:{settings,stateDir:state,run,trustedKey:key,arch:"arm64",botsRoot:join(root,"bots")}};
}

test("a signed newer release waits while a bot works, then upgrades once when quiet",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const busy=world(folder.path,{working:true});
  assert.equal((await checkOnce(busy.base)).status,"verified_waiting_for_quiet_window");
  assert.ok(!busy.calls.some(call=>call[0]==="node"));
  const calm={...busy.base,run:(file,args,options)=>file==="orca" ? JSON.stringify({ok:true,result:{agents:[]}}) : busy.run(file,args,options)};
  const installed=await checkOnce(calm);
  assert.deepEqual([installed.status,installed.tag,installed.previous,installed.briefing.state],["installed","agent-one-v1.2.0",OLD,"briefed"]);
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

test("an install already on the newest release records it and only retries the briefing",{skip:!sshKeygen && "ssh-keygen is unavailable"},async t=>{
  const folder=mkdtempDisposableSync(join(tmpdir(),"auto-update-"));
  t.after(()=>folder.remove());
  const w=world(folder.path);
  const digest="1".repeat(64);
  writeFileSync(join(w.settings.installRoot,"releases",digest,"manifest.json"),JSON.stringify({commit:NEW}));
  const result=await checkOnce(w.base);
  assert.deepEqual([result.status,result.briefing],["current",undefined]);
  assert.deepEqual(JSON.parse(readFileSync(join(w.state,"last-applied.json"),"utf8")),{tag:"agent-one-v1.2.0",commit:NEW});
  assert.ok(!w.calls.some(call=>call[1]==="download"));
});
