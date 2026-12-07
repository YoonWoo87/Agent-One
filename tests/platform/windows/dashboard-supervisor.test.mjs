// Windows 대시보드의 정식판 선택과 실패 복귀를 검증한다.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectUpdate, switchVersion, verifyPackage } from "../../../platform/windows/dashboard-supervisor.mjs";

const release=(version,overrides={})=>{
  const tag=`dashboard-v${version}`;
  return {tag_name:tag,draft:false,prerelease:false,
    assets:[`agent-one-${tag}-windows-x64.zip`,"SHA256SUMS","SHA256SUMS.sig"]
      .map(name=>({name,state:"uploaded"})),...overrides};
};

test("selects only newer signed Windows stable releases",()=>{
  const macOnly=release("1.6.0");
  macOnly.assets=macOnly.assets.filter(asset=>!asset.name.endsWith(".zip"));
  const unsigned=release("1.7.0");
  unsigned.assets=unsigned.assets.filter(asset=>!asset.name.endsWith(".sig"));
  const releases=[release("1.5.0",{draft:true}),release("1.4.0",{prerelease:true}),macOnly,unsigned,
    release("1.10.0",{tag_name:"agent-one-v1.10.0"}),release("1.3.10"),release("1.3.9")];
  assert.equal(selectUpdate(releases,"1.3.8")?.tag_name,"dashboard-v1.3.10");
  assert.equal(selectUpdate(releases,"1.3.9","dashboard-v1.3.10"),undefined);
});

test("retains the last healthy version if the next one fails to start",async()=>{
  const calls=[], current={directory:"dashboard-v1.3.9"}, next={directory:"candidate",tag:"dashboard-v1.3.10"};
  const result=await switchVersion(current,next,async version=>{
    calls.push(version.directory);
    if (version===next) throw Error("synthetic health failure");
  },async()=>{calls.push("stop");},state=>calls.push(state.active.directory));
  assert.deepEqual(calls,["stop","candidate","stop","dashboard-v1.3.9","dashboard-v1.3.9"]);
  assert.deepEqual(result,{active:current,failed:next.tag});
});

test("persists a healthy candidate only after it starts",async()=>{
  const calls=[], current={directory:"current"}, next={directory:"next",tag:"dashboard-v1.3.10"};
  const result=await switchVersion(current,next,async()=>{calls.push("healthy");},
    async()=>{calls.push("stop");},()=>calls.push("persist"));
  assert.deepEqual(calls,["stop","healthy","persist"]);
  assert.deepEqual(result,{active:next});
});

test("verifies a dashboard signature using only the pinned Ed25519 public key",()=>{
  using scratch=mkdtempDisposableSync(join(tmpdir(),"agent-one-signature-"));
  const ssh="ssh-keygen";
  const invoke=(...args)=>execFileSync(ssh,args,{stdio:["ignore","pipe","pipe"],encoding:"utf8"});
  const key=join(scratch.path,"release");
  const other=join(scratch.path,"other");
  for(const path of [key,other])invoke("-q","-t","ed25519","-N","","-f",path);
  const expected=invoke("-lf",key+".pub").trim().split(/\s+/u)[1];
  const publicKey=readFileSync(key+".pub","utf8");
  const otherKey=readFileSync(other+".pub","utf8");
  function check(name,keys,tamper=false){
    const directory=join(scratch.path,name);
    mkdirSync(directory);
    const filename="agent-one-dashboard-v1.0.0-windows-x64.zip";
    const archive=join(directory,filename);
    const sums=join(directory,"SHA256SUMS");
    const supplied=join(directory,"release.pub");
    const content=Buffer.from("synthetic dashboard package");
    writeFileSync(archive,content);
    writeFileSync(supplied,keys);
    writeFileSync(sums,createHash("sha256").update(content).digest("hex")+"  "+filename+"\n");
    invoke("-Y","sign","-f",key,"-n","agent-one-release",sums);
    if(tamper)writeFileSync(sums+".sig","invalid signature\n");
    verifyPackage(archive,sums,sums+".sig",supplied,ssh,expected);
    const record=publicKey.trim().split(/\s+/u).slice(0,2).join(" ");
    assert.equal(readFileSync(join(directory,"allowed-signers"),"utf8"),"agent-one-release "+record+"\n");
  }
  check("signed",publicKey);
  assert.throws(()=>check("wrong-key",otherKey),/Dashboard release key differs/);
  assert.throws(()=>check("multiple-keys",publicKey+otherKey),/single Ed25519 public key/);
  assert.throws(()=>check("invalid-signature",publicKey,true),/ssh-keygen.*failed/);
});
