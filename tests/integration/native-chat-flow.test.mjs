// 인증된 Orca 채팅의 Run 배정과 원래 대화에서 확인한 보고를 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

test("recovers an unclaimed report-Run row only after original receipt checks in its authenticated chat", async () => {
  using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-route-"));
  const path=join(scratch.path,"skill.md"), bytes=Buffer.from("synthetic review");
  writeFileSync(path,bytes);
  const chat="native-secretary-chat", sender="orca_session_id:"+chat;
  let coordinator=sender, createCount=0, sendCount=0, foundTasks=[], foundMail=[], available=true;
  const profile={ownerId:"owner",roleId:"software_pm",botId:"native-software-bot",provider:"codex",model:"default",
    effort:"default",displayName:"Software PM",memoryRef:"fixture",permissionRef:"fixture",projectRevision:"fixture",
    skills:{tdd:{path,sha256:sha256(bytes)}}};
  const config={ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",
    origin:"https://example.invalid",report:{runId:"run_reports",senderHandle:"term_reports"},
    roleProfiles:[profile,{...profile,roleId:"secretary",botId:"native-secretary-bot"}]};
  const archive=createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:scratch.path},"owner");
  const callOrca=async args=>{
    const run=args[args.indexOf("--run")+1];
    switch(args[1]){
      case "run-current":return {ok:true,result:{run:{id:"run_item",objective:"Original Item objective",coordinator_handle:coordinator}}};
      case "chats":return {ok:true,result:{chats:[{id:args.includes(profile.botId) ? "old-role-chat" : chat}]}};
      case "task-create":
        assert.equal(run,"run_item"); assert.equal(args.includes("--from"),false);
        return ++createCount===1 ? {ok:false} : {ok:true,result:{task:{id:"task_new",run_id:run}}};
      case "task-list":return {ok:available,result:{tasks:run==="run_reports" ? foundTasks : []}};
      case "inbox":return {ok:true,result:{messages:run==="run_reports" ? foundMail : []}};
      case "send":
        assert.equal(run,"run_item"); assert.equal(args.includes("--from"),false); sendCount++;
        return {ok:true,result:{messageId:"msg_new"}};
      default:throw Error("Unexpected fixture command "+args[1]);
    }
  };
  const deps={archive,callOrca,environment:"windows-native"};
  const rt=openRuntime(config,scratch.path,{...deps,nativeSession:chat}), noCaller=openRuntime(config,scratch.path,deps);
  const goal={goalId:"original",revision:1,objective:"Review project work",requiredTestIds:["checked"]};
  const job={goalId:goal.goalId,revision:1,assignmentId:"old",role:"software_pm",skill:"tdd",criteria:["checked"],instructions:"Review this version"};
  const call=(name,input)=>rt.execute("producer",name,input);
  try {
    await assert.rejects(noCaller.execute("producer","register_chat_goal",{...goal,chatId:chat}),/authenticated original/);
    await call("register_chat_goal",{...goal,chatId:chat});
    await assert.rejects(noCaller.execute("producer","assign_role",job),/authenticated original/);
    assert.equal(createCount,0);
    coordinator="orca_session_id:another-secretary";
    await assert.rejects(call("assign_role",job),/Run changed/);
    coordinator=sender;
    assert.equal((await call("assign_role",job)).state,"unknown");
    using db=new DatabaseSync(join(scratch.path,"runtime.sqlite"));
    db.exec("UPDATE runtime_assignment SET run='run_reports',sender='term_reports'");
    const old=db.prepare("SELECT * FROM runtime_assignment WHERE assignment='old'").get();
    const next={...job,assignmentId:"replacement",supersedes:job.assignmentId};
    assert.equal((await noCaller.execute("producer","collect_role",job)).state,"blocked");
    foundTasks=[{id:"task_original",run_id:"run_reports",task_title:old.title,spec:old.body}];
    foundMail=[{id:"msg_original",run_id:"run_reports",from_handle:"term_reports",type:"handoff",subject:old.title,body:old.body,
      to_handle:"orca_session_id:old-role-chat"}];
    const observed=await call("collect_role",job);
    assert.deepEqual(observed.originalTasks,["task_original"]);
    assert.deepEqual(observed.originalHandoffs,["msg_original"]);
    await assert.rejects(call("reassign_role",next),/Original task or handoff/);
    foundTasks=[]; foundMail=[]; available=false;
    await assert.rejects(call("reassign_role",next),/history is incomplete/);
    available=true;
    assert.equal((await call("collect_role",job)).canSupersede,true);
    await call("reassign_role",next);
    await call("reassign_role",next);
    assert.equal((await call("collect_role",job)).state,"stale");
    assert.deepEqual(db.prepare("SELECT * FROM runtime_assignment WHERE assignment='old'").get(),old);
    assert.equal(sendCount,1);
    assert.equal(createCount,2);
  } finally {rt.close();noCaller.close();}
});

test("records the provider a bot runs on and keeps assigning after its agent changes", async () => {
  for (const [provider,listing,expected] of [
    ["codex",{ok:true,result:{bots:[{id:"native-software-bot",agent:"codex"}]}},"codex"],
    ["claude",{ok:true,result:{bots:[{id:"native-software-bot",agent:"claude"}]}},"claude"],
    ["antigravity",{ok:true,result:{bots:[{id:"native-software-bot",agent:"antigravity"}]}},"antigravity"],
    ["codex",{ok:false},null],
    ["codex",{ok:true,result:{bots:[{id:"native-software-bot",agent:"claude"}]}},"claude"],
  ]) {
    using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-provider-"));
    const path=join(scratch.path,"skill.md"), bytes=Buffer.from("synthetic review"), chat="native-secretary-chat";
    writeFileSync(path,bytes);
    const profile={ownerId:"owner",roleId:"software_pm",botId:"native-software-bot",provider,model:"default",
      effort:"default",displayName:"Software PM",memoryRef:"fixture",permissionRef:"fixture",projectRevision:"fixture",
      skills:{tdd:{path,sha256:sha256(bytes)}}};
    const config={ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",
      origin:"https://example.invalid",report:{runId:"run_reports",senderHandle:"term_reports"},
      roleProfiles:[profile,{...profile,roleId:"secretary",botId:"native-secretary-bot"}]};
    const archive=createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:scratch.path},"owner");
    let sent=0, created=0;
    const rt=openRuntime(config,scratch.path,{archive,environment:"windows-native",nativeSession:chat,callOrca:async args=>{
      switch(args.slice(0,2).join(" ")){
        case "bot list":return listing;
        case "orchestration run-current":return {ok:true,result:{run:{id:"run_item",objective:"Item",coordinator_handle:"orca_session_id:"+chat}}};
        case "bot chats":return {ok:true,result:{chats:[{id:chat}]}};
        case "orchestration task-create":created++;return {ok:true,result:{task:{id:"task_new",run_id:"run_item"}}};
        case "orchestration send":sent++;return {ok:true,result:{messageId:"msg_new"}};
        case "orchestration task-list":return {ok:true,result:{tasks:[]}};
        case "orchestration inbox":return {ok:true,result:{messages:[]}};
        default:throw Error("Unexpected fixture command "+args.join(" "));
      }
    }});
    try {
      await rt.execute("producer","register_chat_goal",{goalId:"original",revision:1,objective:"Review",requiredTestIds:["checked"],chatId:chat});
      await rt.execute("producer","assign_role",{goalId:"original",revision:1,assignmentId:"one",role:"software_pm",skill:"tdd",criteria:["checked"],instructions:"Review this"});
      assert.deepEqual([created,sent],[1,1]);
      using db=new DatabaseSync(join(scratch.path,"runtime.sqlite"),{readOnly:true});
      const {profile:saved}=JSON.parse(db.prepare("SELECT body FROM runtime_assignment").get().body);
      assert.deepEqual(saved.observed,{provider:expected,model:null,effort:null});
      assert.equal(saved.lock.requested?.provider ?? saved.lock.provider,provider);
    } finally {rt.close();}
  }
});

test("uses authenticated chat ownership, accepts correlated native replies, and verifies one assistant report", async () => {
  using scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-chat-"));
  const chat = "native-secretary-chat";
  const roleChat = "native-software-chat";
  const otChat = "native-independent-ot-chat";
  const skill = Buffer.from("Release review fixture");
  const skillPath = join(scratch.path, "SKILL.md");
  writeFileSync(skillPath, skill);
  const profile = {ownerId:"owner",roleId:"software_pm",botId:"native-software-bot",provider:"codex",model:"default",
    effort:"default",displayName:"Software PM",memoryRef:"fixture",permissionRef:"fixture",projectRevision:"fixture",
    skills:{tdd:{path:skillPath,sha256:sha256(skill)}}};
  const run = {id:"run_native",objective:"Agent-One project"};
  let title, renamedTitle, body, finalText, reply, chatMessageRole = "user";
  let otHandoff, otReply;
  let runCreates = 0, sendCount = 0, renameCount = 0, loseNextListing = false, showRoleReply = false;
  const config = {ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",
    origin:"https://example.invalid",report:{runId:"run_terminal",senderHandle:"term_legacy"},
    roleProfiles:[profile,{...profile,roleId:"secretary",botId:"native-secretary-bot"},
      {...profile,roleId:"ot",botId:"native-independent-ot-bot",skills:{"product-acceptance":profile.skills.tdd}}]};
  const archive = createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:scratch.path},"owner");
  const dependencies = {archive,environment:"windows-native",nativeSession:chat,callOrca:async(args,bytes)=>{
    const arg = name => args[args.indexOf(name)+1];
    if (args[1] === "run-current") return {ok:true,result:{run:runCreates ? run : null}};
    if (args[1] === "run-create") { runCreates++; return {ok:true,result:{run}}; }
    if (args[1] === "task-create" || args[1] === "task-update" || args[1] === "send") {
      assert.equal(args.includes("--from"), false);
      assert.equal(arg("--run"), run.id);
    }
    if (args[1] === "task-create" || args[1] === "task-update") return {ok:true,result:{task:{
      id:"task_native",run_id:run.id,status:args[1] === "task-create"?"ready":arg("--status")
    }}};
    if (args[1] === "task-list") return {ok:true,result:{tasks:[{id:"task_native",status:"completed"}]}};
    if (args[1] === "send") {
      if (arg("--to")==="bot:native-independent-ot-bot") {
        otHandoff={subject:arg("--subject"),title:arg("--subject"),body:Buffer.from(bytes).toString()};
        return {ok:true,result:{messageId:"msg_ot"}};
      }
      sendCount++; title = arg("--subject"); body = Buffer.from(bytes).toString();
      reply = JSON.stringify(Object.fromEntries(JSON.parse(body).profile.lock.requiredOutputs.map(key=>[key, "Observed release evidence"])));
      return {ok:true,result:{messageId:"msg_original"}};
    }
    if (args[1] === "rename") {
      assert.equal(args[0],"chat");
      assert.equal(arg("--environment"),"local");
      if (arg("--session")===otChat) {
        otHandoff.title=arg("--name");
        return {ok:true};
      }
      assert.equal(arg("--session"),roleChat);
      const db = new DatabaseSync(join(scratch.path,"runtime.sqlite"),{readOnly:true});
      try {
        assert.equal(db.prepare("SELECT chat FROM runtime_assignment WHERE assignment='verify'").get().chat,roleChat);
      } finally { db.close(); }
      renamedTitle = arg("--name");
      renameCount++;
      loseNextListing = true;
      throw new Error("Name applied, CLI response lost");
    }
    if (args[1] === "chats" && arg("--bot")==="native-independent-ot-bot")
      return {ok:true,result:{chats:otHandoff ? [
        {id:"native-ot-decoy-chat",title:otHandoff.subject},{id:otChat,title:otHandoff.title}] : []}};
    if (args[1] === "chats" && loseNextListing) {
      loseNextListing = false;
      throw new Error("Runtime temporarily unavailable");
    }
    if (args[1] === "chats") return {ok:true,result:{chats:arg("--bot") === "native-secretary-bot" ?
      [{id:chat}] : [{id:roleChat,title:renamedTitle ?? ("Native secretary with a long display name: "+title).slice(0,80)}]}};
    if (args[1] === "inbox") return {ok:true,result:{messages:[
      ...(body ? [{id:"msg_original",run_id:run.id,from_handle:"orca_session_id:"+chat,to_handle:"orca_session_id:"+roleChat,
        type:"handoff",subject:title,body}] : []),
      ...(otHandoff ? [{id:"msg_ot",run_id:run.id,from_handle:"orca_session_id:"+chat,to_handle:"orca_session_id:"+otChat,
        type:"handoff",subject:otHandoff.subject,body:otHandoff.body}] : []),...(showRoleReply ? [
      {run_id:run.id,from_handle:"orca_session_id:unrelated-chat",to_handle:"run:"+run.id,type:"status",body:reply,
        thread_id:"msg_original",payload:{requestId:"msg_original",botAnswer:{}}},
      {run_id:run.id,from_handle:"orca_session_id:"+roleChat,to_handle:"orca_session_id:"+chat,type:"status",body:reply,
        thread_id:"msg_original",payload:'{"requestId":"msg_original","botAnswer":{}}'},
      {run_id:run.id,from_handle:"orca_session_id:"+otChat,to_handle:"orca_session_id:"+chat,type:"status",body:otReply,
        thread_id:"msg_ot",payload:{requestId:"msg_ot",botAnswer:{}}},
    ] : [])]}};
    if (args[1] === "read") {
      const entries = args.includes("orca_session_id:"+roleChat) ?
        [{kind:"message",role:"assistant",text:"An older turn"},
          {kind:"message",role:"user",text:title+"\n"+body}] :
        finalText ? [{kind:"message",role:chatMessageRole,text:finalText}] : [];
      return {ok:true,result:{state:"done",entries}};
    }
    throw new Error("Unexpected Orca request");
  }};
  let rt = openRuntime(config,scratch.path,dependencies);
  const producer = (name,args) => rt.execute("producer",name,args);
  const evaluator = (name,args) => rt.execute("evaluator",name,args);
  try {
    const goal = {goalId:"release-check",revision:1,objective:"Verify the published release",requiredTestIds:["signature","ot:signature"]};
    await assert.rejects(producer("register_chat_goal",{...goal,chatId:"wrong-native-chat"}),/current authenticated/);
    await producer("register_chat_goal",{...goal,chatId:chat});
    const initialBrief = await evaluator("read_project_progress",{});
    assert.match(initialBrief.brief,/Verify the published release/);
    const progress = {...goal,summary:"Unsigned candidate was replaced",next:"Inspect the final signature",evidence:"release receipt 32"};
    await assert.rejects(evaluator("record_project_progress",progress),/Only the secretary/);
    await assert.rejects(producer("record_project_progress",{...progress,revision:2}),/latest registered/);
    await producer("record_project_progress",progress);
    await producer("register_chat_goal",{...goal,chatId:chat});
    const job = {goalId:goal.goalId,revision:1,assignmentId:"verify",role:"software_pm",skill:"tdd",criteria:["signature"],
      instructions:"Read the release.\nRecord verifiable results."};
    assert.equal((await producer("assign_role",job)).state,"blocked_no_wake");
    assert.ok(body.indexOf('"projectBrief"') < body.indexOf('"instructions"'));
    assert.match(JSON.parse(body).projectBrief,/Unsigned candidate was replaced/);
    assert.match(JSON.parse(body).projectBrief,/release receipt 32/);
    assert.match(renamedTitle,/^\[개발\] project · Verify the published release · [a-f0-9]{8}$/);
    assert.equal((await producer("goal_status",goal)).assignments[0].chat_name,null);
    rt.close();
    rt = openRuntime(config,scratch.path,dependencies);
    assert.equal((await producer("wait_role",job)).state,"blocked_no_wake");
    showRoleReply = true;
    const assigned = await producer("collect_role",job);
    assert.equal(assigned.outputReview.state,"present");
    assert.equal(assigned.taskSettled,true);
    const resumed = await producer("assign_role",job);
    assert.equal(resumed.chat,roleChat);
    assert.equal(resumed.outputReview.state,"present");
    assert.equal((await producer("goal_status",goal)).assignments[0].chat_name,renamedTitle);
    assert.equal(renameCount,1);
    const files = [
      {path:"images/portfolio-demo.png",base64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwbX7xHwAFMQKguPiGAgAAAABJRU5ErkJggg=="},
      {path:"자료/검토 (초안) [2]_&.txt",base64:"b2s="},
    ];
    const {candidate,links} = await producer("submit",{...goal,files});
    const finish = () => producer("finish",{...candidate,unresolved:0});
    assert.equal((await finish()).reason,"evidence");
    const blockedBrief = await producer("read_project_progress",{});
    assert.match(blockedBrief.brief,/수락 보류 · 필수 시험 근거 미충족/);
    assert.match(blockedBrief.brief,/Inspect the final signature/);
    const result = { ...candidate,expected:"verified",observed:"verified",sourceRef:files[0].path,verdict:"PASS" };
    await producer("evidence",{...result,id:"primary",testId:"signature"});
    const otJob={...job,assignmentId:"verify-independently",role:"ot",skill:"product-acceptance"};
    await producer("assign_role",otJob);
    await assert.rejects(evaluator("evidence",{...result,id:"independent",testId:"ot:signature"}),/assigned OT|OT assignment chat/);
    assert.equal(JSON.parse(otHandoff.body).otManifest.candidateSha256,candidate.candidateSha256);
    assert.deepEqual(JSON.parse(otHandoff.body).otEvaluation.testIds,["ot:signature"]);
    assert.match(otHandoff.subject,/^Verify the published release · 검수$/);
    const decoy=openRuntime(config,scratch.path,{...dependencies,nativeSession:"native-ot-decoy-chat"});
    try { await assert.rejects(decoy.execute("evaluator","ot",{...candidate,verdict:"PASS",evidenceIds:[]}),/current formal OT assignment chat/); }
    finally { decoy.close(); }
    const independent=openRuntime(config,scratch.path,{...dependencies,nativeSession:otChat});
    try {
      await independent.execute("evaluator","evidence",{...result,id:"independent",testId:"ot:signature"});
      await independent.execute("evaluator","ot",{...candidate,verdict:"PASS",evidenceIds:["independent"]});
    } finally {independent.close();}
    const requiredOutputs=Object.fromEntries(JSON.parse(otHandoff.body).profile.lock.requiredOutputs.map(key=>[key,"Observed release evidence"]));
    assert.match(JSON.parse(otHandoff.body).returnFormat,/disposition \(ready, blocked or needs_owner\)/);
    otReply=JSON.stringify({disposition:"completed",requiredOutputs:{...requiredOutputs,candidate_id:candidate.candidateSha256,
      verdict:"PASS",evidence_refs:["independent"]}});
    assert.equal((await producer("collect_role",otJob)).outputReview.state,"present");
    const initial = await Promise.all([finish(), finish()]);
    const offered = initial.filter(({report})=>report.chatReply);
    assert.equal(offered.length,1);
    const [first] = offered;
    assert.equal(first.decision.state,"accepted");
    assert.equal(first.report.delivery,"unknown");
    finalText = first.report.chatReplyBlock+"\n\n"+first.report.chatReplyBlock;
    chatMessageRole="assistant";
    const duplicate=(await finish()).report;
    assert.equal(duplicate.delivery,"unknown");
    assert.equal(duplicate.chatReplyBlock,undefined);
    chatMessageRole="user";
    finalText = first.report.chatReply;
    assert.equal(finalText, [
      `<!-- Agent-One report ${first.decision.acceptanceRef} -->`,
      "Agent-One 공식 수락",
      goal.objective,
      "",
      `[portfolio-demo.png](<${links[0]}>)`,
      "",
      `[검토 (초안) \\[2\\]\\_&amp;.txt](<${links[1]}>)`,
      `<!-- /Agent-One report ${first.decision.acceptanceRef} -->`,
    ].join("\n"));
    assert.doesNotMatch(finalText.replace(/<!--.*?-->/g,""),new RegExp(first.decision.acceptanceRef+"|"+candidate.candidateSha256));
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
    const finishedBrief = await producer("read_project_progress",{});
    assert.match(finishedBrief.brief,/공식 수락 및 보고 확인/);
    assert.match(finishedBrief.brief,/Inspect the final signature/);
    assert.equal((await finish()).report.receiptRef,receipt.receiptRef);
    assert.equal(runCreates,1);
    assert.equal(sendCount,1);
  } finally { rt.close(); }
});
