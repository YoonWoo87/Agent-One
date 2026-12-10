import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { macCoreBuilds, observeCoreBuilds, workVersions } from "../../../platform/macos/work-versions.mjs";
import { windowsDashboardSelection } from "../../../platform/windows/dashboard-context.mjs";
import { switchVersion } from "../../../platform/windows/dashboard-supervisor.mjs";

const oldCore="6f36d2f6550f94810078b5788635ff15faa5da51";
const newCore="ec151c9eeae101b83d32d257ac378e98ab16bf46";
const publishedCore="147de964bece1ee5159640eede045835dfcae79f";
const latestCore="1f1cf0c15fa989d171108b9373d2b38821d927d6";
const oldIdentity={commit:oldCore,version:"1.1.5"};
const newIdentity={commit:newCore,version:"1.1.7"};

test("versions prefer observed runtimes and identify an unknown core version by verified build only",async()=>{
  const orca = async args => {
    assert.deepEqual(args,["status","--environment","local","--json"]);
    return {ok:true,result:{app:{version:"8.9.0"},runtime:{reachable:true,appVersion:"1.4.291"}}};
  };
  const dashboard={version:"0.1.6",build:"a".repeat(40)};
  const status = await workVersions(orca,()=>({running:oldIdentity,installed:newIdentity}),dashboard);
  assert.deepEqual(status.core,{
    running:{version:"1.1.5",build:"6f36d2f"},installed:{version:"1.1.7",build:"ec151c9"},
    buildsDiffer:true,
  });
  assert.equal(status.orca,"1.4.291");
  assert.deepEqual(status.dashboard,{version:"0.1.6",build:"aaaaaaa",installed:null,buildsDiffer:null});
  assert.deepEqual((await workVersions(orca,()=>({installed:newIdentity}),dashboard)).core,
    {running:null,installed:{version:"1.1.7",build:"ec151c9"},buildsDiffer:null});
  assert.equal((await workVersions(orca,()=>({running:newIdentity,installed:newIdentity}),dashboard)).core.buildsDiffer,false);
  const unknown = await workVersions(
    async () => ({ok:true,result:{runtime:{reachable:true,appVersion:"1.2.3 /private/file"}}}),
    () => ({running:{commit:"b".repeat(40)},installed:newIdentity}),{version:"/private/file",build:"$Format:%H$"});
  assert.deepEqual(unknown,{
    orca:null,
    core:{running:{version:null,build:"bbbbbbb"},installed:{version:"1.1.7",build:"ec151c9"},buildsDiffer:true},
    dashboard:{version:null,build:null,installed:null,buildsDiffer:null},
  });
  const unavailable = await workVersions(async () => { throw Error("offline"); },()=>({}),dashboard);
  assert.deepEqual(unavailable.core,{running:null,installed:null,buildsDiffer:null});
  assert.equal(unavailable.orca,null);
});

function manifest(root, name, body) {
  const bytes=JSON.stringify(body);
  const hash=createHash("sha256").update(bytes).digest("hex");
  const target=join(root,"releases",hash,name);
  mkdirSync(dirname(target),{recursive:true});
  writeFileSync(target,bytes);
  return { hash,target };
}

test("selected Mac and Windows manifests distinguish Core 1.1.10, its predecessor and unknown builds",async t=>{
  const current="b319d8d785e9547b3f7e1825558e75b710a71f26";
  const unlisted="b319d8d"+"0".repeat(33);
  for(const platform of ["darwin","win32"]){
    const install=mkdtempSync(join(tmpdir(),"agent-one-published-core-"));
    t.after(()=>rmSync(install,{force:true,recursive:true}));
    for(const [commit,version] of [[current,"1.1.10"],[latestCore,"1.1.9"],[unlisted,null]]){
      if(platform==="darwin"){
        const {hash}=manifest(install,"manifest.json",{schema:1,platform,arch:"arm64",commit,sharedCommit:commit});
        writeFileSync(join(install,"selected"),hash);
      }else{
        const {hash}=manifest(install,"windows-release.json",{version:1,handoff:{coreCommit:commit,os:"windows",architecture:"x64"}});
        writeFileSync(join(install,"installation.json"),JSON.stringify({active:hash}));
      }
      assert.deepEqual((await observeCoreBuilds(install,install,platform)).installed,{commit,version});
    }
  }
});

test("a changed Mac selection is reported as installed until a service supplies its loaded build",async()=>{
  const base=mkdtempSync(join(tmpdir(),"agent-one-version-"));
  const install=join(base,"install");
  const old=manifest(install,"manifest.json",{schema:1,platform:"darwin",arch:"arm64",commit:oldCore,sharedCommit:oldCore});
  const updated=manifest(install,"manifest.json",{schema:1,platform:"darwin",arch:"arm64",commit:newCore,sharedCommit:newCore});
  const selected=join(install,"selected");
  writeFileSync(selected,old.hash);
  const db=join(base,"private","runtime.sqlite");
  const read=macCoreBuilds(db,{});
  assert.deepEqual(await read(),{running:undefined,installed:oldIdentity});
  writeFileSync(selected+".new",updated.hash);
  renameSync(selected+".new",selected);
  assert.deepEqual(await read(),{running:undefined,installed:newIdentity});
  assert.deepEqual(await macCoreBuilds(db,{})(),{running:undefined,installed:newIdentity});
});

test("Mac default Core lookup hides a foreign project and preserves the legacy installation fallback", {skip:process.platform!=="darwin"}, async t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),"agent-one-default-version-")));
  t.after(()=>rmSync(base,{force:true,recursive:true}));
  const install=join(base,"install");
  const {hash}=manifest(install,"manifest.json",{schema:1,platform:"darwin",arch:"arm64",commit:latestCore,sharedCommit:latestCore});
  writeFileSync(join(install,"selected"),hash,{mode:0o600});
  const directory=join(base,"private");
  mkdirSync(directory,{mode:0o700});
  const config=join(directory,"config.json");
  const identity={ownerId:"owner",projectId:"project",libraryId:"library",producerId:"producer"};
  const read=macCoreBuilds(join(directory,"runtime.sqlite"),identity);
  const selected={running:undefined,installed:{commit:latestCore,version:"1.1.9"}};
  assert.deepEqual(await read(),selected);
  writeFileSync(config,JSON.stringify({viewer:{port:12345}}),{mode:0o600});
  assert.deepEqual(await read(),selected);
  writeFileSync(config,JSON.stringify(identity));
  assert.deepEqual(await read(),selected);
  writeFileSync(config,JSON.stringify({...identity,projectId:"foreign"}));
  assert.deepEqual(await read(),{});
  writeFileSync(config,JSON.stringify({ownerId:"foreign"}));
  assert.deepEqual(await read(),{});
});

test("Windows selected core is distinguished from the unverified running core and checks manifest bytes",async()=>{
  const install=mkdtempSync(join(tmpdir(),"agent-one-win-version-"));
  const {hash}=manifest(install,"windows-release.json",{version:1,handoff:{coreCommit:publishedCore,os:"windows",architecture:"x64"}});
  writeFileSync(join(install,"installation.json"),JSON.stringify({active:hash}));
  const read=()=>observeCoreBuilds(install,install,"win32");
  assert.deepEqual(await read(),{running:undefined,installed:{commit:publishedCore,version:"1.1.8"}});
  const latest=manifest(install,"windows-release.json",{version:1,handoff:{coreCommit:latestCore,os:"windows",architecture:"x64"}});
  writeFileSync(join(install,"installation.json"),JSON.stringify({active:latest.hash}));
  assert.deepEqual(await read(),{running:undefined,installed:{commit:latestCore,version:"1.1.9"}});
  writeFileSync(latest.target,"modified");
  assert.deepEqual(await read(),{running:undefined,installed:undefined});
});

test("Mac Core paths accept a private matching installation with a custom settings name", {skip:process.platform!=="darwin"}, async t=>{
  const base=realpathSync(mkdtempSync(join(tmpdir(),"agent-one-version-")));
  t.after(()=>rmSync(base,{force:true,recursive:true}));
  const coreInstall=join(base,"custom-install");
  mkdirSync(coreInstall,{mode:0o700});
  const {hash}=manifest(coreInstall,"manifest.json",{schema:1,platform:"darwin",arch:"arm64",commit:latestCore,sharedCommit:latestCore});
  writeFileSync(join(coreInstall,"selected"),hash,{mode:0o600});
  const coreConfig=join(base,"custom-runtime.json");
  const identity={ownerId:"owner",projectId:"project",libraryId:"library",producerId:"producer"};
  writeFileSync(coreConfig,JSON.stringify(identity),{mode:0o600});
  const database=join(base,"runtime.sqlite");
  assert.deepEqual(await macCoreBuilds(database,{...identity,coreInstall,coreConfig})(),
    {running:undefined,installed:{commit:latestCore,version:"1.1.9"}});
  assert.deepEqual(await macCoreBuilds(database,{...identity,projectId:"different",coreInstall,coreConfig})(),{});
  assert.deepEqual(await macCoreBuilds(database,{...identity,coreInstall,coreConfig:join(coreInstall,"custom-runtime.json")})(),{});
});

test("Windows Dashboard reports only the observed builds throughout a supervisor switch or rollback",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"agent-one-dashboard-selection-"));
  const previous={version:"0.1.6",build:"a".repeat(40),directory:"dashboard-v0.1.6-fixture"};
  const next={version:"0.1.7",build:"b".repeat(40),directory:"dashboard-v0.1.7-fixture",tag:"dashboard-v0.1.7"};
  for (const {version,build,directory:releaseDirectory} of [previous,next]) {
    const manifestDir=join(directory,"releases",releaseDirectory,"packages/viewer/workspace");
    mkdirSync(manifestDir,{recursive:true});
    writeFileSync(join(manifestDir,"version.json"),JSON.stringify({version,build}));
  }
  const selectionPath=join(directory,"active.json");
  const store=state=>writeFileSync(selectionPath,JSON.stringify(state));
  store({active:previous});
  let serving=previous;
  const read=async()=>(await workVersions(async()=>null,()=>({}),serving,()=>windowsDashboardSelection(directory))).dashboard;
  const observed=({version,build})=>({version,build:build.slice(0,7)});
  const before=await read();

  const whileStarting=[];
  const stop=async()=>{serving=null;};
  const start=async release=>{
    serving=release;
    whileStarting.push(await read());
  };
  await switchVersion(previous,next,start,stop,store);
  assert.deepEqual(whileStarting,[{...observed(next),installed:observed(previous),buildsDiffer:true}]);
  assert.deepEqual(before,{...observed(previous),installed:observed(previous),buildsDiffer:false});
  assert.deepEqual(await read(),{...observed(next),installed:observed(next),buildsDiffer:false});

  store({active:previous});
  serving=previous;
  const rolledBack=await switchVersion(previous,next,async release=>{
    if(release===next)throw Error("Viewer did not load");
    await start(release);
  },stop,store);
  assert.equal(rolledBack.failed,next.tag);
  assert.deepEqual(await read(),{...observed(previous),installed:observed(previous),buildsDiffer:false});
  store({active:{...previous,build:"c".repeat(40)}});
  assert.deepEqual(await read(),{...observed(previous),installed:null,buildsDiffer:null});
});
