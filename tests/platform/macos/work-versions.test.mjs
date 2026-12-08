import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { macCoreBuilds, observedCoreBuild, workVersions } from "../../../platform/macos/work-versions.mjs";
import { windowsCoreBuilds, windowsDashboardSelection } from "../../../platform/windows/dashboard-context.mjs";

const oldCore="6f36d2f6550f94810078b5788635ff15faa5da51";
const newCore="ec151c9eeae101b83d32d257ac378e98ab16bf46";

test("versions prefer observed runtimes and identify an unknown core version by verified build only",async()=>{
  const orca = async args => {
    assert.deepEqual(args,["status","--environment","local","--json"]);
    return {ok:true,result:{app:{version:"8.9.0"},runtime:{reachable:true,appVersion:"1.4.291"}}};
  };
  const dashboard={version:"0.1.6",build:"a".repeat(40)};
  const status = await workVersions(orca,()=>({running:oldCore,installed:newCore}),dashboard);
  assert.deepEqual(status.core,{
    running:{version:"1.1.5",build:"6f36d2f"},installed:{version:"1.1.7",build:"ec151c9"},
    restartRequired:true,
  });
  assert.equal(status.orca,"1.4.291");
  assert.deepEqual(status.dashboard,{version:"0.1.6",build:"aaaaaaa",installed:null,restartRequired:null});
  assert.deepEqual((await workVersions(orca,()=>({installed:newCore}),dashboard)).core,
    {running:null,installed:{version:"1.1.7",build:"ec151c9"},restartRequired:null});
  assert.equal((await workVersions(orca,()=>({running:newCore,installed:newCore}),dashboard)).core.restartRequired,false);
  const unknown = await workVersions(
    async () => ({ok:true,result:{runtime:{reachable:true,appVersion:"1.2.3 /private/file"}}}),
    () => ({running:"b".repeat(40),installed:newCore}),{version:"/private/file",build:"$Format:%H$"});
  assert.deepEqual(unknown,{
    orca:null,
    core:{running:{version:null,build:"bbbbbbb"},installed:{version:"1.1.7",build:"ec151c9"},restartRequired:true},
    dashboard:{version:null,build:null,installed:null,restartRequired:null},
  });
  const unavailable = await workVersions(async () => { throw Error("offline"); },()=>({}),dashboard);
  assert.deepEqual(unavailable.core,{running:null,installed:null,restartRequired:null});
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

test("a changed Mac selection is reported as installed until a service supplies its loaded build",()=>{
  const base=mkdtempSync(join(tmpdir(),"agent-one-version-"));
  const install=join(base,"install");
  const old=manifest(install,"manifest.json",{commit:oldCore});
  const updated=manifest(install,"manifest.json",{commit:newCore,sharedCommit:newCore});
  const selected=join(install,"selected");
  writeFileSync(selected,old.hash);
  const db=join(base,"private","runtime.sqlite");
  const read=macCoreBuilds(db);
  assert.deepEqual(read(),{installed:oldCore});
  writeFileSync(selected+".new",updated.hash);
  renameSync(selected+".new",selected);
  assert.deepEqual(read(),{installed:newCore});
  assert.deepEqual(macCoreBuilds(db)(),{installed:newCore});
});

test("Windows selected core is distinguished from the unverified running core and checks manifest bytes",()=>{
  const install=mkdtempSync(join(tmpdir(),"agent-one-win-version-"));
  const {hash,target}=manifest(install,"windows-release.json",{version:1,handoff:{coreCommit:newCore}});
  writeFileSync(join(install,"installation.json"),JSON.stringify({active:hash}));
  assert.deepEqual(windowsCoreBuilds(install),{installed:newCore});
  writeFileSync(target,"modified");
  assert.equal(observedCoreBuild(install,hash,"win32"),null);
  assert.deepEqual(windowsCoreBuilds(install),{installed:null});
});

test("Windows Dashboard compares the serving manifest against its confirmed supervisor selection",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"agent-one-dashboard-selection-"));
  const selection={version:"0.1.7",build:"b".repeat(40),directory:"dashboard-v0.1.7-fixture"};
  const manifestDir=join(directory,"releases",selection.directory,"packages/viewer/workspace");
  mkdirSync(manifestDir,{recursive:true});
  writeFileSync(join(manifestDir,"version.json"),JSON.stringify({version:selection.version,build:selection.build}));
  const selectionPath=join(directory,"active.json");
  writeFileSync(selectionPath,JSON.stringify({active:selection}));
  const serving={version:"0.1.6",build:"a".repeat(40)};
  const read=()=>workVersions(async()=>null,()=>({}),serving,()=>windowsDashboardSelection(directory));
  assert.deepEqual((await read()).dashboard,{
    version:serving.version,build:"aaaaaaa",installed:{version:"0.1.7",build:"bbbbbbb"},restartRequired:true,
  });
  writeFileSync(selectionPath,JSON.stringify({active:{...selection,build:"c".repeat(40)}}));
  assert.deepEqual((await read()).dashboard,{version:serving.version,build:"aaaaaaa",installed:null,restartRequired:null});
});
