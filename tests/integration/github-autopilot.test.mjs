// GitHub 자동 처리가 검수와 양 OS 검사가 같은 커밋에서 통과할 때만 병합하고, 판단이 필요한 일은 비서를 한 번만 깨우는지 확인한다.
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {CHECK_EVERY,LABELS,MAC_CHECK_MARKER,OWNERS,RELEASERS,STALE_CLAIM,SUBJECT,TAKEOVER_AFTER,announceCategory,apply,checkState,claimMarker,decide,decideRelease,deliverWakes,handler,initialState,lastRelease,nextVersion,normalize,reviewMarker,tagFor,tick}
  from "../../packages/runtime/github-autopilot.mjs";

const NOW=Date.parse("2026-12-12T06:00:00Z");
const HEAD="a".repeat(40);
const passed=[{__typename:"CheckRun",name:"macos",status:"COMPLETED",conclusion:"SUCCESS"},{__typename:"CheckRun",name:"windows",status:"COMPLETED",conclusion:"SUCCESS"},
  {__typename:"CheckRun",name:"synthetic (windows-latest)",status:"COMPLETED",conclusion:"SUCCESS"}];
const pr=(extra={})=>({number:7,title:"t",url:"https://github.com/YoonWoo87/Agent-One/pull/7",draft:false,fork:false,base:"main",branch:"work/x",head:HEAD,
  mergeable:"MERGEABLE",createdAt:NOW-1000,author:"snetdori",labels:[],comments:[],checks:checkState(passed),...extra});
const approve={author:"snetdori",body:"검수 통과\n"+reviewMarker("APPROVE",HEAD),at:NOW};
const snap=(extra={})=>({main:"m".repeat(40),pulls:[],merged:[],issues:[],releases:[{tag:"agent-one-windows-x64-v1.1.21",draft:false,publishedAt:NOW-3600_000,commit:"c".repeat(40)}],...extra});
const state={...initialState(NOW-10_000),claims:{7:NOW}};
const types=plan=>plan.actions.map(action=>action.type);

test("check states need both OS checks and treat any failure as failed",()=>{
  assert.equal(checkState(passed).state,"passed");
  assert.equal(checkState(passed.slice(0,1)).state,"pending");
  assert.equal(checkState([...passed,{__typename:"CheckRun",name:"x",status:"IN_PROGRESS",conclusion:null}]).state,"pending");
  assert.deepEqual(checkState([...passed,{__typename:"StatusContext",context:"lint",state:"FAILURE"}]),{state:"failed",failed:["lint"]});
  assert.equal(checkState([]).state,"pending");
});

test("an approved PR with passing checks on the same head is merged with that head",()=>{
  const plan=decide(snap({pulls:[pr({comments:[approve]})]}),state,{side:"windows",now:NOW});
  assert.deepEqual(plan.actions,[{type:"merge",target:7,head:HEAD,release:false}]);
});

test("approval for an older head, pending checks or unknown mergeability never merges",()=>{
  const old={author:"snetdori",body:reviewMarker("APPROVE","b".repeat(40)),at:NOW};
  assert.deepEqual(types(decide(snap({pulls:[pr({comments:[old]})]}),state,{side:"windows",now:NOW})),["wake"]);
  assert.deepEqual(types(decide(snap({pulls:[pr({comments:[approve],checks:{state:"pending"}})]}),state,{side:"windows",now:NOW})),[]);
  assert.deepEqual(types(decide(snap({pulls:[pr({comments:[approve],mergeable:"UNKNOWN"})]}),state,{side:"windows",now:NOW})),[]);
});

test("approval from someone outside the two owners does not count",()=>{
  const outsider={author:"stranger",body:reviewMarker("APPROVE",HEAD),at:NOW};
  assert.equal(decide(snap({pulls:[pr({comments:[outsider]})]}),state,{side:"windows",now:NOW}).actions[0].kind,"review");
});

test("forks, drafts, other bases and other authors are left alone",()=>{
  for (const extra of [{fork:true},{draft:true},{base:"dev"},{author:"stranger"}])
    assert.deepEqual(decide(snap({pulls:[pr({comments:[approve],...extra})]}),state,{side:"windows",now:NOW}).actions,[]);
});

test("failures, conflicts and change requests wake the secretary once per head",()=>{
  const failed=pr({checks:{state:"failed",failed:["windows"]}});
  const plan=decide(snap({pulls:[failed]}),state,{side:"windows",now:NOW});
  assert.equal(plan.actions[0].kind,"ci_failed");
  assert.match(plan.actions[0].text,/work\/x/u);
  const after={...state,wakes:{[plan.actions[0].key]:NOW}};
  assert.deepEqual(decide(snap({pulls:[failed]}),after,{side:"windows",now:NOW}).actions,[]);
  assert.equal(decide(snap({pulls:[pr({mergeable:"CONFLICTING"})]}),state,{side:"windows",now:NOW}).actions[0].kind,"conflict");
  const changes={author:"YoonWoo87",body:reviewMarker("REQUEST_CHANGES",HEAD),at:NOW};
  assert.equal(decide(snap({pulls:[pr({comments:[approve,changes]})]}),state,{side:"windows",now:NOW}).actions[0].kind,"changes_requested");
  const review=decide(snap({pulls:[pr()]}),state,{side:"windows",now:NOW}).actions[0];
  assert.equal(review.kind,"review");
  assert.ok(review.text.includes(reviewMarker("APPROVE",HEAD)));
});

test("each PC handles its owner's work, and takes over the other's after an hour",()=>{
  const mine=pr({author:"snetdori"}), theirs=pr({author:"YoonWoo87",createdAt:NOW-10*60_000});
  assert.equal(handler(mine,"windows",NOW),"claim");
  assert.equal(handler(theirs,"windows",NOW),null);
  assert.equal(handler({...theirs,createdAt:NOW-2*3600_000},"windows",NOW),"claim");
  const claimed={...theirs,createdAt:NOW-2*3600_000,comments:[{author:"YoonWoo87",body:claimMarker("mac"),at:NOW}]};
  assert.equal(handler(claimed,"windows",NOW),null);
  assert.equal(handler(claimed,"mac",NOW),"claimed");
  const plan=decide(snap({pulls:[mine]}),initialState(NOW),{side:"windows",now:NOW});
  assert.deepEqual(types(plan),["comment","wake"]);
  assert.ok(plan.actions[0].body.includes(claimMarker("windows")));
});

test("a PR the claiming PC left untouched for hours is taken over by the other PC",()=>{
  const macClaim={author:"YoonWoo87",body:claimMarker("mac"),at:NOW-STALE_CLAIM-60_000};
  const stuck=pr({author:"rsk0305",createdAt:NOW-2*STALE_CLAIM,updatedAt:NOW-STALE_CLAIM,mergeable:"CONFLICTING",comments:[macClaim]});
  // 아직 시간이 남았으면 맡은 쪽을 그대로 둔다.
  const recent={...stuck,updatedAt:NOW-STALE_CLAIM+60_000};
  assert.equal(handler(recent,"windows",NOW,{},"snetdori"),null);
  assert.equal(handler(recent,"windows",NOW),null);
  // 바뀐 것이 없으면 Windows가 넘겨받아 표시를 남기고 충돌 해결을 비서에게 맡긴다.
  assert.equal(handler(stuck,"windows",NOW,{},"snetdori"),"claim");
  assert.equal(handler(stuck,"windows",NOW),"claim");
  assert.deepEqual(types(decide(snap({pulls:[stuck]}),state,{side:"windows",now:NOW,me:"snetdori"})),["comment","wake"]);
  // 넘겨받은 뒤에는 새 표시가 맡은 쪽이고, 예전 표시를 남긴 Mac은 손대지 않는다.
  const taken={...stuck,updatedAt:NOW,comments:[macClaim,{author:"snetdori",body:claimMarker("windows"),at:NOW}]};
  assert.equal(handler(taken,"windows",NOW,{},"snetdori"),"claimed");
  assert.equal(handler(taken,"mac",NOW,{},"YoonWoo87"),null);
  // 맡은 쪽 PC는 오래돼도 계속 맡는다. 이슈는 updatedAt을 읽지 않아 넘겨받지 않는다.
  assert.equal(handler(stuck,"mac",NOW,{},"YoonWoo87"),"claimed");
  const {updatedAt,...issueLike}=stuck;
  assert.equal(handler(issueLike,"windows",NOW,{},"snetdori"),null);
});

test("an auto:paused label from an owner stops everything",()=>{
  const plan=decide(snap({pulls:[pr({comments:[approve]})],issues:[{number:9,author:"YoonWoo87",labels:[LABELS.paused],comments:[],createdAt:NOW}]}),state,{side:"windows",now:NOW});
  assert.deepEqual(plan,{paused:9,actions:[]});
});

test("new owner issues are claimed and handed to the secretary once, older ones are not",()=>{
  const issue={number:12,title:"버그",body:"재현 방법",url:"u",createdAt:NOW-5000,author:"snetdori",labels:[],comments:[]};
  const plan=decide(snap({issues:[issue]}),state,{side:"windows",now:NOW});
  assert.deepEqual(types(plan),["comment","wake"]);
  assert.match(plan.actions[1].text,/Closes #12/u);
  assert.deepEqual(decide(snap({issues:[{...issue,createdAt:NOW-60_000}]}),state,{side:"windows",now:NOW}).actions,[]);
  assert.deepEqual(decide(snap({issues:[{...issue,labels:[LABELS.now]}]}),state,{side:"windows",now:NOW}).actions,[]);
  assert.deepEqual(decide(snap({issues:[issue]}),{...state,claims:{12:NOW}},{side:"windows",now:NOW}).actions,[]);
});

test("versions follow the highest tag of either kind, drafts included",()=>{
  assert.equal(nextVersion([{tag:"agent-one-v1.1.16"},{tag:"agent-one-windows-x64-v1.1.21"},{tag:"dashboard-v0.2.0"}]),"1.1.22");
  assert.equal(nextVersion([{tag:"agent-one-v1.2.0",draft:true},{tag:"agent-one-windows-x64-v1.1.21"}]),"1.2.1");
  assert.equal(lastRelease([{tag:"agent-one-windows-x64-v1.1.21",publishedAt:2},{tag:"agent-one-v1.1.16",publishedAt:1}],"mac").tag,"agent-one-v1.1.16");
  const mixed=[{tag:"agent-one-v1.1.23",publishedAt:5},{tag:"agent-one-windows-x64-v1.1.24",publishedAt:3},{tag:"agent-one-macos-arm64-v1.1.24",publishedAt:4}];
  assert.equal(lastRelease(mixed,"mac").tag,"agent-one-macos-arm64-v1.1.24");
  assert.equal(lastRelease(mixed,"windows").tag,"agent-one-windows-x64-v1.1.24");
  assert.equal(nextVersion(mixed),"1.1.25");
  assert.equal(tagFor("mac","1.1.25"),"agent-one-macos-arm64-v1.1.25");
});

test("releases go out after three merges or a six-hour wait, an hour apart, or right away on release:now",()=>{
  const pr=(number,age,labels=[])=>({number,mergedAt:NOW-age,author:"snetdori",labels,commit:"d".repeat(40)});
  const releases=publishedAgo=>[{tag:"agent-one-windows-x64-v1.1.21",draft:false,publishedAt:NOW-publishedAgo}];
  const merged=[pr(30,1000)];
  assert.deepEqual(decideRelease(snap(),state,{side:"windows",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged}),state,{side:"windows",now:NOW}),[]);
  const urgent=decideRelease(snap({merged:[{...merged[0],labels:[LABELS.now]}]}),state,{side:"windows",now:NOW});
  assert.deepEqual(urgent,[{type:"release_prepare",version:"1.1.22",changes:[30],urgent:[30]}]);
  // 아직 열린 PR의 release:now는 병합될 때까지 기다린다.
  assert.deepEqual(decideRelease(snap({merged,pulls:[{number:31,author:"snetdori",labels:[LABELS.now],title:"fix"}]}),state,{side:"windows",now:NOW}),[]);
  // 변경 하나가 6시간 안이면 기다리고, 6시간이 지나면 낸다.
  assert.deepEqual(decideRelease(snap({merged:[pr(30,5*3600_000)],releases:releases(8*3600_000)}),state,{side:"windows",now:NOW}),[]);
  assert.equal(decideRelease(snap({merged:[pr(30,6*3600_000)],releases:releases(8*3600_000)}),state,{side:"windows",now:NOW})[0].type,"release_prepare");
  // 변경 세 개면 바로 내지만 직전 출시나 출시 시도와 한 시간은 띄운다.
  const three=[pr(30,1000),pr(31,2000),pr(32,3000)];
  assert.equal(decideRelease(snap({merged:three,releases:releases(2*3600_000)}),state,{side:"windows",now:NOW})[0].type,"release_prepare");
  assert.deepEqual(decideRelease(snap({merged:three,releases:releases(30*60_000)}),state,{side:"windows",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged:three,releases:releases(2*3600_000)}),{...state,lastReleaseCheck:NOW-30*60_000},{side:"windows",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged:three,releases:releases(2*3600_000)}),state,{side:"mac",now:NOW}),[]);
});

test("the release follows its PR through merge, publish and retry after a failure",()=>{
  const release={stage:"pr",version:"1.1.22",pr:31};
  assert.deepEqual(decideRelease(snap({pulls:[pr({number:31})]}),{...state,release},{side:"windows",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged:[{number:31,mergedAt:NOW,labels:[LABELS.release],commit:"e".repeat(40)}]}),{...state,release},{side:"windows",now:NOW}),
    [{type:"release_publish",version:"1.1.22",commit:"e".repeat(40),pr:31,main:"m".repeat(40)}]);
  assert.equal(decideRelease(snap(),{...state,release},{side:"windows",now:NOW})[0].type,"release_abandon");
  const failed={stage:"failed",version:"1.1.22",commit:"e".repeat(40),pr:31,main:"m".repeat(40)};
  assert.deepEqual(decideRelease(snap(),{...state,release:failed},{side:"windows",now:NOW}),[]);
  // 같은 번호는 원래 커밋으로만 다시 시도하고, 두 번째 실패 뒤에는 건너뛴다.
  const retry=decideRelease(snap({main:"f".repeat(40)}),{...state,release:failed},{side:"windows",now:NOW})[0];
  assert.equal(retry.commit,"e".repeat(40));
  assert.equal(retry.retry,true);
  assert.deepEqual(decideRelease(snap({main:"g".repeat(40)}),{...state,release:{...failed,main:"f".repeat(40),retried:true}},{side:"windows",now:NOW}),
    [{type:"release_skip",version:"1.1.22",pr:31}]);
  const skipped=apply({actions:[{type:"release_skip",version:"1.1.22",pr:31}]},{...initialState(NOW),release:failed},{gh:"gh",run:()=>"",now:NOW});
  assert.deepEqual(skipped.state.skipped,["1.1.22"]);
  assert.equal(skipped.state.release,null);
});

test("apply merges with the exact head, records wakes and stops a failed release",()=>{
  const calls=[];
  const run=(file,args)=>{ calls.push(args); if (args[0]==="pr" && args[1]==="merge") return ""; return ""; };
  const plan={actions:[{type:"merge",target:7,head:HEAD},{type:"wake",key:"k",kind:"review",text:"x",target:7},{type:"comment",claim:true,target:7,body:"b"}]};
  const result=apply(plan,initialState(NOW),{gh:"gh",run,now:NOW,publish:()=>({state:"waiting"})});
  assert.deepEqual(calls[0],["pr","merge","7","--repo","YoonWoo87/Agent-One","--merge","--match-head-commit",HEAD]);
  assert.equal(result.state.wakes.k,NOW);
  assert.equal(result.state.claims[7],NOW);
  assert.equal(result.state.queue.length,1);
  const failing=apply({actions:[{type:"release_publish",version:"1.1.22",commit:HEAD,pr:31}]},{...initialState(NOW),release:{stage:"publish",version:"1.1.22",commit:HEAD,pr:31}},
    {gh:"gh",run,now:NOW,publish:()=>{ throw new Error("Signing failed"); }});
  assert.equal(failing.state.release.stage,"failed");
  assert.equal(failing.state.queue[0].kind,"release_failed");
  const merged=apply({actions:[{type:"merge",target:8,head:HEAD}]},initialState(NOW),{gh:"gh",run:()=>{ throw new Error("not mergeable"); },now:NOW});
  assert.equal(merged.state.queue[0].kind,"merge_failed");
  assert.deepEqual(apply({actions:[{type:"merge",target:8,head:HEAD}]},merged.state,{gh:"gh",run:()=>{ throw new Error("again"); },now:NOW+60_000}).results,[]);
});

test("wakes go to the dedicated chat, or ask the Home Chat to open it first",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const sent=[];
  const queued={...initialState(NOW),queue:[{kind:"review",target:7,text:"hi"}]};
  const home={chats:[{id:"home",home:true}]};
  const asked=deliverWakes(queued,{orca:"orca",botId:"b",dir,now:NOW,run:(file,args)=>{ sent.push(args); return JSON.stringify(args[0]==="bot" ? home : {}); }});
  assert.equal(asked.requested,NOW);
  assert.equal(asked.queue.length,1);
  assert.match(sent[1][3],/orchestration send/u);
  assert.match(readFileSync(join(dir,"autopilot-open.md"),"utf8"),/전용/u);
  sent.length=0;
  const chats={chats:[{id:"news",title:SUBJECT}]};
  const done=deliverWakes(asked,{orca:"orca",botId:"b",dir,now:NOW,run:(file,args)=>{ sent.push(args); return JSON.stringify(args[0]==="bot" ? chats : {}); }});
  assert.deepEqual(done.queue,[]);
  assert.equal(sent[1][2],"orca_session_id:news");
});

test("tick reads one snapshot, saves state and labels once",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const raw={data:{repository:{defaultBranchRef:{target:{oid:"m".repeat(40)}},
    open:{nodes:[{number:7,title:"t",url:"u",isDraft:false,isCrossRepository:false,baseRefName:"main",headRefName:"work/x",headRefOid:HEAD,mergeable:"MERGEABLE",
      createdAt:"2026-12-12T05:00:00Z",author:{login:"snetdori"},labels:{nodes:[]},comments:{nodes:[{author:{login:"snetdori"},body:approve.body,createdAt:"2026-12-12T05:30:00Z"}]},
      commits:{nodes:[{commit:{oid:HEAD,statusCheckRollup:{contexts:{nodes:passed}}}}]}}]},
    merged:{nodes:[]},issues:{nodes:[]},releases:{nodes:[{tagName:"agent-one-windows-x64-v1.1.21",isDraft:false,isPrerelease:false,publishedAt:"2026-12-12T05:00:00Z",tagCommit:{oid:"c".repeat(40)}}]}}}};
  assert.equal(normalize(raw).pulls[0].checks.state,"passed");
  const calls=[];
  const run=(file,args)=>{ calls.push(args.slice(0,2).join(" ")); return args[1]==="graphql" ? JSON.stringify(raw) : args[1]==="user" ? "snetdori\n" : ""; };
  const result=tick({statePath:join(dir,"autopilot.json"),side:"windows",now:NOW,run,gh:"gh",publish:()=>({state:"waiting"})});
  assert.deepEqual(result.actions.map(a=>a.type),["comment","merge"]);
  assert.ok(calls.includes("pr merge"));
  assert.ok(calls.includes("api user"));
  assert.equal(calls.filter(c=>c==="label create").length,4);
  const saved=JSON.parse(readFileSync(join(dir,"autopilot.json"),"utf8"));
  assert.equal(saved.labels,true);
  assert.equal(saved.claims["7"],NOW);
  assert.equal(saved.active,true);
});

// 할 일이 없으면 20분마다만 GitHub를 읽고, 출시 중이거나 일이 이어지거나 못 보낸 알림이 있으면 깨어날 때마다 읽는다.
test("tick skips GitHub until twenty idle minutes pass, but keeps reading while work continues",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const statePath=join(dir,"autopilot.json");
  const raw={data:{repository:{defaultBranchRef:{target:{oid:"m".repeat(40)}},open:{nodes:[]},merged:{nodes:[]},issues:{nodes:[]},
    releases:{nodes:[{tagName:"agent-one-windows-x64-v1.1.21",isDraft:false,isPrerelease:false,publishedAt:"2026-12-12T05:00:00Z",tagCommit:{oid:"c".repeat(40)}}]}}}};
  const calls=[];
  const run=(file,args)=>{ calls.push(args.slice(0,2).join(" ")); return args[1]==="graphql" ? JSON.stringify(raw) : ""; };
  const go=(at,extra={})=>{
    writeFileSync(statePath,JSON.stringify({...initialState(NOW-3600_000),labels:true,lastRun:NOW,active:false,...extra}));
    calls.length=0;
    return tick({statePath,side:"windows",now:at,run,gh:"gh",me:"snetdori",publish:()=>({state:"waiting"})});
  };
  assert.deepEqual(go(NOW+CHECK_EVERY-1),{skipped:true});
  assert.deepEqual(calls,[]);
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).lastRun,NOW);
  assert.equal(go(NOW+CHECK_EVERY).skipped,undefined);
  assert.ok(calls.includes("api graphql"));
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).active,false);
  for (const extra of [{active:true},{release:{stage:"pr",pr:9,version:"1.1.22"}},{release:{stage:"publish",version:"1.1.22",commit:"d".repeat(40)}},{queue:[{text:"x"}]}]) {
    go(NOW+5*60_000,extra);
    assert.ok(calls.includes("api graphql"),JSON.stringify(extra));
  }
  assert.deepEqual(go(NOW+5*60_000,{release:{stage:"failed",version:"1.1.22",commit:"d".repeat(40),main:"m".repeat(40)}}),{skipped:true});
});

test("a comment quoting both review markers is not an approval",()=>{
  const quoted={author:"snetdori",body:reviewMarker("APPROVE",HEAD)+"\n"+reviewMarker("REQUEST_CHANGES",HEAD),at:NOW};
  assert.equal(decide(snap({pulls:[pr({comments:[quoted]})]}),state,{side:"windows",now:NOW}).actions[0].kind,"review");
});

test("a failed release PR never turns into a publish, and an open release PR is adopted",()=>{
  const failed=apply({actions:[{type:"release_prepare",version:"1.1.22",changes:[30],urgent:[30]}]},initialState(NOW),
    {gh:"gh",git:"git",node:"node",dir:mkdtempSync(join(tmpdir(),"autopilot-")),run:()=>{ throw new Error("gh pr create failed"); },now:NOW});
  assert.equal(failed.state.release,null);
  assert.equal(failed.state.lastReleaseCheck,NOW);
  assert.equal(failed.state.queue[0].kind,"release_failed");
  const merged=[{number:30,mergedAt:NOW-1000,author:"snetdori",labels:[LABELS.now],commit:"d".repeat(40)}];
  assert.deepEqual(decideRelease(snap({merged}),failed.state,{side:"windows",now:NOW+60_000}),[]);
  assert.equal(decideRelease(snap({merged}),failed.state,{side:"windows",now:NOW+31*60_000})[0].type,"release_prepare");
  const open=pr({number:32,title:"v1.1.22 Windows 전용판 변경 기록 확정"});
  assert.deepEqual(decideRelease(snap({merged,pulls:[open]}),initialState(NOW),{side:"windows",now:NOW}),[{type:"release_adopt",pr:32,version:"1.1.22"}]);
  assert.deepEqual(apply({actions:[{type:"release_adopt",pr:32,version:"1.1.22"}]},initialState(NOW),{gh:"gh",run:()=>"",now:NOW}).state.release.stage,"pr");
});

test("a failed merge is retried after a pause but wakes the secretary only once",()=>{
  const fail=()=>{ throw new Error("502"); };
  const first=apply({actions:[{type:"merge",target:8,head:HEAD}]},initialState(NOW),{gh:"gh",run:fail,now:NOW});
  const soon=apply({actions:[{type:"merge",target:8,head:HEAD}]},first.state,{gh:"gh",run:fail,now:NOW+60_000});
  assert.deepEqual(soon.results,[]);
  const later=apply({actions:[{type:"merge",target:8,head:HEAD}]},first.state,{gh:"gh",run:fail,now:NOW+16*60_000});
  assert.equal(later.results[0].error,"502");
  assert.equal(later.state.queue.length,1);
});

test("each OS publishes its own package from the same merged release PR without asking the other",()=>{
  const releasePr={number:40,title:"v1.1.24 변경 기록 확정",mergedAt:NOW-60_000,author:"snetdori",labels:[LABELS.release],commit:"e".repeat(40)};
  const releases=[{tag:"agent-one-v1.1.23",draft:false,publishedAt:NOW-3600_000,commit:"c".repeat(40)},{tag:"agent-one-windows-x64-v1.1.24",draft:false,publishedAt:NOW-1000,commit:"e".repeat(40)}];
  assert.deepEqual(decideRelease(snap({merged:[releasePr],releases}),initialState(NOW),{side:"mac",now:NOW}),
    [{type:"release_publish",version:"1.1.24",commit:"e".repeat(40),pr:40,main:"m".repeat(40)}]);
  assert.deepEqual(decideRelease(snap({merged:[releasePr],releases}),{...initialState(NOW),skipped:["1.1.24"]},{side:"mac",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged:[releasePr],releases}),initialState(NOW),{side:"windows",now:NOW}),[]);
  const done=[...releases,{tag:"agent-one-macos-arm64-v1.1.24",draft:false,publishedAt:NOW,commit:"e".repeat(40)}];
  assert.deepEqual(decideRelease(snap({merged:[releasePr],releases:done}),initialState(NOW),{side:"mac",now:NOW}),[]);
  const old={...releasePr,number:27,title:"v1.1.22 Windows 전용판 변경 기록 확정"};
  assert.deepEqual(decideRelease(snap({merged:[old],releases}),initialState(NOW),{side:"mac",now:NOW}),[]);
});

test("changes are counted from the tag commit, so a late-published release does not hide earlier merges",()=>{
  const late={tag:"agent-one-v1.1.23",draft:false,publishedAt:NOW-60_000,commitAt:NOW-3*3600_000,commit:"c".repeat(40)};
  const merged=[{number:31,mergedAt:NOW-2*3600_000,author:"snetdori",labels:[LABELS.now],commit:"d".repeat(40)}];
  assert.deepEqual(decideRelease(snap({merged,releases:[late]}),initialState(NOW),{side:"windows",now:NOW}),
    [{type:"release_prepare",version:"1.1.24",changes:[31],urgent:[31]}]);
});

test("Mac prepares a release PR only when Windows has not done it within an hour",()=>{
  const releases=[{tag:"agent-one-macos-arm64-v1.1.24",draft:false,publishedAt:NOW-30*3600_000,commitAt:NOW-30*3600_000}];
  const fresh=[{number:41,mergedAt:NOW-10*60_000,author:"YoonWoo87",labels:[],commit:"d".repeat(40)}];
  assert.deepEqual(decideRelease(snap({merged:fresh,releases}),initialState(NOW),{side:"mac",now:NOW}),[]);
  // Windows가 낼 때(6시간)보다 한 시간 늦게 Mac이 넘겨받는다.
  const due=[{...fresh[0],mergedAt:NOW-6*3600_000-10*60_000}];
  assert.deepEqual(decideRelease(snap({merged:due,releases}),initialState(NOW),{side:"mac",now:NOW}),[]);
  const stale=[{...fresh[0],mergedAt:NOW-6*3600_000-TAKEOVER_AFTER}];
  assert.equal(decideRelease(snap({merged:stale,releases}),initialState(NOW),{side:"mac",now:NOW})[0].type,"release_prepare");
});

test("a publish that is still waiting keeps its version and PR even when it followed the other PC",()=>{
  const waited=apply({actions:[{type:"release_publish",version:"1.1.24",commit:HEAD,pr:40}]},initialState(NOW),{gh:"gh",run:()=>"",now:NOW,publish:()=>({state:"waiting"})});
  assert.deepEqual(waited.state.release,{stage:"publish",version:"1.1.24",commit:HEAD,pr:40});
});

test("a release opens one update-board post per version, in the update category when it exists",()=>{
  const board=({categories,siblingUrl="",enabled=true})=>(file,args)=>{
    if (args[1]==="graphql") return JSON.stringify({data:{repository:{hasDiscussionsEnabled:enabled,discussionCategories:{nodes:categories.map(name=>({name}))}}}});
    if (args[1].endsWith("agent-one-v1.2.0")) throw new Error("404");
    return args[1].endsWith("macos-arm64-v1.2.0") ? siblingUrl : "";
  };
  assert.equal(announceCategory({gh:"gh",run:board({categories:["General","Announcements","업데이트 소식"]}),version:"1.2.0"}),"업데이트 소식");
  assert.equal(announceCategory({gh:"gh",run:board({categories:["General","Announcements"]}),version:"1.2.0"}),"Announcements");
  assert.equal(announceCategory({gh:"gh",run:board({categories:["Announcements"],siblingUrl:"https://github.com/YoonWoo87/Agent-One/discussions/7"}),version:"1.2.0"}),null);
  assert.equal(announceCategory({gh:"gh",run:board({categories:["Announcements"],enabled:false}),version:"1.2.0"}),null);
  // 게시 단계는 고른 분류를 받는다.
  let seen;
  apply({actions:[{type:"release_publish",version:"1.2.0",commit:"e".repeat(40),pr:31}]},{...initialState(NOW),release:{stage:"publish",version:"1.2.0",commit:"e".repeat(40),pr:31}},
    {gh:"gh",run:board({categories:["Announcements"]}),now:NOW,publish:action=>{ seen=action.discussion; return {state:"waiting"}; }});
  assert.equal(seen,"Announcements");
});

test("rsk0305 is a Windows owner whose PRs, issues and approvals count",()=>{
  assert.equal(OWNERS.rsk0305,"windows");
  const theirs=pr({author:"rsk0305",comments:[{author:"rsk0305",body:reviewMarker("APPROVE",HEAD),at:NOW}]});
  assert.deepEqual(decide(snap({pulls:[theirs]}),state,{side:"windows",now:NOW}).actions,[{type:"merge",target:7,head:HEAD,release:false}]);
  const issue={number:12,title:"버그",body:"재현",url:"u",createdAt:NOW-5000,author:"rsk0305",labels:[],comments:[]};
  assert.deepEqual(types(decide(snap({issues:[issue]}),state,{side:"windows",now:NOW,me:"rsk0305"})),["comment","wake"]);
});

test("two Windows PCs split work by GitHub login, and only the signer's PC releases",()=>{
  const fromRsk=pr({author:"rsk0305"}), fromSnet=pr({author:"snetdori"});
  // 작성자의 PC가 먼저 맡고, 같은 OS의 다른 PC는 한 시간 기다린다.
  assert.equal(handler(fromRsk,"windows",NOW,{},"rsk0305"),"claim");
  assert.equal(handler(fromRsk,"windows",NOW,{},"snetdori"),null);
  assert.equal(handler(fromSnet,"windows",NOW,{},"rsk0305"),null);
  assert.equal(handler({...fromRsk,createdAt:NOW-2*3600_000},"windows",NOW,{},"snetdori"),"claim");
  // 같은 OS 표식이라도 표식을 남긴 계정만 계속 맡는다. 둘이 동시에 남겼으면 먼저 남긴 쪽이다.
  const claimed={...fromRsk,comments:[{author:"rsk0305",body:claimMarker("windows"),at:NOW-50},{author:"snetdori",body:claimMarker("windows"),at:NOW}]};
  assert.equal(handler(claimed,"windows",NOW,{7:NOW},"rsk0305"),"claimed");
  assert.equal(handler(claimed,"windows",NOW,{7:NOW},"snetdori"),null);
  // 담당자가 아닌 계정의 PC는 아무것도 맡지 않는다.
  assert.equal(handler(fromSnet,"windows",NOW,{},"stranger"),null);
  // 출시는 서명 담당 계정의 PC만 한다.
  const merged=[{number:30,mergedAt:NOW-1000,author:"rsk0305",labels:[LABELS.now],commit:"d".repeat(40)}];
  assert.equal(RELEASERS.windows,"snetdori");
  assert.deepEqual(decide(snap({merged}),state,{side:"windows",now:NOW,me:"rsk0305"}).actions,[]);
  assert.equal(types(decide(snap({merged}),state,{side:"windows",now:NOW,me:"snetdori"}))[0],"release_prepare");
});

// GitHub Mac 실행기 줄이 길어도 Windows 검사가 끝나면 검수와 병합을 진행한다. 이미 실패한 Mac 검사는 병합을 막는다.
test("review and merge go ahead once the Windows checks pass, while a Mac check that already failed still blocks",()=>{
  const macQueued=[{__typename:"CheckRun",name:"windows",status:"COMPLETED",conclusion:"SUCCESS"},
    {__typename:"CheckRun",name:"synthetic (windows-latest)",status:"COMPLETED",conclusion:"SUCCESS"},
    {__typename:"CheckRun",name:"macos",status:"COMPLETED",conclusion:"SUCCESS"},
    {__typename:"CheckRun",name:"synthetic (macos-latest)",status:"QUEUED",conclusion:null}];
  const pending=checkState(macQueued);
  assert.deepEqual(pending,{state:"pending",reviewable:true});
  const review=decide(snap({pulls:[pr({checks:pending})]}),state,{side:"windows",now:NOW}).actions;
  assert.equal(review.length,1);
  assert.equal(review[0].kind,"review");
  assert.match(review[0].text,/Mac 검사는 아직 진행 중/u);
  assert.deepEqual(types(decide(snap({pulls:[pr({checks:pending,comments:[approve]})]}),state,{side:"windows",now:NOW})),["merge"]);
  const macFailed=checkState(macQueued.map(row=>row.name==="synthetic (macos-latest)" ? {...row,status:"COMPLETED",conclusion:"FAILURE"} : row));
  assert.equal(decide(snap({pulls:[pr({checks:macFailed,comments:[approve]})]}),state,{side:"windows",now:NOW}).actions[0].kind,"ci_failed");
  // Windows 검사가 아직 돌면 검수도 기다린다.
  const windowsRunning=macQueued.map(row=>row.name==="synthetic (windows-latest)" ? {...row,status:"IN_PROGRESS",conclusion:null} : row);
  assert.equal(checkState(windowsRunning).reviewable,false);
  assert.deepEqual(decide(snap({pulls:[pr({checks:checkState(windowsRunning)})]}),state,{side:"windows",now:NOW}).actions,[]);
  assert.equal(checkState(macQueued.filter(row=>row.name!=="windows")).reviewable,false);
});

// main에서 Mac 검사가 실패하면 Windows 쪽이 이슈를 한 번 연다. 이미 열린 이슈가 있거나 같은 커밋에 열었으면 다시 열지 않는다.
test("a Mac check that fails on main opens one issue for the Mac release",()=>{
  const failedMain=checkState([...passed.filter(row=>row.name!=="macos"),{__typename:"CheckRun",name:"macos",status:"COMPLETED",conclusion:"FAILURE"}]);
  const plan=decide(snap({mainChecks:failedMain}),state,{side:"windows",now:NOW});
  assert.deepEqual(types(plan),["issue"]);
  assert.match(plan.actions[0].body,/macos/u);
  assert.ok(plan.actions[0].body.includes(MAC_CHECK_MARKER));
  assert.deepEqual(types(decide(snap({mainChecks:failedMain}),state,{side:"mac",now:NOW})),[]);
  assert.deepEqual(types(decide(snap({mainChecks:failedMain}),{...state,wakes:{[plan.actions[0].key]:NOW}},{side:"windows",now:NOW})),[]);
  const open={number:9,title:"t",body:"x\n"+MAC_CHECK_MARKER,url:"u",createdAt:NOW-1,author:"snetdori",labels:[],comments:[]};
  assert.deepEqual(types(decide(snap({mainChecks:failedMain,issues:[open]}),{...state,since:NOW},{side:"windows",now:NOW})).filter(t=>t==="issue"),[]);
  assert.deepEqual(types(decide(snap({mainChecks:checkState(passed)}),state,{side:"windows",now:NOW})),[]);
  const calls=[];
  const applied=apply(plan,state,{gh:"gh",run:(file,args)=>{ calls.push(args); return ""; },now:NOW});
  assert.equal(calls[0].slice(0,2).join(" "),"issue create");
  assert.ok(applied.state.wakes[plan.actions[0].key]);
});
