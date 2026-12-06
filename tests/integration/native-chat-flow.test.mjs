// 인증된 Orca 채팅의 Run 배정과 원래 대화에서 확인한 보고를 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

test("uses authenticated chat ownership, accepts correlated native replies, and verifies one assistant report", async () => {
  using scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-chat-"));
  const chat = "native-secretary-chat";
  const roleChat = "native-software-chat";
  const skill = Buffer.from("Release review fixture");
  const skillPath = join(scratch.path, "SKILL.md");
  writeFileSync(skillPath, skill);
  const profile = {ownerId:"owner",roleId:"software_pm",botId:"native-software-bot",provider:"codex",model:"default",
    effort:"default",displayName:"Software PM",memoryRef:"fixture",permissionRef:"fixture",projectRevision:"fixture",
    skills:{tdd:{path:skillPath,sha256:sha256(skill)}}};
  const run = {id:"run_native",objective:"Agent-One project"};
  let title, body, finalText, reply, showRoleReply = false, chatMessageRole = "user";
  let runCreates = 0, sendCount = 0;
  const config = {ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",
    origin:"https://example.invalid",report:{runId:"run_terminal",senderHandle:"term_legacy"},
    roleProfiles:[profile,{...profile,roleId:"secretary",botId:"native-secretary-bot"}]};
  const archive = createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:scratch.path},"owner");
  const rt = openRuntime(config,scratch.path,{archive,environment:"windows-native",nativeSession:chat,callOrca:async(args,bytes)=>{
    const arg = name => args[args.indexOf(name)+1];
    if (args[1] === "run-current") return {ok:true,result:{run:null}};
    if (args[1] === "run-create") { runCreates++; return {ok:true,result:{run}}; }
    if (args[1] === "task-create" || args[1] === "task-update" || args[1] === "send") {
      assert.equal(args.includes("--from"), false);
      assert.equal(arg("--run"), run.id);
    }
    if (args[1] === "task-create" || args[1] === "task-update") return {ok:true,result:{task:{
      id:"task_native",run_id:run.id,status:args[1] === "task-create"?"ready":arg("--status")
    }}};
    if (args[1] === "send") {
      sendCount++; title = arg("--subject"); body = Buffer.from(bytes).toString();
      reply = JSON.stringify(Object.fromEntries(JSON.parse(body).profile.lock.requiredOutputs.map(key=>[key, "Observed release evidence"])));
      return {ok:true,result:{messageId:"msg_original"}};
    }
    if (args[1] === "chats") return {ok:true,result:{chats:arg("--bot") === "native-secretary-bot" ?
      [{id:chat}] : [{id:roleChat,title}]}};
    if (args[1] === "inbox") return {ok:true,result:{messages:showRoleReply ? [
      {run_id:run.id,from_handle:"orca_session_id:unrelated-chat",to_handle:"run:"+run.id,type:"status",body:reply,
        thread_id:"msg_original",payload:{requestId:"msg_original",botAnswer:{}}},
      {run_id:run.id,from_handle:"orca_session_id:"+roleChat,to_handle:"orca_session_id:"+chat,type:"status",body:reply,
        thread_id:"msg_original",payload:'{"requestId":"msg_original","botAnswer":{}}'},
    ] : []}};
    if (args[1] === "read") {
      const entries = args.includes("orca_session_id:"+roleChat) ?
        [{kind:"message",role:"assistant",text:"An older turn"},
          {kind:"message",role:"user",text:title+"\n"+body}] :
        finalText ? [{kind:"message",role:chatMessageRole,text:finalText}] : [];
      return {ok:true,result:{state:"done",entries}};
    }
    throw new Error("Unexpected Orca request");
  }});
  const producer = (name,args) => rt.execute("producer",name,args);
  const evaluator = (name,args) => rt.execute("evaluator",name,args);
  try {
    const goal = {goalId:"release-check",revision:1,objective:"Verify the published release",requiredTestIds:["signature"]};
    await assert.rejects(producer("register_chat_goal",{...goal,chatId:"wrong-native-chat"}),/current authenticated/);
    await producer("register_chat_goal",{...goal,chatId:chat});
    const job = {goalId:goal.goalId,revision:1,assignmentId:"verify",role:"software_pm",skill:"tdd",
      instructions:"Read the release.\nRecord verifiable results."};
    assert.equal((await producer("assign_role",job)).state,"blocked_no_wake");
    assert.equal((await producer("wait_role",job)).state,"blocked_no_wake");
    showRoleReply = true;
    const assigned = await producer("collect_role",job);
    assert.equal(assigned.outputReview.state,"present");
    assert.equal(assigned.taskSettled,true);
    const files = [
      {path:"images/portfolio-demo.png",base64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwbX7xHwAFMQKguPiGAgAAAABJRU5ErkJggg=="},
      {path:"자료/검토 (초안) [2]_&.txt",base64:"b2s="},
    ];
    const {candidate,links} = await producer("submit",{...goal,files});
    const result = { ...candidate,expected:"verified",observed:"verified",sourceRef:files[0].path,verdict:"PASS" };
    await producer("evidence",{...result,id:"primary",testId:"signature"});
    await evaluator("evidence",{...result,id:"independent",testId:"ot:signature"});
    await evaluator("ot",{...candidate,verdict:"PASS",evidenceIds:["independent"]});
    const finish = () => producer("finish",{...candidate,unresolved:0});
    const initial = await Promise.all([finish(), finish()]);
    const offered = initial.filter(({report})=>report.chatReply);
    assert.equal(offered.length,1);
    const [first] = offered;
    assert.equal(first.decision.state,"accepted");
    assert.equal(first.report.delivery,"unknown");
    finalText = first.report.chatReply;
    assert.equal(finalText, [
      `Agent-One 공식 수락 ${first.decision.acceptanceRef}`,
      goal.objective,
      `후보 ${candidate.candidateSha256}`,
      "",
      `[portfolio-demo.png](<${links[0]}>)`,
      "",
      `[검토 (초안) \\[2\\]\\_&amp;.txt](<${links[1]}>)`,
    ].join("\n"));
    assert.deepEqual(first.links, links);
    const viewer = rt.viewer(async () => ({ownerId:"owner", projectId:"project", principalId:"secretary"}));
    for (const [index, link] of links.entries()) {
      assert.equal(new URL(link).searchParams.get("file"), files[index].path);
      const original = await viewer(new Request(link));
      assert.equal(original.status, 200);
      assert.equal(Buffer.from(await original.arrayBuffer()).toString("base64"), files[index].base64);
    }
    const unconfirmed = (await finish()).report;
    assert.equal(unconfirmed.delivery,"unknown");
    assert.equal(unconfirmed.chatReply,undefined);
    chatMessageRole = "assistant";
    const receipt = (await finish()).report;
    assert.equal(receipt.delivery,"verified");
    assert.equal(receipt.receiptRef,"chat:native-secretary-chat:"+sha256(Buffer.from(finalText)));
    assert.equal((await finish()).report.receiptRef,receipt.receiptRef);
    assert.equal(runCreates,1);
    assert.equal(sendCount,1);
  } finally { rt.close(); }
});
