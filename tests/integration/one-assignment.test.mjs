// 한 Item의 추가 구현 배정이 까닭(followUp) 없이 나가지 않는지 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFormalWorkflowFixture } from "./formal-workflow-fixture.mjs";

async function setup(directory) {
  const fixture=createFormalWorkflowFixture(directory,"synthetic one assignment");
  const runtime=fixture.open(fixture.origin);
  const run=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"fixture-one",revision:1,objective:"Fix a synthetic marker",requiredTestIds:["marker"]};
  await run("register_chat_goal",{...goal,chatId:fixture.origin,itemNumber:fixture.item.number,projectRef:"Synthetic QA"});
  await run("submit",{...goal,files:[{path:"result.txt",base64:Buffer.from("missing").toString("base64")}]});
  const job=(id,role="software_pm",extra={})=>({...fixture.job(goal,role,id),separateChat:true,...extra});
  const finish=async(id,disposition="ready")=>{ fixture.reply(id,{},undefined,disposition); await run("collect_role",job(id)); };
  const assign=(id,role,extra)=>run("assign_role",job(id,role,extra));
  return {fixture,runtime,run,job,finish,assign,[Symbol.dispose]:()=>runtime.close()};
}

test("a second implementation assignment on one Item needs a reason",async()=>{
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-one-assignment-"));
  using f=await setup(directory.path);
  assert.equal((await f.assign("first")).state,"sent");
  const unreplied=await f.assign("second");
  assert.deepEqual([unreplied.state,unreplied.reason,unreplied.earlier,unreplied.assignmentId],["rejected","one_assignment_per_fix",["first"],"second"]);
  assert.match(unreplied.next,/collect_role[\s\S]*reassign_role[\s\S]*supersedes[\s\S]*owner_added/u);
  for (const reason of ["failed","after_deploy"])
    assert.equal((await f.assign("second","software_pm",{continueFrom:"first",followUp:{reason,what:"too early"}})).reason,"one_assignment_per_fix",reason);
  assert.notEqual((await f.assign("first")).state,"rejected");
  assert.equal((await f.assign("screen","ui_ux_pm")).reason,"one_assignment_per_fix");
  assert.notEqual((await f.assign("audit","audit_pm")).state,"rejected");

  await f.finish("first");
  for (const followUp of [undefined,{reason:"review",what:"check again"},{reason:"failed",what:" "},{reason:"failed",what:"x".repeat(301)},
    {reason:"after_deploy",what:"confirm the marker"}])
    assert.equal((await f.assign("repair","software_pm",{followUp})).reason,"one_assignment_per_fix",JSON.stringify(followUp));
  assert.equal((await f.assign("repair","software_pm",{followUp:{reason:"failed",what:"the marker test failed"}})).state,"sent");
  assert.notEqual((await f.assign("repair")).state,"rejected");

  await f.finish("repair");
  const check={continueFrom:"repair",followUp:{reason:"after_deploy",what:"confirm the marker"}};
  assert.equal((await f.assign("check","software_pm",check)).state,"sent");
  await f.finish("check");
  assert.equal((await f.assign("check-again","software_pm",{...check,continueFrom:"check"})).reason,"one_assignment_per_fix");
  assert.equal((await f.assign("rollback","software_pm",{followUp:{reason:"failed",what:"the release was rolled back"}})).state,"sent");
  await f.finish("rollback");
  assert.equal((await f.assign("check-again","software_pm",{...check,continueFrom:"rollback"})).state,"sent");
});

test("only the latest implementation assignment decides, and a person's new request may go while it runs",async()=>{
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-one-latest-"));
  using f=await setup(directory.path);
  await f.assign("first");
  assert.equal((await f.assign("asked","software_pm",{followUp:{reason:"owner_added",what:"the person asked for a second marker"}})).state,"sent");
  await f.finish("first");
  await f.finish("asked","needs_owner");
  assert.equal((await f.assign("third")).state,"sent");
});

test("a blocked reply alone does not hold the next assignment",async()=>{
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-one-blocked-"));
  using f=await setup(directory.path);
  await f.assign("first");
  await f.finish("first","blocked");
  assert.equal((await f.assign("second")).state,"sent");
  assert.deepEqual((await f.assign("third")).earlier,["second"]);
});
