// Windows 대시보드의 정식판 선택과 실패 복귀를 검증한다.
import test from "node:test";
import assert from "node:assert/strict";
import { selectUpdate, switchVersion } from "../../../platform/windows/dashboard-supervisor.mjs";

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
