import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createFormalWorkflowFixture } from "./fixture.mjs";

const [oldRootArg, newRootArg, oldCommit, newCommit] = process.argv.slice(2);
assert.ok(oldRootArg && newRootArg && oldCommit && newCommit && process.argv.length===6,
  "Usage: node installed-upgrade.mjs <absolute old payload> <absolute new payload> <old full commit> <new full commit>");
assert.ok(/^[a-f0-9]{40}$/u.test(oldCommit) && /^[a-f0-9]{40}$/u.test(newCommit));
assert.notEqual(oldCommit,newCommit);

const environment={darwin:"macos-native",win32:"windows-native"}[process.platform];
assert.ok(environment,"Run on a native macOS or Windows test host");

const hash=bytes=>createHash("sha256").update(bytes).digest("hex");

function verifyPayload(rootArg,commit) {
  assert.ok(isAbsolute(rootArg),"Use an absolute installed payload directory");
  const root=realpathSync(rootArg);
  const windows=process.platform==="win32";
  const manifestPath=join(root,windows?"windows-release.json":"manifest.json");
  assert.ok(existsSync(manifestPath),"Point to the installed release payload directory");
  const manifestBytes=readFileSync(manifestPath);
  const manifest=JSON.parse(manifestBytes);
  assert.equal(windows?manifest.handoff.coreCommit:manifest.commit,commit);
  assert.equal(windows?manifest.handoff.os:manifest.platform,windows?"windows":"darwin");
  assert.equal(windows?manifest.handoff.architecture:manifest.arch,process.arch);
  for (const {path,sha256,size} of manifest.files) {
    assert.ok(typeof path==="string" && !isAbsolute(path) && !/[\\:]/u.test(path)
      && path.split("/").every(segment=>segment && segment!=="." && segment!==".."),"Unsafe payload manifest path");
    const file=realpathSync(join(root,path));
    assert.equal(relative(root,file).replaceAll("\\","/"),path,"Manifest path escapes its payload");
    const bytes=readFileSync(file);
    assert.equal(hash(bytes),sha256,"Installed payload differs: "+path);
    if (size!==undefined) assert.equal(bytes.byteLength,size,"Installed payload size differs: "+path);
  }
  const load=path=>import(pathToFileURL(join(root,path)).href);
  return {load,manifestSha256:hash(manifestBytes)};
}

const oldPayload=verifyPayload(oldRootArg,oldCommit);
const newPayload=verifyPayload(newRootArg,newCommit);
const [{openRuntime:originalRuntime},{openRuntime:candidateRuntime},{sha256},{createFilesystemArchivePort}]
  =await Promise.all([oldPayload.load("packages/runtime/runtime.mjs"),newPayload.load("packages/runtime/runtime.mjs"),
    newPayload.load("contracts/archive-v1.mts"),newPayload.load("packages/library/filesystem-archive.mts")]);
const deps={originalRuntime,candidateRuntime,sha256,createFilesystemArchivePort,environment};

const baseline={goalId:"synthetic-doc-goal",revision:1,objective:"Verify the synthetic document",requiredTestIds:["contents"]};
const files=text=>[{path:"output.txt",base64:Buffer.from(text).toString("base64")}];
const observation=(candidate,id,pass,ot=false)=>({...candidate,id,testId:ot?"ot:contents":"contents",sourceRef:"output.txt",
  observed:pass?"ready":"initial",expected:"ready",verdict:pass?"PASS":"FAIL"});
const producer=runtime=>(action,args)=>runtime.execute("producer",action,args);
const finish=(produce,candidate)=>produce("finish",{...candidate,unresolved:0});

async function register(produce,fixture) {
  await produce("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
    goals:[{goalId:baseline.goalId,projectRef:"Synthetic documents",pmRole:"software_pm"}]});
  await produce("register_chat_goal",{...baseline,chatId:fixture.origin});
  const first=await produce("submit",{...baseline,files:files("initial")});
  assert.ok(first.candidate,"Initial synthetic archive did not complete: "+JSON.stringify(first));
  const a=first.candidate;
  const second=await produce("replace_candidate",{...baseline,previousCandidateSha256:a.candidateSha256,files:files("ready")});
  assert.ok(second.candidate,"Synthetic replacement archive did not complete: "+JSON.stringify(second));
  const b=second.candidate;
  assert.notEqual(a.candidateSha256,b.candidateSha256);
  await produce("evidence",observation(b,"producer-pass",true));
  return {a,b};
}

async function obtainCurrentOt(produce,fixture,candidate,version) {
  const job=fixture.job(baseline,"ot","ot-for-b");
  await produce("assign_role",job);
  const {id,spec}=fixture.handoff(job.assignmentId);
  assert.equal(spec.otManifest.candidateSha256,candidate.candidateSha256);
  const evaluator=fixture.open(id,version);
  try {
    const result=await evaluator.execute("evaluator","inspect",{...candidate,file:"output.txt"});
    assert.equal(Buffer.from(result.base64,"base64").toString(),"ready");
    await evaluator.execute("evaluator","evidence",observation(candidate,"independent-pass",true,true));
    await evaluator.execute("evaluator","ot",{...candidate,evidenceIds:["independent-pass"],verdict:"PASS"});
  } finally {
    evaluator.close();
  }
  fixture.reply(job.assignmentId,{candidate_id:candidate.candidateSha256,verdict:"PASS",evidence_refs:["independent-pass"]});
  assert.equal((await produce("collect_role",job)).outputReview.state,"present");
  return job.assignmentId;
}

function nativeTask(fixture,job) {
  const task=fixture.tasks.find(task=>JSON.parse(task.spec).assignment===job.assignmentId);
  assert.ok(task);
  return task;
}

function history(directory,job) {
  using db=new DatabaseSync(join(directory,"runtime.sqlite"),{readOnly:true});
  const assignment=db.prepare("SELECT reply,native_task,task_settled FROM runtime_assignment WHERE assignment=?").get(job.assignmentId);
  const item=db.prepare("SELECT assigned,collected,details FROM runtime_item_repair WHERE assignment=?").get(job.assignmentId);
  return {assignment,item};
}

async function verifyHistoricalUpgrade(root) {
  const fixture=createFormalWorkflowFixture(root,"historical-upgrade",deps);
  const old=fixture.open(fixture.origin,"original");
  const oldProducer=producer(old);
  let b,pm,supplemental, accepted, acceptedStatus, originalHistory, originalTask;
  try {
    const submitted=await register(oldProducer,fixture);
    const a=submitted.a;
    b=submitted.b;
    pm=fixture.job(baseline,"software_pm","aaa-pm-for-b");
    await oldProducer("assign_role",pm);
    fixture.reply(pm.assignmentId,{candidate_id:a.candidateSha256});
    assert.equal((await oldProducer("collect_role",pm)).outputReview.state,"present");

    const repair=await oldProducer("advance_item",{
      itemNumber:fixture.item.number,expectedVersion:fixture.item.version,wakeId:"",nextActions:[],
      attempts:["An additional PM review was requested for the synthetic document"],
      missing:"Secondary review remains pending",prerequisite:"Review the exact synthetic document",
      remediation:{goalId:baseline.goalId,revision:baseline.revision,role:"software_pm",skill:"tdd",instructions:"Provide secondary review"}
    });
    assert.equal(repair.state,"repair_assigned",JSON.stringify(repair));
    supplemental=fixture.job(baseline,"software_pm",repair.assignmentId);
    fixture.reply(supplemental.assignmentId,{candidate_id:a.candidateSha256});
    fixture.interruptTaskUpdate("after");
    const collection=await oldProducer("collect_role",supplemental);
    assert.equal(collection.outputReview.state,"present");
    assert.equal(collection.taskSettled,false);
    originalHistory=history(root,supplemental);
    assert.equal(originalHistory.assignment.task_settled,0);
    assert.equal(JSON.parse(originalHistory.item.details).reviewFailure,null);
    originalTask=structuredClone(nativeTask(fixture,supplemental));
    assert.equal(originalTask.status,"completed");

    const ot=await obtainCurrentOt(oldProducer,fixture,b,"original");
    const initial=await finish(oldProducer,b);
    assert.equal(initial.decision.state,"accepted");
    fixture.confirmReport(initial.report.chatReply);
    accepted=await finish(oldProducer,b);
    assert.equal(accepted.report.delivery,"verified");
    assert.equal(accepted.formalProof.pm.assignmentId,pm.assignmentId);
    assert.equal(accepted.formalProof.ot.assignmentId,ot);
    acceptedStatus=(await oldProducer("goal_status",baseline)).officialReport;
    assert.ok(acceptedStatus.receipt);
  } finally {
    old.close();
  }

  const upgraded=fixture.open(fixture.origin,"candidate");
  const upgradedProducer=producer(upgraded);
  try {
    const reread=await finish(upgradedProducer,b);
    assert.deepEqual(reread.decision,accepted.decision);
    assert.deepEqual(reread.formalProof,accepted.formalProof);
    assert.deepEqual(reread.report,accepted.report);
    assert.deepEqual((await upgradedProducer("goal_status",baseline)).officialReport,acceptedStatus);
    assert.equal((await upgradedProducer("collect_role",pm)).outputReview.state,"present");
    fixture.taskListUnavailable(true);
    assert.equal((await upgradedProducer("collect_role",supplemental)).state,"unknown");
    assert.deepEqual(history(root,supplemental),originalHistory);
    fixture.taskListUnavailable(false);
    const historical=await upgradedProducer("collect_role",supplemental);
    assert.equal(historical.outputReview.state,"present");
    assert.equal(historical.taskSettled,true);
    assert.deepEqual(history(root,supplemental),originalHistory);
    assert.deepEqual(nativeTask(fixture,supplemental),originalTask);
    console.log("PASS: Previous installed runtime wrote acceptance, formal proof, verified report and Item repair to SQLite. New installed runtime reopened and preserved them during normal, uncertain and recovered reads.");
  } finally {
    upgraded.close();
  }
}

async function verifyCurrentGuard(root) {
  const fixture=createFormalWorkflowFixture(root,"current-guard",deps);
  const runtime=fixture.open(fixture.origin,"candidate");
  const produce=producer(runtime);
  try {
    const {a,b}=await register(produce,fixture);
    const pm=fixture.job(baseline,"software_pm","pm-for-b");
    await produce("assign_role",pm);
    assert.equal(fixture.handoff(pm.assignmentId).spec.anchor,b.candidateSha256);
    fixture.reply(pm.assignmentId,{candidate_id:a.candidateSha256});
    assert.equal((await produce("collect_role",pm)).outputReview.state,"blocked");
    const ot=await obtainCurrentOt(produce,fixture,b,"candidate");
    assert.equal((await finish(produce,b)).reason,"role-outputs");
    assert.equal((await produce("goal_status",baseline)).officialReport,null);
    const correction={...fixture.job(baseline,"software_pm","corrected-pm"),supersedes:pm.assignmentId};
    await produce("reassign_role",correction);
    fixture.reply(correction.assignmentId,{candidate_id:b.candidateSha256});
    assert.equal((await produce("collect_role",correction)).outputReview.state,"present");
    const accepted=await finish(produce,b);
    assert.equal(accepted.decision.state,"accepted");
    assert.equal(accepted.formalProof.pm.assignmentId,correction.assignmentId);
    assert.equal(accepted.formalProof.ot.assignmentId,ot);
    assert.notEqual(accepted.formalProof.pm.botId,accepted.formalProof.ot.botId);
    fixture.confirmReport(accepted.report.chatReply);
    assert.equal((await finish(produce,b)).report.delivery,"verified");
    assert.equal((await produce("collect_role",pm)).state,"stale");
    assert.equal(nativeTask(fixture,pm).status,"blocked");
    console.log("PASS: New installed runtime blocked stale PM A even with independent OT B, then formally accepted and verified reporting after the PM was corrected to B.");
  } finally {
    runtime.close();
  }
}

console.log(JSON.stringify({environment,oldCommit,newCommit,oldManifestSha256:oldPayload.manifestSha256,newManifestSha256:newPayload.manifestSha256}));
using historical=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"aoh-"));
using current=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"aoc-"));
await verifyHistoricalUpgrade(historical.path);
await verifyCurrentGuard(current.path);
