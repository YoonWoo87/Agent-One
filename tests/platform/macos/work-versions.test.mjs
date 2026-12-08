import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { macCoreBuilds, observedCoreBuild, workVersions } from "../../../platform/macos/work-versions.mjs";
import { windowsViewerRelease } from "../../../platform/windows/dashboard-context.mjs";

const oldCore="6f36d2f6550f94810078b5788635ff15faa5da51";
const newCore="ec151c9eeae101b83d32d257ac378e98ab16bf46";

test("versions prefer observed runtimes and identify an unknown core version by verified build only",async()=>{
  const orca = async args => {
    assert.deepEqual(args,["status","--environment","local","--json"]);
    return {ok:true,result:{app:{version:"8.9.0"},runtime:{reachable:true,appVersion:"1.4.291"}}};
  };
  const dashboard={version:"0.1.6",build:"a".repeat(40)};
  assert.deepEqual(await workVersions(orca,()=>({running:oldCore,installed:newCore}),dashboard),{
    orca:"1.4.291",core:{version:"1.1.5",build:"6f36d2f",source:"running"},
    dashboard:{version:"0.1.6",build:"aaaaaaa"},
  });
  assert.deepEqual(await workVersions(orca,()=>({installed:newCore}),dashboard).then(result=>result.core),
    {version:"1.1.7",build:"ec151c9",source:"installed"});
  const unknown = await workVersions(
    async () => ({ok:true,result:{runtime:{reachable:true,appVersion:"1.2.3 /private/file"}}}),
    () => ({running:"b".repeat(40),installed:newCore}),{version:"/private/file",build:"$Format:%H$"});
  assert.deepEqual(unknown,{
    orca:null,core:{version:null,build:"bbbbbbb",source:"running"},dashboard:{version:null,build:null},
  });
  const unavailable = await workVersions(async () => { throw Error("offline"); },()=>({}),dashboard);
  assert.deepEqual(unavailable.core,{version:null,build:null,source:null});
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

test("an observed Mac viewer retains its build until restart, across an install selection change",async()=>{
  const base=mkdtempSync(join(tmpdir(),"agent-one-version-"));
  const install=join(base,"install"), config=join(base,"private","config.json");
  const old=manifest(install,"manifest.json",{commit:oldCore});
  const updated=manifest(install,"manifest.json",{commit:newCore,sharedCommit:newCore});
  const selected=join(install,"selected");
  writeFileSync(selected,old.hash);
  let processLine="";
  function viewer(pid, offset) {
    const date=new Date(Date.now()+offset).toString().split(" ");
    const [,month,day,year,time]=date;
    processLine=`  ${pid} ${date[0]} ${month} ${day.padStart(2," ")} ${time} ${year} node ${install}/releases/${old.hash}/platform/macos/manage.mjs run ${install} ${config} viewer`;
  }
  const db=join(base,"private","runtime.sqlite");
  const read=macCoreBuilds(db,async()=>processLine,async()=>true);
  assert.deepEqual(await read(),{running:undefined,installed:oldCore});
  viewer(100,5000);
  assert.deepEqual(await read(),{running:oldCore,installed:oldCore});
  writeFileSync(selected+".new",updated.hash);
  renameSync(selected+".new",selected);
  assert.deepEqual(await read(),{running:oldCore,installed:newCore});
  viewer(101,-5000);
  assert.deepEqual(await read(),{running:undefined,installed:newCore});
  viewer(102,5000);
  assert.deepEqual(await read(),{running:newCore,installed:newCore});
});

test("Windows running evidence matches the configured installation and viewer, and checks manifest bytes",()=>{
  const root=String.raw`C:\Agent One\Runtime`;
  const config=String.raw`C:\Agent One\Production\config.json`;
  const release="c".repeat(64);
  const command=`"C:\\Program Files\\nodejs\\node.exe" "${root}\\releases\\${release}\\platform\\windows\\operate.mjs" "${config}" viewer "C:\\Orca\\orca.exe" 1234`;
  assert.equal(windowsViewerRelease(command,root,config),release);
  assert.equal(windowsViewerRelease(command.replace(" viewer "," producer "),root,config),null);
  assert.equal(windowsViewerRelease(command+"\r\n"+command,root,config),null);
  assert.equal(windowsViewerRelease(command,root,config+"-other"),null);
  const install=mkdtempSync(join(tmpdir(),"agent-one-win-version-"));
  const {hash,target}=manifest(install,"windows-release.json",{version:1,handoff:{coreCommit:newCore}});
  assert.equal(observedCoreBuild(install,hash,"win32"),newCore);
  writeFileSync(target,"modified");
  assert.equal(observedCoreBuild(install,hash,"win32"),null);
});
