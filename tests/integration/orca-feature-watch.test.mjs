// 설치된 Orca에 기다리던 기능이 생기면 이슈를 한 번만 여는지 확인한다.
import assert from "node:assert/strict";
import test from "node:test";
import { AWAITED_ORCA_FEATURES, detectFeatures, featureIssue, openFeatureIssues } from "../../packages/runtime/orca-feature-watch.mjs";

const feature=AWAITED_ORCA_FEATURES.find(item=>item.id==="inbox-thread-filter");
const helpRun=help=>(file,args)=>{
  if (file==="orca") {
    assert.deepEqual(args,[...feature.help,"--help"]);
    return help;
  }
  throw Error("unexpected "+file);
};

test("an awaited Orca option is detected only when the installed help shows it",()=>{
  const today="orca orchestration inbox\nOptions: --terminal --run --limit --full --json --environment";
  assert.deepEqual(detectFeatures({run:helpRun(today),orca:"orca"}),[]);
  assert.deepEqual(detectFeatures({run:helpRun(today+" --thread-id"),orca:"orca"}).map(item=>item.id),[feature.id]);
  // 도움말을 읽지 못하면 생기지 않은 것으로 본다.
  assert.deepEqual(detectFeatures({run:()=>{ throw Error("no orca"); },orca:"orca"}),[]);
});

test("the issue is opened once and an existing issue from the other PC is respected",()=>{
  const created=[];
  const run=(file,args)=>{
    if (file==="orca") return "orca orchestration inbox\nOptions: --thread <id>";
    if (file==="gh") { created.push(args); return "https://github.com/YoonWoo87/Agent-One/issues/300"; }
    throw Error("unexpected "+file);
  };
  const first=openFeatureIssues({run,gh:"gh",repo:"YoonWoo87/Agent-One",orca:"orca",state:{},issues:[],now:5});
  assert.equal(created.length,1);
  assert.equal(created[0][0],"issue");
  assert.ok(created[0].includes(featureIssue(feature).title));
  assert.equal(first.state.orcaFeatures[feature.id],5);
  openFeatureIssues({run,gh:"gh",repo:"YoonWoo87/Agent-One",orca:"orca",state:first.state,issues:[],now:6});
  assert.equal(created.length,1);
  const other=openFeatureIssues({run,gh:"gh",repo:"YoonWoo87/Agent-One",orca:"orca",state:{},
    issues:[{number:300,body:featureIssue(feature).body}],now:7});
  assert.equal(created.length,1);
  assert.equal(other.state.orcaFeatures[feature.id],7);
});

test("a failed issue creation is retried on the next check",()=>{
  let fail=true;
  const run=(file)=>{
    if (file==="orca") return "--thread";
    if (fail) { fail=false; throw Error("network"); }
    return "ok";
  };
  const first=openFeatureIssues({run,gh:"gh",repo:"r",orca:"orca",state:{},issues:[],now:1});
  assert.equal(first.results[0].error,"network");
  assert.equal(first.state.orcaFeatures[feature.id],undefined);
  const second=openFeatureIssues({run,gh:"gh",repo:"r",orca:"orca",state:first.state,issues:[],now:2});
  assert.equal(second.results[0].ok,true);
});

test("only the awaited option names match, not longer options that start with them",()=>{
  for (const other of ["--request-timeout","--threads","--reply-to-all"])
    assert.deepEqual(detectFeatures({run:helpRun("Options: --run "+other+" <n>"),orca:"orca"}),[],other);
  for (const wanted of ["--thread","--thread-id","--request","--request-id","--reply-to"])
    assert.equal(detectFeatures({run:helpRun("Options: --run "+wanted+" <id>"),orca:"orca"}).length,1,wanted);
});

test("the help command is read with a short time limit",()=>{
  const seen=[];
  detectFeatures({run:(file,args,options)=>{ seen.push(options); return ""; },orca:"orca"});
  assert.equal(seen.length,1);
  assert.ok(seen[0]?.timeout>0 && seen[0].timeout<=60_000);
});
