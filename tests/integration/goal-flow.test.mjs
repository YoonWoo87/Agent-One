import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import test from "node:test";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

test("secretary resumes one goal, routes rework and accepts only the retested replacement", async (t) => {
  using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-flow-"));
  const skillPath=join(scratch.path,"skill.md");
  const skill=Buffer.from("Synthetic red/green workflow");
  writeFileSync(skillPath,skill);
  const profile={ownerId:"owner",roleId:"software_pm",botId:"synthetic-bot-01",provider:"codex",
    model:"fixture",effort:"fixture",displayName:"Engineer",memoryRef:"fixture",permissionRef:"grant",
    projectRevision:"baseline",skills:{tdd:{path:skillPath,sha256:sha256(skill)}}};
  const config={ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",librarianId:"wiki",
    origin:"https://example.invalid",report:{runId:"run_test",senderHandle:"term_test"},roleProfiles:[profile,
      {...profile,roleId:"secretary",botId:"synthetic-secretary-01"},
      {...profile,roleId:"wiki",botId:"synthetic-wiki-01",skills:{"obsidian-markdown":profile.skills.tdd}}]};
  const chats=[],reports=[];
  const replies=new Map();
  const completedPmReply=JSON.stringify({requiredOutputs:{ssrs:"Requirements",ssdd:"Design",
    subsystem_stp_std:"Test procedure",candidate_id:"fixture",red_green_evidence:"Test log",subsystem_str:"Results"}});
  let visible=false;
  let originEntries=[];
  let taskCount=0;
  const archive=createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:scratch.path},"owner");
  const deps={archive,environment:"macos-native",callOrca:async(args,bytes)=>{
    const arg=name=>args[args.indexOf(name)+1];
    if(args[1]==="task-create")return {ok:true,result:{task:{id:"task_fixture"+taskCount++,run_id:"run_test"}}};
    if(args[1]==="send" && arg("--type")==="handoff"){
      let chat=chats.find(c=>c.id===arg("--chat") && c.bot===arg("--to"));
      if (arg("--chat")==="new") {
        chat={id:"synthetic-chat-"+chats.length,title:arg("--subject"),bot:arg("--to"),turns:[]};
        chats.push(chat);
      }
      assert.ok(chat);
      chat.body=Buffer.from(bytes).toString();
      chat.turns.push({subject:arg("--subject"),body:chat.body});
      throw Error("Lost send receipt");
    }
    if(args[1]==="chats" && arg("--bot")==="synthetic-secretary-01")return {ok:true,result:{chats:[{id:"synthetic-origin-chat"}]}};
    if(args[1]==="chats")return {ok:true,result:{chats:visible?chats.filter(c=>c.bot==="bot:"+arg("--bot")):[]}};
    if(args[1]==="read"){
      if(args.includes("orca_session_id:synthetic-origin-chat"))return {ok:true,result:{state:"done",entries:originEntries}};
      const chat=chats.find(c=>args.includes("orca_session_id:"+c.id));
      let state="done";
      const entries=chat.turns.flatMap(({subject,body})=>{
        const request=JSON.parse(body);
        const reply=replies.has(request.assignment) ? replies.get(request.assignment)
          : request.defect
            ? JSON.stringify({requiredOutputs:Object.fromEntries(request.profile.lock.requiredOutputs.map(k=>[k,{evidence:["fixture"]}]))})
            : '{"candidate_id":"fixture","ssrs":{"empty":[]},"ssdd":{}}';
        const turn=[{role:"user",text:subject+"\n"+body}];
        state=reply?"done":"working";
        if (reply) turn.push({kind:"message",role:"assistant",text:reply});
        return turn;
      });
      return {ok:true,result:{state,entries}};
    }
    if(args[1]==="send")reports.push({id:"msg_fixture",type:"status",run_id:"run_test",from_handle:"term_test",
      to_handle:"orca_session_id:"+arg("--chat"),subject:arg("--subject"),body:Buffer.from(bytes).toString()});
    return {ok:true,result:{messages:reports}};
  }};
  let rt=openRuntime(config,scratch.path,deps);
  const producer=(name,args)=>rt.execute("producer",name,args);
  const evaluator=(name,args)=>rt.execute("evaluator",name,args);
  const goal={goalId:"ui-save",revision:1,objective:"Preserve the saved value after reopening",requiredTestIds:["save"]};
  const job={goalId:goal.goalId,revision:1,assignmentId:"develop",role:"software_pm",skill:"tdd",instructions:"Test saving a synthetic value."};
  const files=text=>[{path:"result.txt",base64:Buffer.from(text).toString("base64")}];
  const evidence=(who,candidate,testId,verdict)=>who("evidence",{...candidate,id:testId,testId,verdict,
    sourceRef:"result.txt",expected:"saved",observed:verdict==="PASS"?"saved":"lost"});
  try {
    await assert.rejects(producer("assign_role",job),/Register/);
    await producer("register_chat_goal",{...goal,chatId:"synthetic-origin-chat"});
    await producer("register_goal",goal);
    await assert.rejects(producer("assign_role",{...job,role:"technical_research"}),/direct owner/);
    assert.equal((await producer("assign_role",job)).state,"unknown");
    rt.close(); rt=openRuntime(config,scratch.path,deps);
    visible=true;
    assert.equal((await producer("assign_role",job)).outputReview.state,"missing");
    assert.equal(chats.length,1);
    const a=await producer("submit",{...goal,files:files("lost")});
    await evidence(producer,a.candidate,"save","PASS");
    await evidence(evaluator,a.candidate,"ot:reopen","FAIL");
    assert.equal((await producer("finish",{...a.candidate,unresolved:0})).state,"blocked");
    assert.equal(reports.length,0);
    assert.equal((await producer("collect_role",job)).outputReview.state,"missing");
    await producer("assign_rework",{...job,assignmentId:"repair",supersedes:"develop",candidateSha256:a.candidate.candidateSha256,evidenceId:"ot:reopen",instructions:"Retest the reopen failure against this build."});
    assert.equal(chats.length,1);
    assert.equal(chats[0].turns.length,2);
    const input={...goal,previousCandidateSha256:a.candidate.candidateSha256,files:files("saved")};
    const b=await producer("replace_candidate",input);
    assert.deepEqual(await producer("replace_candidate",input),b);
    assert.equal((await producer("collect_role",job)).state,"stale");
    await assert.rejects(producer("replace_candidate",{...input,files:files("late")}),/stale/);
    await assert.rejects(evidence(evaluator,a.candidate,"ot:old","PASS"),/mismatch/);
    await evidence(producer,b.candidate,"save","PASS");
    await evidence(evaluator,b.candidate,"ot:other","PASS");
    await assert.rejects(evaluator("ot",{...b.candidate,verdict:"PASS",evidenceIds:["ot:other"]}),/retest/);
    assert.equal((await producer("finish",{...b.candidate,unresolved:0})).state,"blocked");
    await evidence(evaluator,b.candidate,"ot:reopen","PASS");
    await evaluator("ot",{...b.candidate,verdict:"PASS",evidenceIds:["ot:reopen"]});
    const result=await producer("finish",{...b.candidate,unresolved:0});
    assert.equal(result.report.delivery,"unknown");
    assert.match(result.report.chatReply,/^Agent-One 공식 수락 /);
    assert.equal(reports.length,0);

    // The Windows pilot already had an unconfirmed terminal reservation for this chat.
    const legacyRoute=JSON.stringify(["orca_session_id:synthetic-origin-chat","term_test"]);
    const db=new DatabaseSync(join(scratch.path,"runtime.sqlite"));
    try {
      db.prepare("UPDATE core_report_outbox SET route=? WHERE operation_ref=?").run(legacyRoute,result.report.requestRef);
    } finally { db.close(); }
    rt.close(); rt=openRuntime(config,scratch.path,deps);
    const reply={kind:"message",role:"assistant",text:result.report.chatReply};
    originEntries=[{...reply,role:"user"},{...reply,text:reply.text.split("\n")[0]}];
    await rt.reconcileWakes();
    assert.equal((await producer("goal_status",goal)).officialReport.delivery,"unknown");
    originEntries=[reply,reply];
    await rt.reconcileWakes();
    assert.equal((await producer("finish",{...b.candidate,unresolved:0})).report.chatReply,undefined);
    originEntries=[...originEntries.slice(0,1),{...reply,text:reply.text.split("\n")[0]}];
    await rt.reconcileWakes();
    const recovered=(await producer("finish",{...b.candidate,unresolved:0})).report;
    assert.equal(recovered.receiptRef,"chat:synthetic-origin-chat:"+sha256(Buffer.from(reply.text)));
    assert.equal(reports.length,0);
    assert.equal((await producer("goal_status",goal)).officialReport.delivery,"verified");
    assert.deepEqual(reply.text.split("\n").slice(-b.links.length),b.links);
    const lesson={...b.candidate,role:"software_pm",id:"reopen",statement:"Reload saved state before accepting."};
    await producer("propose_experience",lesson);
    await evaluator("verify_experience",{...lesson,evidenceId:"ot:reopen"});
    const next={...goal,goalId:"next"};
    await producer("register_goal",next);
    await producer("assign_role",{...job,goalId:next.goalId});
    assert.equal(JSON.parse(chats.at(-1).body).profile.experiences[0].id,"reopen");
    await producer("withdraw_experience",{...lesson,reason:"Superseded by a new contract"});
    await producer("assign_role",{...job,goalId:next.goalId,assignmentId:"again"});
    assert.deepEqual(JSON.parse(chats.at(-1).body).profile.experiences,[]);
    const view=rt.viewer(async()=>({ownerId:"owner",projectId:"project",principalId:"secretary"}));
    assert.equal(await (await view(new Request(a.links[0]))).text(),"lost");
    assert.equal(await (await view(new Request(b.links[0]))).text(),"saved");
    const historical = new URL(a.links[0]).searchParams;
    const original = {libraryId:"library", sourceId:historical.get("source"), revision:1,
      manifestSha256:historical.get("manifest"), file:"result.txt"};
    assert.equal((await rt.execute("librarian","read_original",original)).text, "lost");
    await assert.rejects(producer("replace_candidate",{...input,previousCandidateSha256:b.candidate.candidateSha256,files:files("after acceptance")}));
    rt.revoke(goal.goalId,1);
    assert.equal((await view(new Request(a.links[0]))).status,404);
    assert.equal((await view(new Request(b.links[0]))).status,404);
    await assert.rejects(rt.execute("librarian","read_original",original), /No authorized library original/);

    await t.test("collects a different role's parallel baseline assignment after the first candidate", async () => {
      const baseline={...goal,goalId:"parallel"};
      const first={...job,goalId:baseline.goalId,assignmentId:"first-pm"};
      const second={...first,role:"wiki",skill:"obsidian-markdown",assignmentId:"second-wiki"};
      replies.set(first.assignmentId,null);
      replies.set(second.assignmentId,null);
      await producer("register_goal",baseline);
      assert.equal((await producer("assign_role",first)).state,"waiting");
      assert.equal((await producer("assign_role",second)).state,"waiting");

      replies.set(first.assignmentId,completedPmReply);
      assert.equal((await producer("collect_role",first)).outputReview.state,"present");
      assert.equal((await producer("submit",{...baseline,files:files("first candidate")})).state,"archived");
      const wikiLock=JSON.parse(chats.find(c=>c.bot==="bot:synthetic-wiki-01").body).profile.lock;
      replies.set(second.assignmentId,JSON.stringify({requiredOutputs:Object.fromEntries(wikiLock.requiredOutputs.map(k=>[k,"Verified"]))}));
      const result=await producer("collect_role",second);
      assert.equal(result.state,"replied");
      assert.equal(result.outputReview.state,"present");
    });

    await t.test("rejects a late reply anchored to a replaced candidate", async () => {
      const baseline={...goal,goalId:"different-build"};
      const review={...job,goalId:baseline.goalId,assignmentId:"review-first-build"};
      replies.set(review.assignmentId,null);
      const original=await producer("submit",{...baseline,files:files("original")});
      assert.equal((await producer("assign_role",review)).state,"waiting");
      const replacement=await producer("replace_candidate",{...baseline,
        previousCandidateSha256:original.candidate.candidateSha256,files:files("replacement")});
      assert.equal(replacement.state,"archived");
      replies.set(review.assignmentId,completedPmReply);
      assert.deepEqual(await producer("collect_role",review),{state:"stale"});
      const status=await producer("goal_status",baseline);
      assert.equal(status.assignments.find(entry=>entry.assignment===review.assignmentId).replied,0);
    });
  } finally {rt.close();}
});
