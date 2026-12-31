// GitHub 자동 처리가 검수와 양 OS 검사가 같은 커밋에서 통과할 때만 병합하고, 판단이 필요한 일은 비서를 한 번만 깨우는지 확인한다.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync,readFileSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {CHECK_EVERY,LABELS,OWNERS,RELEASERS,STALE_CLAIM,SUBJECT,TAKEOVER_AFTER,announceCategory,apply,carriedApprovals,checkState,claimMarker,decide,decideRelease,deliverWakes,handler,initialState,lastRelease,nextVersion,normalize,prepareRelease,readSnapshot,reviewMarker,tagFor,tick,retryConnect}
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
  assert.deepEqual(plan.actions,[{type:"merge",target:7,head:HEAD,branch:"work/x",release:false}]);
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
  for (const extra of [{fork:true},{draft:true},{base:"feature"},{author:"stranger"}])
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

test("main hotfixes go out right away, dev changes once a week an hour apart, or right away on release:now",()=>{
  const pr=(number,age,labels=[],base="dev")=>({number,mergedAt:NOW-age,base,author:"snetdori",labels,commit:"d".repeat(40)});
  const releases=publishedAgo=>[{tag:"agent-one-windows-x64-v1.1.21",draft:false,publishedAt:NOW-publishedAgo,commitAt:NOW-publishedAgo}];
  const dev={ahead:2,behind:0};
  assert.deepEqual(decideRelease(snap(),state,{side:"windows",now:NOW}),[]);
  // dev 변경은 일주일이 되기 전에는 기다린다.
  assert.deepEqual(decideRelease(snap({merged:[pr(30,1000)],dev}),state,{side:"windows",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged:[pr(30,6*24*3600_000)],dev,releases:releases(8*24*3600_000)}),state,{side:"windows",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged:[pr(30,7*24*3600_000)],dev,releases:releases(8*24*3600_000)}),state,{side:"windows",now:NOW}),
    [{type:"release_prepare",version:"1.1.22",from:"dev",changes:[30],urgent:[]}]);
  // 직전 출시나 출시 시도와 한 시간은 띄운다.
  assert.deepEqual(decideRelease(snap({merged:[pr(30,7*24*3600_000)],dev,releases:releases(8*24*3600_000)}),{...state,lastReleaseCheck:NOW-30*60_000},{side:"windows",now:NOW}),[]);
  // dev에 쌓인 것이 없으면(비교가 0이거나 dev가 없으면) 내지 않고, main을 아직 dev에 넣지 못했으면 기다린다.
  assert.deepEqual(decideRelease(snap({merged:[pr(30,8*24*3600_000)],dev:{ahead:0,behind:0},releases:releases(9*24*3600_000)}),state,{side:"windows",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged:[pr(30,8*24*3600_000)],releases:releases(9*24*3600_000)}),state,{side:"windows",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged:[pr(30,8*24*3600_000)],dev:{ahead:2,behind:1},releases:releases(9*24*3600_000)}),state,{side:"windows",now:NOW}),[]);
  // 변경 PR을 찾지 못해도 dev가 앞서기 시작한 시각부터 일주일을 센다.
  assert.equal(decideRelease(snap({dev,releases:releases(8*24*3600_000)}),{...state,devPendingSince:NOW-7*24*3600_000},{side:"windows",now:NOW})[0].from,"dev");
  // release:now는 병합된 dev PR이나 열린 이슈에 붙으면 바로 낸다. 열린 PR에 붙은 것은 병합될 때까지 기다린다.
  assert.deepEqual(decideRelease(snap({merged:[pr(30,1000,[LABELS.now])],dev}),state,{side:"windows",now:NOW}),
    [{type:"release_prepare",version:"1.1.22",from:"dev",changes:[30],urgent:[30]}]);
  assert.equal(decideRelease(snap({dev,issues:[{number:50,author:"snetdori",labels:[LABELS.now]}]}),state,{side:"windows",now:NOW})[0].from,"dev");
  assert.deepEqual(decideRelease(snap({merged:[pr(30,1000)],dev,pulls:[{number:31,author:"snetdori",labels:[LABELS.now],title:"fix"}]}),state,{side:"windows",now:NOW}),[]);
  // main에 바로 병합된 급한 수정은 dev 변경을 섞지 않고 main에서 바로 낸다.
  assert.deepEqual(decideRelease(snap({merged:[pr(30,1000),pr(33,500,[],"main")],dev}),state,{side:"windows",now:NOW}),
    [{type:"release_prepare",version:"1.1.22",from:"main",changes:[33],urgent:[]}]);
  assert.deepEqual(decideRelease(snap({merged:[pr(33,500,[],"main")]}),{...state,lastReleaseCheck:NOW-10*60_000},{side:"windows",now:NOW}),[]);
});

test("the release follows its PR through merge, publish and retry after a failure",()=>{
  const release={stage:"pr",version:"1.1.22",pr:31};
  assert.deepEqual(decideRelease(snap({pulls:[pr({number:31})]}),{...state,release},{side:"windows",now:NOW}),[]);
  assert.deepEqual(decideRelease(snap({merged:[{number:31,mergedAt:NOW,labels:[LABELS.release],commit:"e".repeat(40)}]}),{...state,release},{side:"windows",now:NOW}),
    [{type:"release_publish",version:"1.1.22",commit:"e".repeat(40),pr:31,main:"m".repeat(40)}]);
  assert.equal(decideRelease(snap(),{...state,release},{side:"windows",now:NOW})[0].type,"release_abandon");
  const failed={stage:"failed",version:"1.1.22",commit:"e".repeat(40),pr:31,main:"m".repeat(40)};
  assert.deepEqual(decideRelease(snap(),{...state,release:failed},{side:"windows",now:NOW}),[]);
  // main이 그대로여도 한 시간 뒤에 한 번 다시 시도하고, 또 실패하면 건너뛰어 다음 출시가 막히지 않는다.
  assert.deepEqual(decideRelease(snap(),{...state,release:{...failed,at:NOW-10*60_000}},{side:"windows",now:NOW}),[]);
  assert.equal(decideRelease(snap(),{...state,release:{...failed,at:NOW-61*60_000}},{side:"windows",now:NOW})[0].retry,true);
  assert.equal(decideRelease(snap(),{...state,release:{...failed,at:NOW-61*60_000,retried:true}},{side:"windows",now:NOW})[0].type,"release_skip");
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

test("the alert bot's chat is opened by another bot's Home Chat only when the alert bot has none",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const sent=[];
  const queued={...initialState(NOW),queue:[{kind:"review",target:7,text:"hi"}]};
  const lists={pm:{chats:[{id:"old",title:SUBJECT,closed:true}]},sec:{chats:[{id:"sec-home",home:true}]}};
  const run=(file,args)=>{ sent.push(args); return JSON.stringify(args[0]==="bot" ? lists[args[3]] : {}); };
  const asked=deliverWakes(queued,{orca:"orca",botId:"pm",openerId:"sec",dir,now:NOW,run});
  assert.equal(asked.requested,NOW);
  const request=sent.find(args=>args[0]==="agent");
  assert.equal(request[2],"orca_session_id:sec-home");
  assert.match(request[3],/--to bot:pm --chat new/u);
  assert.throws(()=>deliverWakes(queued,{orca:"orca",botId:"pm",openerId:"pm",dir,now:NOW,run}),/no open Home Chat/u);
});

test("the alert bot opens its own alert chat from its Home Chat, so Orca puts no other bot's name on it",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const sent=[];
  const queued={...initialState(NOW),queue:[{kind:"review",target:7,text:"hi"}]};
  const lists={pm:{chats:[{id:"pm-home",home:true}]},sec:{chats:[{id:"sec-home",home:true}]}};
  const run=(file,args)=>{ sent.push(args); return JSON.stringify(args[0]==="bot" ? lists[args[3]] : {}); };
  deliverWakes(queued,{orca:"orca",botId:"pm",openerId:"sec",dir,now:NOW,run});
  const request=sent.find(args=>args[0]==="agent");
  assert.equal(request[2],"orca_session_id:pm-home");
  assert.match(request[3],/--to bot:pm --chat new/u);
  assert.ok(!sent.some(args=>args[0]==="bot" && args[3]==="sec"));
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
  assert.equal(calls.filter(c=>c==="label create").length,6);
  const saved=JSON.parse(readFileSync(join(dir,"autopilot.json"),"utf8"));
  assert.equal(saved.labels,3);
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
  let waiting="0\n";
  const run=(file,args)=>{ calls.push(args.slice(0,2).join(" ")); return args[1]==="graphql" ? JSON.stringify(raw) : String(args[1]).includes("/pulls?state=open") ? waiting : ""; };
  const go=(at,extra={})=>{
    writeFileSync(statePath,JSON.stringify({...initialState(NOW-3600_000),labels:true,lastRun:NOW,active:false,...extra}));
    calls.length=0;
    return tick({statePath,side:"windows",now:at,run,gh:"gh",me:"snetdori",publish:()=>({state:"waiting"})});
  };
  assert.deepEqual(go(NOW+CHECK_EVERY-1),{skipped:true});
  assert.equal(calls.length,1);
  assert.ok(calls[0].includes("/pulls?state=open"));
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).lastRun,NOW);
  // 초안이 아닌 열린 PR이 있으면 20분을 기다리지 않는다.
  waiting="1\n";
  assert.equal(go(NOW+5*60_000).skipped,undefined);
  assert.ok(calls.includes("api graphql"));
  waiting="0\n";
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
    [{type:"release_prepare",version:"1.1.24",from:"main",changes:[31],urgent:[31]}]);
});

test("Mac prepares a release PR only when Windows has not done it within an hour",()=>{
  const releases=[{tag:"agent-one-macos-arm64-v1.1.24",draft:false,publishedAt:NOW-30*24*3600_000,commitAt:NOW-30*24*3600_000}];
  const dev={ahead:1,behind:0};
  const fresh=[{number:41,mergedAt:NOW-10*60_000,base:"main",author:"YoonWoo87",labels:[],commit:"d".repeat(40)}];
  assert.deepEqual(decideRelease(snap({merged:fresh,releases}),initialState(NOW),{side:"mac",now:NOW}),[]);
  assert.equal(decideRelease(snap({merged:[{...fresh[0],mergedAt:NOW-TAKEOVER_AFTER}],releases}),initialState(NOW),{side:"mac",now:NOW})[0].from,"main");
  // Windows가 낼 때(일주일)보다 한 시간 늦게 Mac이 넘겨받는다.
  const week=7*24*3600_000;
  const due=[{...fresh[0],base:"dev",mergedAt:NOW-week-10*60_000}];
  assert.deepEqual(decideRelease(snap({merged:due,releases,dev}),initialState(NOW),{side:"mac",now:NOW}),[]);
  const stale=[{...fresh[0],base:"dev",mergedAt:NOW-week-TAKEOVER_AFTER}];
  assert.equal(decideRelease(snap({merged:stale,releases,dev}),initialState(NOW),{side:"mac",now:NOW})[0].type,"release_prepare");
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
  assert.deepEqual(decide(snap({pulls:[theirs]}),state,{side:"windows",now:NOW}).actions,[{type:"merge",target:7,head:HEAD,branch:"work/x",release:false}]);
  const issue={number:12,title:"버그",body:"재현",url:"u",createdAt:NOW-5000,author:"rsk0305",labels:[],comments:[]};
  const issuePlan=decide(snap({issues:[issue]}),state,{side:"windows",now:NOW,me:"rsk0305"});
  assert.deepEqual(types(issuePlan),["comment","wake"]);
  // 다른 담당자의 PR만 기다리는 이슈는 Item을 열어 두지 않는다.
  assert.match(issuePlan.actions[1].text,/구현 PR을 기다리기만 하면[^\n]*Item을 닫으세요/u);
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

// 기능 감시에서 예외가 나도 이번 확인의 상태(lastRun 등)는 저장한다.
test("tick still saves state when the Orca feature watch throws",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const statePath=join(dir,"autopilot.json");
  const raw={data:{repository:{defaultBranchRef:{target:{oid:"m".repeat(40)}},open:{nodes:[]},merged:{nodes:[]},issues:{nodes:[]},
    releases:{nodes:[{tagName:"agent-one-windows-x64-v1.1.21",isDraft:false,isPrerelease:false,publishedAt:"2026-12-12T05:00:00Z",tagCommit:{oid:"c".repeat(40)}}]}}}};
  const run=(file,args)=>{
    if (file==="orca") throw {get stdout() { throw new Error("broken help"); }};
    return args[1]==="graphql" ? JSON.stringify(raw) : "";
  };
  writeFileSync(statePath,JSON.stringify({...initialState(NOW-3600_000),labels:true,lastRun:0,active:false}));
  const result=tick({statePath,side:"windows",now:NOW,run,gh:"gh",orca:"orca",me:"snetdori",publish:()=>({state:"waiting"})});
  assert.equal(result.skipped,undefined);
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).lastRun,NOW);
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).active,false);
  assert.deepEqual(result.actions,[]);
});

// GitHub Mac 실행기 줄이 길어도 검수는 Windows 검사가 끝나면 시작한다. 병합은 Mac 검사까지 통과해야 한다.
test("review starts once the Windows checks pass, and merging still waits for the Mac checks",()=>{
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
  assert.deepEqual(decide(snap({pulls:[pr({checks:pending,comments:[approve]})]}),state,{side:"windows",now:NOW}).actions,[]);
  // Windows 검사가 아직 돌면 검수도 기다린다.
  const windowsRunning=macQueued.map(row=>row.name==="synthetic (windows-latest)" ? {...row,status:"IN_PROGRESS",conclusion:null} : row);
  assert.equal(checkState(windowsRunning).reviewable,false);
  assert.deepEqual(decide(snap({pulls:[pr({checks:checkState(windowsRunning)})]}),state,{side:"windows",now:NOW}).actions,[]);
  assert.equal(checkState(macQueued.filter(row=>row.name!=="windows")).reviewable,false);
});

test("approval carries over a clean merge of main but not a hand-edited one",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-carry-"));
  const run=(file,args,options={})=>execFileSync(file,args,{encoding:"utf8",stdio:["ignore","pipe","pipe"],...options});
  const g=(cwd,...args)=>run("git",["-C",cwd,"-c","user.name=t","-c","user.email=t@t","-c","init.defaultBranch=main",...args]).trim();
  const origin=join(dir,"origin.git"), work=join(dir,"work");
  run("git",["init","--quiet","--bare","-b","main",origin]);
  run("git",["clone","--quiet",origin,work]);
  writeFileSync(join(work,"a.txt"),"a\n"); g(work,"add","."); g(work,"commit","-qm","base"); g(work,"push","-q","origin","HEAD:main");
  g(work,"checkout","-qb","feature"); writeFileSync(join(work,"b.txt"),"b\n"); g(work,"add","."); g(work,"commit","-qm","feature");
  const approved=g(work,"rev-parse","HEAD");
  g(work,"checkout","-q","main"); writeFileSync(join(work,"c.txt"),"c\n"); g(work,"add","."); g(work,"commit","-qm","main moved"); g(work,"push","-q","origin","main");
  g(work,"checkout","-q","feature"); g(work,"merge","-q","--no-edit","main");
  const clean=g(work,"rev-parse","HEAD");
  g(work,"push","-q","origin",`${clean}:refs/pull/7/head`);
  writeFileSync(join(work,"b.txt"),"changed\n"); g(work,"add","."); g(work,"commit","-q","--amend","--no-edit");
  const edited=g(work,"rev-parse","HEAD");
  g(work,"push","-q","origin",`${edited}:refs/pull/8/head`);
  run("git",["clone","--quiet",origin,join(dir,"state","repo")]);
  const review={author:"snetdori",body:"ok\n"+reviewMarker("APPROVE",approved),at:NOW};
  const pulls=[pr({number:7,head:clean,comments:[review]}),pr({number:8,head:edited,comments:[review]}),pr({number:9,head:approved,comments:[review]})];
  assert.deepEqual(carriedApprovals(snap({pulls}),{git:"git",run,dir:join(dir,"state")}),{7:approved});
  const later={author:"snetdori",body:"no\n"+reviewMarker("REQUEST_CHANGES",approved),at:NOW+1};
  assert.deepEqual(carriedApprovals(snap({pulls:[pr({number:7,head:clean,comments:[review,later]})]}),{git:"git",run,dir:join(dir,"state")}),{});
  const plan=decide(snap({pulls:[pr({number:7,head:clean,carriedApproval:approved})]}),state,{side:"windows",now:NOW});
  assert.deepEqual(plan.actions,[{type:"merge",target:7,head:clean,branch:"work/x",release:false}]);
});

test("a merged branch is deleted, and a failed delete does not undo the merge",()=>{
  const calls=[];
  const result=apply({actions:[{type:"merge",target:7,head:HEAD,branch:"work/x"}]},initialState(NOW),{gh:"gh",now:NOW,run:(file,args)=>{
    calls.push(args.join(" ")); if (args[0]==="api") throw new Error("gone"); return ""; }});
  assert.deepEqual(result.state.queue,[]);
  assert.match(calls[1],/^api -X DELETE repos\/YoonWoo87\/Agent-One\/git\/refs\/heads\/work\/x$/u);
});

test("a cancelled check is re-run by Agent-One instead of waking the PM, at most three times 30 minutes apart",()=>{
  const cancelled={__typename:"CheckRun",name:"synthetic (macos-latest)",status:"COMPLETED",conclusion:"CANCELLED",detailsUrl:"https://github.com/YoonWoo87/Agent-One/actions/runs/555/job/1"};
  const checks=checkState([...passed,cancelled],{555:"idle"});
  assert.equal(checks.state,"pending");
  assert.deepEqual(checks.rerun,["555"]);
  const plan=decide(snap({pulls:[pr({comments:[approve],checks})]}),state,{side:"windows",now:NOW});
  assert.deepEqual(plan.actions,[{type:"rerun",target:7,head:HEAD,runs:["555"]}]);
  const calls=[]; const ctx=now=>({gh:"gh",run:(cmd,args)=>calls.push(args.join(" ")),now});
  let s=state;
  for (const at of [NOW,NOW+60_000,NOW+31*60_000,NOW+62*60_000,NOW+93*60_000]) s=apply(plan,s,ctx(at)).state;
  assert.equal(calls.length,3);
  assert.ok(calls.every(c=>c==="api -X POST repos/YoonWoo87/Agent-One/actions/runs/555/rerun-failed-jobs"));
  // 한도를 다 쓴 뒤 알림은 apply가 아니라 decide가 한 번 낸다(아래 시험). apply는 더 돌리지 않는다.
  s=apply(plan,s,ctx(NOW+200*60_000)).state;
  assert.equal(calls.length,3);
});

test("a failed re-run request does not use up a re-run",()=>{
  const plan={actions:[{type:"rerun",target:7,head:HEAD,runs:["9"]}]};
  let tries=0;
  const result=apply(plan,state,{gh:"gh",run:()=>{ tries++; throw new Error("boom"); },now:NOW});
  assert.equal(tries,1);
  assert.equal(result.state.wakes["rerun:9"],undefined);
  assert.equal(result.results[0].error,"boom");
});

const cancelledRun=(id,name="synthetic (macos-latest)")=>({__typename:"CheckRun",name,status:"COMPLETED",conclusion:"CANCELLED",detailsUrl:`https://github.com/YoonWoo87/Agent-One/actions/runs/${id}/job/1`});

test("a cancelled run that is still cancelled after three re-runs wakes the PM once and is never re-run again",()=>{
  const checks=checkState([...passed,cancelledRun(555)],{555:"idle"});
  const spent={...state,wakes:{"rerun:555":[3,NOW-31*60_000]}};
  const plan=decide(snap({pulls:[pr({comments:[approve],checks})]}),spent,{side:"windows",now:NOW});
  assert.deepEqual(types(plan),["wake"]);
  assert.equal(plan.actions[0].key,`pr:7:${HEAD}:rerun-exhausted`);
  assert.equal(plan.actions[0].kind,"rerun_exhausted");
  const after=apply(plan,spent,{gh:"gh",run:()=>"",now:NOW}).state;
  assert.equal(after.queue.length,1);
  assert.deepEqual(decide(snap({pulls:[pr({comments:[approve],checks})]}),after,{side:"windows",now:NOW+60*60_000}).actions,[]);
  // 세 번째 재실행 직후에는 아직 결과를 기다린다.
  const fresh={...state,wakes:{"rerun:555":[3,NOW-60_000]}};
  assert.deepEqual(decide(snap({pulls:[pr({comments:[approve],checks})]}),fresh,{side:"windows",now:NOW}).actions,[]);
});

test("a cancel after steps ran, or without a run id, is a failure like a code failure",()=>{
  const progressed=checkState([...passed,cancelledRun(555)],{555:"progressed"});
  assert.equal(progressed.state,"failed");
  assert.equal(progressed.rerun,undefined);
  assert.equal(decide(snap({pulls:[pr({checks:progressed})]}),state,{side:"windows",now:NOW}).actions[0].kind,"ci_failed");
  const noId=checkState([...passed,{...cancelledRun(1),detailsUrl:null}],{});
  assert.equal(noId.state,"failed");
  assert.equal(decide(snap({pulls:[pr({checks:noId})]}),state,{side:"windows",now:NOW}).actions[0].kind,"ci_failed");
});

test("a cancel with no runner and no steps is re-run, and an unread jobs lookup only waits",()=>{
  const idle=checkState([...passed,cancelledRun(555)],{555:"idle"});
  assert.deepEqual(decide(snap({pulls:[pr({comments:[approve],checks:idle})]}),state,{side:"windows",now:NOW}).actions.map(a=>a.type),["rerun"]);
  const unknown=checkState([...passed,cancelledRun(555)],{});
  assert.deepEqual(unknown,{state:"pending",reviewable:true});
  assert.deepEqual(decide(snap({pulls:[pr({comments:[approve],checks:unknown})]}),state,{side:"windows",now:NOW}).actions.map(a=>a.type),[]);
});

test("a real failure beats a cancelled check and the cancelled one is marked as such",()=>{
  const checks=checkState([...passed,{__typename:"StatusContext",context:"lint",state:"FAILURE"},cancelledRun(555)],{555:"idle"});
  assert.deepEqual(checks,{state:"failed",failed:["lint"]});
  const both=checkState([...passed,{__typename:"StatusContext",context:"lint",state:"FAILURE"},cancelledRun(556)],{556:"progressed"});
  assert.deepEqual(both.failed,["lint","synthetic (macos-latest) (취소됨)"]);
});

test("readSnapshot reads the jobs of cancelled runs and treats a failed lookup as pending without a re-run",()=>{
  const node=(id)=>({number:id,title:"t",url:"u",isDraft:false,isCrossRepository:false,baseRefName:"main",headRefName:"b",headRefOid:HEAD,mergeable:"MERGEABLE",
    createdAt:"2026-12-12T00:00:00Z",updatedAt:"2026-12-12T00:00:00Z",author:{login:"snetdori"},labels:{nodes:[]},comments:{nodes:[]},
    commits:{nodes:[{commit:{oid:HEAD,statusCheckRollup:{contexts:{nodes:[...passed,cancelledRun(id*100)]}}}}]}});
  const graphql={data:{repository:{defaultBranchRef:{target:{oid:"m".repeat(40)}},open:{nodes:[node(1),node(2),node(3),node(4),node(5)]},merged:{nodes:[]},issues:{nodes:[]},releases:{nodes:[]}}}};
  const jobs={100:{jobs:[{conclusion:"cancelled",runner_name:"",steps:[]}]},200:{jobs:[{conclusion:"cancelled",runner_name:"GitHub Actions 7",steps:[{name:"x"}]}]},400:{jobs:[]},500:{jobs:[{conclusion:"success",runner_name:"r",steps:[{name:"x"}]},{conclusion:"cancelled",runner_name:"",steps:[]}]}};
  const run=(file,args)=>{
    if (args[1]==="graphql") return JSON.stringify(graphql);
    const id=args[1].match(/runs\/(\d+)\/jobs/u)[1];
    if (!jobs[id]) throw new Error("boom");
    return JSON.stringify(jobs[id]);
  };
  const [one,two,three,four,five]=readSnapshot({gh:"gh",run}).pulls.map(p=>p.checks);
  assert.deepEqual(one.rerun,["100"]);
  assert.equal(two.state,"failed");
  assert.deepEqual(three,{state:"pending",reviewable:true});
  // 조회는 됐지만 취소된 작업이 없으면 영원히 대기하지 않고 실패로 알린다. 성공 작업이 섞여도 취소 작업이 러너 없음이면 재실행 대상이다.
  assert.equal(four.state,"failed");
  assert.deepEqual(five.rerun,["500"]);
});

const cancelledRaw=(id)=>({data:{repository:{defaultBranchRef:{target:{oid:"m".repeat(40)}},
  open:{nodes:[{number:7,title:"t",url:"u",isDraft:false,isCrossRepository:false,baseRefName:"main",headRefName:"b",headRefOid:HEAD,mergeable:"MERGEABLE",
    createdAt:"2026-12-12T00:00:00Z",updatedAt:"2026-12-12T00:00:00Z",author:{login:"snetdori"},labels:{nodes:[]},comments:{nodes:[]},
    commits:{nodes:[{commit:{oid:HEAD,statusCheckRollup:{contexts:{nodes:[...passed,cancelledRun(id)]}}}}]}}]},merged:{nodes:[]},issues:{nodes:[]},releases:{nodes:[]}}}});

test("a jobs lookup that keeps failing waits two ticks and then fails the check so the PM is woken once",()=>{
  const run=(file,args)=>{ if (args[1]==="graphql") return JSON.stringify(cancelledRaw(555)); throw new Error("boom"); };
  const failures={};
  const check=()=>readSnapshot({gh:"gh",run,failures}).pulls[0].checks;
  for (const n of [1,2]) {
    const c=check();
    assert.deepEqual(c,{state:"pending",reviewable:true});
    assert.equal(failures["555"],n);
  }
  const third=check();
  assert.equal(third.state,"failed");
  assert.ok(third.failed.some(name=>name.includes("실행 정보를 읽지 못함")));
  assert.equal(third.rerun,undefined);
});

test("a successful jobs lookup clears the failure count, and ids no longer seen are dropped",()=>{
  let ok=false;
  const run=(file,args)=>{
    if (args[1]==="graphql") return JSON.stringify(cancelledRaw(555));
    if (!ok) throw new Error("boom");
    return JSON.stringify({jobs:[{conclusion:"cancelled",runner_name:"",steps:[]}]});
  };
  const failures={999:2};
  readSnapshot({gh:"gh",run,failures});
  readSnapshot({gh:"gh",run,failures});
  assert.deepEqual(failures,{555:2});
  ok=true;
  assert.deepEqual(readSnapshot({gh:"gh",run,failures}).pulls[0].checks.rerun,["555"]);
  assert.deepEqual(failures,{});
  ok=false;
  readSnapshot({gh:"gh",run,failures});
  assert.deepEqual(failures,{555:1});
});

test("tick counts jobs lookup failures across ticks, alerts once on the third and saves jobFailures",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const statePath=join(dir,"autopilot.json");
  const run=(file,args)=>{ if (args[1]==="graphql") return JSON.stringify(cancelledRaw(555)); if (args[1]==="user") return "snetdori\n"; if (args[0]==="api" && /\/jobs/u.test(args[1])) throw new Error("boom"); return ""; };
  const go=n=>tick({statePath,side:"windows",now:NOW+n*CHECK_EVERY,run,gh:"gh",publish:()=>({state:"waiting"})});
  const alerts=()=>JSON.parse(readFileSync(statePath,"utf8")).queue.filter(q=>JSON.stringify(q).includes("ci_failed")||JSON.stringify(q).includes("실행 정보를 읽지 못함")).length;
  go(0); go(1);
  assert.equal(alerts(),0);
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).jobFailures["555"],2);
  go(2);
  assert.equal(alerts(),1);
  assert.equal(JSON.parse(readFileSync(statePath,"utf8")).jobFailures["555"],3);
  go(3);
  assert.equal(alerts(),1);
});

test("an alert chat opened by another bot is found although Orca puts the sender's name before its title",()=>{
  const sent=[];
  const run=(cmd,args)=>{
    if (args[0]==="bot") return JSON.stringify({chats:[{id:"pm-alerts",title:`Agent-One BISEO: ${SUBJECT}`,lastActivityAt:1},{id:"other",title:"Agent-One BISEO: 다른 일"}]});
    sent.push(args[2]); return "{}";
  };
  const next=deliverWakes({...initialState(NOW),queue:[{kind:"review",target:7,text:"x"}]},{orca:"orca",botId:"pm",openerId:"sec",run,dir:"/tmp",now:NOW});
  assert.deepEqual(sent,["orca_session_id:pm-alerts"]);
  assert.equal(next.chat,"pm-alerts");
  assert.equal(next.queue.length,0);
});

test("a dev PR merges once the Windows checks pass and it has no conflict, without a review",()=>{
  const windowsOnly=[{__typename:"CheckRun",name:"macos",status:"COMPLETED",conclusion:"SKIPPED"},{__typename:"CheckRun",name:"windows",status:"COMPLETED",conclusion:"SUCCESS"}];
  assert.equal(checkState(windowsOnly.slice(1),{},["windows"]).state,"passed");
  assert.equal(checkState(windowsOnly.slice(1)).state,"pending");
  const devPr=pr({base:"dev",checks:checkState(windowsOnly,{},["windows"])});
  assert.deepEqual(decide(snap({pulls:[devPr]}),state,{side:"windows",now:NOW}).actions,[{type:"merge",target:7,head:HEAD,branch:"work/x",release:false}]);
  // 검사가 진행 중이거나 충돌하면 병합하지 않고, 실패나 충돌은 PM을 한 번 깨운다.
  assert.deepEqual(decide(snap({pulls:[{...devPr,checks:{state:"pending"}}]}),state,{side:"windows",now:NOW}).actions,[]);
  const conflict=decide(snap({pulls:[{...devPr,mergeable:"CONFLICTING"}]}),state,{side:"windows",now:NOW}).actions[0];
  assert.equal(conflict.kind,"conflict");
  assert.match(conflict.text,/최신 dev를 병합/u);
  assert.equal(decide(snap({pulls:[{...devPr,checks:{state:"failed",failed:["windows"]}}]}),state,{side:"windows",now:NOW}).actions[0].kind,"ci_failed");
  // 맡을 때 남기는 댓글은 dev 병합 조건을 알린다.
  const claim=decide(snap({pulls:[devPr]}),initialState(NOW),{side:"windows",now:NOW}).actions[0];
  assert.match(claim.body,/dev에 병합/u);
  // normalize는 base에 맞는 필수 검사로 상태를 정한다.
  const node=base=>({number:7,title:"t",url:"u",isDraft:false,isCrossRepository:false,baseRefName:base,headRefName:"work/x",headRefOid:HEAD,mergeable:"MERGEABLE",
    createdAt:"2026-12-12T05:00:00Z",author:{login:"snetdori"},labels:{nodes:[]},comments:{nodes:[]},commits:{nodes:[{commit:{oid:HEAD,statusCheckRollup:{contexts:{nodes:windowsOnly.slice(1)}}}}]}});
  const raw=base=>({data:{repository:{defaultBranchRef:{target:{oid:"m".repeat(40)}},open:{nodes:[node(base)]},
    merged:{nodes:[{number:3,title:"x",mergedAt:"2026-12-12T05:00:00Z",baseRefName:"dev",author:{login:"snetdori"},labels:{nodes:[]},mergeCommit:{oid:HEAD}}]},issues:{nodes:[]},releases:{nodes:[]}}}});
  assert.equal(normalize(raw("dev")).pulls[0].checks.state,"passed");
  assert.equal(normalize(raw("main")).pulls[0].checks.state,"pending");
  assert.equal(normalize(raw("dev")).merged[0].base,"dev");
});

test("main is brought into dev by fast-forward when dev has nothing new, otherwise by a merge, and a conflict wakes the PM once",()=>{
  const main="m".repeat(40);
  assert.deepEqual(decide(snap({dev:{ahead:0,behind:2}}),state,{side:"windows",now:NOW,me:"snetdori"}).actions,[{type:"sync_dev",main,fastForward:true}]);
  assert.deepEqual(decide(snap({dev:{ahead:3,behind:2}}),state,{side:"windows",now:NOW,me:"snetdori"}).actions,[{type:"sync_dev",main,fastForward:false}]);
  assert.deepEqual(decide(snap({dev:{ahead:3,behind:0}}),state,{side:"windows",now:NOW,me:"snetdori"}).actions,[]);
  // 출시하지 않는 PC는 동기화하지 않는다.
  assert.deepEqual(decide(snap({dev:{ahead:0,behind:2}}),state,{side:"windows",now:NOW,me:"rsk0305"}).actions,[]);
  const calls=[];
  apply({actions:[{type:"sync_dev",main,fastForward:true}]},initialState(NOW),{gh:"gh",run:(f,a)=>{ calls.push(a); return ""; },now:NOW});
  assert.deepEqual(calls[0],["api","-X","PATCH","repos/YoonWoo87/Agent-One/git/refs/heads/dev","-f",`sha=${main}`,"-F","force=false"]);
  calls.length=0;
  apply({actions:[{type:"sync_dev",main,fastForward:false}]},initialState(NOW),{gh:"gh",run:(f,a)=>{ calls.push(a); return ""; },now:NOW});
  assert.deepEqual(calls[0].slice(0,6),["api","-X","POST","repos/YoonWoo87/Agent-One/merges","-f","base=dev"]);
  const conflict=()=>{ const error=new Error("gh: Merge conflict (HTTP 409)"); throw error; };
  const first=apply({actions:[{type:"sync_dev",main,fastForward:false}]},initialState(NOW),{gh:"gh",run:conflict,now:NOW});
  assert.equal(first.state.queue[0].kind,"dev_conflict");
  assert.ok(first.results[0].error);
  // 같은 main에서는 다시 시도하지도 다시 깨우지도 않는다.
  assert.deepEqual(decide(snap({dev:{ahead:3,behind:2}}),first.state,{side:"windows",now:NOW,me:"snetdori"}).actions,[]);
  const other=apply({actions:[{type:"sync_dev",main,fastForward:false}]},initialState(NOW),{gh:"gh",run:()=>{ throw new Error("502"); },now:NOW});
  assert.equal(other.state.queue[0].kind,"dev_sync_failed");
});

test("readSnapshot reads how far dev is from main, and a missing dev branch is null",()=>{
  const raw={data:{repository:{defaultBranchRef:{target:{oid:"m".repeat(40)}},open:{nodes:[]},merged:{nodes:[]},issues:{nodes:[]},releases:{nodes:[]}}}};
  const run=compare=>(file,args)=>{
    if (args[1]==="graphql") return JSON.stringify(raw);
    if (String(args[1]).startsWith("repos/YoonWoo87/Agent-One/compare/main...dev")) return compare();
    return "";
  };
  assert.deepEqual(readSnapshot({gh:"gh",run:run(()=>JSON.stringify({ahead:4,behind:1}))}).dev,{ahead:4,behind:1});
  assert.equal(readSnapshot({gh:"gh",run:run(()=>{ throw new Error("HTTP 404"); })}).dev,null);
});

test("a dev release is cut from dev and a hotfix release from main",()=>{
  for (const from of ["dev","main"]) {
    const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
    const calls=[];
    const run=(file,args)=>{ calls.push([file,...args]); return file==="gh" && args[1]==="create" ? "https://github.com/YoonWoo87/Agent-One/pull/90\n" : ""; };
    const result=prepareRelease({version:"1.1.30",from,changes:[1],urgent:[]},{git:"git",gh:"gh",node:"node",run,dir});
    assert.equal(result.pr,90);
    const applied=apply({actions:[{type:"release_prepare",version:"1.1.30",from,changes:[1],urgent:[]}]},initialState(NOW),{git:"git",gh:"gh",node:"node",run,dir:mkdtempSync(join(tmpdir(),"autopilot-")),now:NOW});
    assert.equal(applied.state.devCutAt,from==="dev" ? NOW : undefined);
    assert.ok(calls.some(c=>c[0]==="git" && c.includes("fetch") && c.at(-1)===from));
    assert.ok(calls.some(c=>c[0]==="git" && c.includes("checkout") && c.at(-1)===`origin/${from}`));
    const create=calls.find(c=>c[0]==="gh" && c[2]==="create");
    assert.equal(create[create.indexOf("--label")+1],from==="dev" ? "auto:release,release:dev" : "auto:release");
    assert.equal(create[create.indexOf("--base")+1],"main");
  }
});

test("a main PR with nothing to release does not hold dev back, and the week counts from when dev first got ahead",()=>{
  const week=7*24*3600_000;
  const releases=[{tag:"agent-one-windows-x64-v1.1.21",draft:false,publishedAt:NOW-30*24*3600_000,commitAt:NOW-30*24*3600_000}];
  const docs={number:1,mergedAt:NOW-15*24*3600_000,base:"main",author:"snetdori",labels:[],commit:"d".repeat(40)};
  const dev={ahead:5,behind:0};
  const before=decideRelease(snap({merged:[docs],dev,releases}),state,{side:"windows",now:NOW})[0];
  assert.equal(before.from,"main");
  // 출시할 변경 기록이 없었으면 그 급한 수정은 다시 세지 않고 dev로 넘어간다.
  const empty=apply({actions:[before]},state,{gh:"gh",git:"git",node:"node",dir:mkdtempSync(join(tmpdir(),"autopilot-")),now:NOW,
    run:(file,args)=>{ if (file==="node") { const error=new Error("x"); error.stderr="변경이 없습니다"; throw error; } return ""; }});
  assert.equal(empty.state.hotfixHandledAt,NOW);
  assert.equal(decideRelease(snap({merged:[docs],dev,releases}),{...empty.state,lastReleaseCheck:0,devPendingSince:NOW-week},{side:"windows",now:NOW+60_000})[0].from,"dev");
  // 보이는 dev 병합이 없어도 dev가 앞서기 시작한 시각부터 일주일을 센다.
  assert.deepEqual(decideRelease(snap({dev,releases}),{...state,devPendingSince:NOW-week+60_000},{side:"windows",now:NOW}),[]);
  assert.equal(decideRelease(snap({dev,releases}),{...state,devPendingSince:NOW-week},{side:"windows",now:NOW})[0].from,"dev");
  // 출시 PR 검수 중 dev에 병합이 생겨 ahead가 0이 되지 않았어도, 다음 묶음은 직전 출시부터 일주일을 기다린다.
  const recent=[{tag:"agent-one-windows-x64-v1.1.22",draft:false,publishedAt:NOW-2*3600_000,commitAt:NOW-2*3600_000}];
  const late=[{number:40,mergedAt:NOW-3600_000,base:"dev",author:"snetdori",labels:[],commit:"d".repeat(40)}];
  assert.deepEqual(decideRelease(snap({merged:late,dev:{ahead:3,behind:0},releases:recent}),{...state,devPendingSince:NOW-9*24*3600_000,devCutAt:NOW-3*3600_000},{side:"windows",now:NOW}),[]);
  // 다른 PC가 만든 묶음 출시도 release:dev 라벨로 알아보고 같은 하한을 쓴다.
  const bundle={number:39,title:"v1.1.22 변경 기록 확정",mergedAt:NOW-2*3600_000,base:"main",author:"snetdori",labels:[LABELS.release,LABELS.dev],commit:"e".repeat(40)};
  for (const side of ["windows","mac"])
    assert.deepEqual(decideRelease(snap({merged:[bundle,...late],dev:{ahead:3,behind:0},releases:[...recent,{...recent[0],tag:"agent-one-macos-arm64-v1.1.22"}]}),{...state,devPendingSince:NOW-9*24*3600_000},{side,now:NOW+TAKEOVER_AFTER}),[]);
  // 급한 수정 출시는 dev 시계를 되돌리지 않는다: 하루 전 급한 수정이 나갔어도 dev가 7일 넘게 기다렸으면 낸다.
  assert.equal(decideRelease(snap({dev:{ahead:3,behind:0},releases:[{...recent[0],publishedAt:NOW-24*3600_000,commitAt:NOW-24*3600_000}]}),
    {...state,devPendingSince:NOW-7*24*3600_000-60_000,devCutAt:NOW-20*24*3600_000},{side:"windows",now:NOW})[0].from,"dev");
  // 다른 브랜치로 병합된 PR은 급한 수정이 아니다.
  assert.deepEqual(decideRelease(snap({merged:[{...docs,base:"feature"}],releases}),state,{side:"windows",now:NOW}),[]);
});

test("tick remembers when dev first got ahead and forgets it once dev is released",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const statePath=join(dir,"autopilot.json");
  const raw={data:{repository:{defaultBranchRef:{target:{oid:"m".repeat(40)}},open:{nodes:[]},merged:{nodes:[]},issues:{nodes:[]},releases:{nodes:[]}}}};
  let compare={ahead:2,behind:0};
  const run=(file,args)=>args[1]==="graphql" ? JSON.stringify(raw) : String(args[1]).includes("/compare/") ? JSON.stringify(compare) : "";
  const go=at=>{ tick({statePath,side:"windows",now:at,run,gh:"gh",me:"snetdori",publish:()=>({state:"waiting"})}); return JSON.parse(readFileSync(statePath,"utf8")); };
  writeFileSync(statePath,JSON.stringify({...initialState(NOW),labels:true}));
  assert.equal(go(NOW).devPendingSince,NOW);
  assert.equal(go(NOW+CHECK_EVERY).devPendingSince,NOW);
  compare={ahead:0,behind:0};
  assert.equal(go(NOW+2*CHECK_EVERY).devPendingSince,undefined);
  // 다른 PC가 낸 묶음 출시가 보이면 그 병합 시각을 저장해, 목록에서 빠진 뒤에도 하한으로 쓴다.
  raw.data.repository.merged.nodes=[{number:39,title:"v1.1.22 변경 기록 확정",mergedAt:new Date(NOW-3600_000).toISOString(),baseRefName:"main",author:{login:"YoonWoo87"},labels:{nodes:[{name:"auto:release"},{name:"release:dev"}]},mergeCommit:{oid:"e".repeat(40)}}];
  assert.equal(go(NOW+3*CHECK_EVERY).devCutAt,NOW-3600_000);
  raw.data.repository.merged.nodes=[];
  assert.equal(go(NOW+4*CHECK_EVERY).devCutAt,NOW-3600_000);
});

test("a sync failure other than a conflict is retried but reported once per main commit",()=>{
  const main="m".repeat(40);
  const denied=()=>{ throw new Error("HTTP 403 protected branch"); };
  const first=apply({actions:[{type:"sync_dev",main,fastForward:true}]},initialState(NOW),{gh:"gh",run:denied,now:NOW});
  assert.equal(first.state.queue[0].kind,"dev_sync_failed");
  assert.deepEqual(decide(snap({dev:{ahead:0,behind:1}}),first.state,{side:"windows",now:NOW,me:"snetdori"}).actions.map(a=>a.type),["sync_dev"]);
  const second=apply({actions:[{type:"sync_dev",main,fastForward:true}]},first.state,{gh:"gh",run:denied,now:NOW+60_000});
  assert.equal(second.state.queue.length,1);
});

test("a PC that made the labels before release:dev existed makes them once more",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const statePath=join(dir,"autopilot.json");
  const raw={data:{repository:{defaultBranchRef:{target:{oid:"m".repeat(40)}},open:{nodes:[]},merged:{nodes:[]},issues:{nodes:[]},releases:{nodes:[]}}}};
  const created=[];
  const run=(file,args)=>{ if (args[0]==="label") created.push(args[2]); return args[1]==="graphql" ? JSON.stringify(raw) : ""; };
  writeFileSync(statePath,JSON.stringify({...initialState(NOW),labels:true}));
  tick({statePath,side:"windows",now:NOW,run,gh:"gh",me:"snetdori",publish:()=>({state:"waiting"})});
  assert.ok(created.includes("release:dev"));
  created.length=0;
  tick({statePath,side:"windows",now:NOW+CHECK_EVERY,run,gh:"gh",me:"snetdori",publish:()=>({state:"waiting"})});
  assert.deepEqual(created,[]);
});

test("a connection that failed before the request was sent is tried again, and nothing else is",()=>{
  let calls=0;
  const failing=(times,message)=>{ calls=0; return ()=>{ calls++; if (calls<=times) throw Object.assign(new Error("failed"),{stderr:message}); return "ok"; }; };
  const attempt=(run,file="gh")=>retryConnect(run,"gh",()=>{})(file,[]);
  assert.equal(attempt(failing(2,"net/http: TLS handshake timeout")),"ok");
  assert.equal(calls,3);
  assert.throws(()=>attempt(failing(3,"net/http: TLS handshake timeout")));
  assert.equal(calls,3);
  // 요청이 이미 닿았을 수 있는 실패와 gh가 아닌 명령은 다시 하지 않는다.
  assert.throws(()=>attempt(failing(1,"HTTP 502")));
  assert.equal(calls,1);
  assert.throws(()=>attempt(failing(1,"TLS handshake timeout"),"orca"));
  assert.equal(calls,1);
});

// 최근 병합 목록은 30개뿐이므로 dev 묶음의 PR 목록은 git 기록에서 채운다.
test("a dev release lists every PR merged into dev, not only the recent ones",()=>{
  const dir=mkdtempSync(join(tmpdir(),"autopilot-"));
  const calls=[];
  const run=(file,args)=>{ calls.push([file,...args]);
    if (args.includes("log")) return "Merge pull request #12 from a/old\nsquashed change (#15)\nplain commit\nMerge pull request #40 from a/new\n";
    return file==="gh" && args[1]==="create" ? "https://github.com/YoonWoo87/Agent-One/pull/90\n" : ""; };
  prepareRelease({version:"1.1.30",from:"dev",changes:[40],urgent:[]},{git:"git",gh:"gh",node:"node",run,dir});
  const create=calls.find(c=>c[0]==="gh" && c[2]==="create");
  assert.match(create[create.indexOf("--body")+1],/^포함한 PR: #12, #15, #40$/mu);
  assert.ok(calls.some(c=>c.includes("origin/main..origin/dev")));
});

test("a bot's own improvement needs a review even on dev, and locked files wait for the owner",()=>{
  const own=(extra={})=>pr({base:"dev",branch:"improve/faster-tests",checks:checkState([{__typename:"CheckRun",name:"windows",status:"COMPLETED",conclusion:"SUCCESS"}],{},["windows"]),...extra});
  const plan=extra=>decide(snap({pulls:[own(extra)]}),state,{side:"windows",now:NOW}).actions[0];
  assert.equal(plan().kind,"review");
  assert.match(plan().text,/dev라도 독립 검수/u);
  assert.equal(plan({comments:[approve]}).type,"merge");
  assert.equal(plan({comments:[approve],locked:true}).kind,"locked_change");
  assert.equal(plan({comments:[approve],locked:true,labels:[LABELS.owner]}).type,"merge");
  // 사람이 올린 다른 dev PR은 그대로 병합한다.
  assert.equal(plan({branch:"fix/x",locked:true}).type,"merge");
});

test("locked files are read from the pull request, and more files than were read count as locked",()=>{
  const read=files=>normalize({data:{repository:{defaultBranchRef:{target:{oid:"m"}},open:{nodes:[{number:1,files,createdAt:"2026-12-12T00:00:00Z",updatedAt:"2026-12-12T00:00:00Z",comments:{nodes:[]},labels:{nodes:[]},headRefOid:HEAD,commits:{nodes:[{commit:{oid:HEAD}}]}}]},merged:{nodes:[]},issues:{nodes:[]},releases:{nodes:[]}}}}).pulls[0].locked;
  const paths=(...list)=>({totalCount:list.length,nodes:list.map(path=>({path}))});
  assert.equal(read(paths("packages/runtime/assignments.mjs","profiles/roles/software_pm/SOUL.template.md")),false);
  for (const path of ["profiles/roles/secretary/SOUL.template.md","packages/core/assessment.mts","packages/runtime/improvement-cycle.mjs"]) assert.equal(read(paths(path)),true);
  assert.equal(read({totalCount:101,nodes:[]}),true);
});
