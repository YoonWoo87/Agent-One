// 여행 129번처럼 완료 기준에 없는 일과 같은 단계의 반복 수정이 배정되지 않는지 확인한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {createFormalWorkflowFixture} from "./formal-workflow-fixture.mjs";

async function open(t) {
  const directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"assignment-purpose-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic purpose");
  const runtime=fixture.open(fixture.origin);
  t.after(()=>{runtime.close(); directory.remove();});
  const call=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"travel-release",revision:1,objective:"Release the travel features",
    requiredTestIds:["features-work-in-production","ot:reopen"]};
  await call("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
    goals:[{goalId:goal.goalId,projectRef:"Travel",pmRole:"software_pm"}]});
  await call("register_chat_goal",{...goal,chatId:fixture.origin});
  const repair=(missing,extra)=>{
    const {assignmentId,...remediation}=fixture.job(goal,"software_pm");
    return call("advance_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,nextActions:[],wakeId:"",
      attempts:["Checked the failure"],missing,prerequisite:"A verified result",remediation:{...remediation,...extra}});
  };
  const finish=async id=>{
    const {goalId,revision}=goal;
    fixture.reply(id,{},undefined,"blocked");
    await call("collect_role",{goalId,revision,assignmentId:id});
  };
  return {fixture,call,goal,repair,finish};
}

test("work that serves no completion criterion is refused before any handoff",async t=>{
  const {fixture,call,goal,repair}=await open(t);
  const job={...fixture.job(goal,"software_pm","browser-trial"),instructions:"Build a signed NAS browser trial controller"};
  await assert.rejects(call("assign_role",{...job,criteria:undefined}),/requiredTestIds the work serves: features-work-in-production/);
  await assert.rejects(call("assign_role",{...job,criteria:[]}),/separate Item/);
  await assert.rejects(call("assign_role",{...job,criteria:["signed-nas-trial"]}),/owner-approved goal revision/);
  const refused=await repair("The NAS browser trial is not registered",{criteria:["signed-nas-trial"]});
  assert.equal(refused.reason,"repair_purpose_unverified");
  assert.match(refused.detail,/separate Item/);
  assert.equal(fixture.tasks.length,0);
});

test("the specialist receives the criteria and the rule against added prerequisites; OT needs no criteria",async t=>{
  const {fixture,call,goal}=await open(t);
  const pm=fixture.job(goal,"software_pm");
  await call("assign_role",pm);
  const {spec}=fixture.handoff(pm.assignmentId);
  assert.deepEqual(spec.criteria,["features-work-in-production"]);
  assert.match(spec.scopeRule,/Do not add tests, environments/);
  fixture.reply(pm.assignmentId,{},undefined,"blocked");
  await call("collect_role",pm);
  await call("reassign_role",{...pm,criteria:undefined,assignmentId:"pm-next",supersedes:pm.assignmentId});
  assert.deepEqual(fixture.handoff("pm-next").spec.criteria,["features-work-in-production"]);
  await call("assign_role",{...fixture.job(goal,"ot"),criteria:undefined});
  assert.equal(fixture.handoff("ot").spec.criteria,undefined);
});

test("a third repair of the same criterion needs a new judgment about the failing step",async t=>{
  const {fixture,call,goal,repair,finish}=await open(t);
  const first=await repair("Deployment stopped once");
  assert.equal(first.state,"repair_assigned");
  await finish(first.assignmentId);
  const follow=(id,supersedes)=>({...fixture.job(goal,"software_pm",id),supersedes,separateChat:true});
  assert.equal((await call("reassign_role",follow("second",first.assignmentId))).state,"sent");
  await finish("second");
  const refused=await repair("Deployment stopped again");
  assert.equal(refused.reason,"repair_purpose_unverified");
  assert.match(refused.detail,/whether the failing step is required at all/);
  const next=follow("third","second");
  await assert.rejects(call("reassign_role",next),/2 repairs already targeted features-work-in-production/);
  assert.equal(fixture.tasks.length,2);
  const reassessment="The owner asked for the release. Two repairs changed the trial tool; database permissions were the cause.";
  assert.equal((await call("reassign_role",{...next,reassessment})).state,"sent");
  assert.equal(fixture.handoff("third").spec.reassessment,reassessment);
  await finish("third");
  await assert.rejects(call("reassign_role",{...follow("fourth","third"),reassessment}),/3 repairs already targeted/);
  assert.equal(fixture.tasks.length,3);
});

test("a pass starts a new repair count and a failure outside the required tests stays with its rework",async t=>{
  const {fixture,call,goal,finish}=await open(t);
  const testId=goal.requiredTestIds[0];
  const evidence=(candidate,id,fields)=>call("evidence",{...candidate,id,testId,sourceRef:"result.txt",expected:"works",observed:"works",verdict:"PASS",...fields});
  const files=text=>[{path:"result.txt",base64:Buffer.from(text).toString("base64")}];
  let {candidate}=await call("submit",{...goal,files:files("0")});
  let previous="review-0";
  await call("assign_role",fixture.job(goal,"software_pm",previous));
  await finish(previous);
  for (const n of [1,2,3,4]) {
    await evidence(candidate,"pass-"+n,{});
    ({candidate}=await call("replace_candidate",{...goal,previousCandidateSha256:candidate.candidateSha256,files:files(String(n))}));
    const next={...fixture.job(goal,"software_pm","review-"+n),supersedes:previous,separateChat:true};
    assert.equal((await call("reassign_role",next)).state,"sent");
    await finish(previous=next.assignmentId);
  }
  await evidence(candidate,"outside",{testId:"reviewer-scenario",observed:"broken",verdict:"FAIL"});
  const rework={...fixture.job(goal,"software_pm","rework"),criteria:undefined,supersedes:previous,separateChat:true,
    candidateSha256:candidate.candidateSha256,evidenceId:"outside"};
  assert.equal((await call("assign_rework",rework)).state,"sent");
  assert.deepEqual(fixture.handoff("rework").spec.criteria,["reviewer-scenario"]);
  await finish("rework");
  assert.equal((await call("reassign_role",{...fixture.job(goal,"software_pm","rework-next"),criteria:undefined,supersedes:"rework",separateChat:true})).state,"sent");
  assert.deepEqual(fixture.handoff("rework-next").spec.criteria,["reviewer-scenario"]);
});
