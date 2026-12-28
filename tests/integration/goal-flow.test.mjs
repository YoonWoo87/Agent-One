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
      {...profile,roleId:"wiki",botId:"synthetic-wiki-01",skills:{"obsidian-markdown":profile.skills.tdd,"library-wiki":profile.skills.tdd}},
      {...profile,roleId:"ot",botId:"synthetic-independent-ot",skills:{"product-acceptance":profile.skills.tdd}}]};
  const chats=[],handoffs=[],reports=[];
  const replies=new Map();
  const completedPmReply=JSON.stringify({requiredOutputs:{ssrs:"Requirements",ssdd:"Design",
    subsystem_stp_std:"Test procedure",candidate_id:"fixture",red_green_evidence:"Test log",subsystem_str:"Results"}});
  let visible=false;
  let originEntries=[];
  const archive=createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:scratch.path},"owner");
  const deps={archive,environment:"macos-native",terminalHandle:"term_test",callOrca:async(args,bytes)=>{
    const arg=name=>args[args.indexOf(name)+1];
    if(args[1]==="run-current")return {ok:true,result:{run:{id:"run_test",coordinator_handle:"term_test"}}};
    if(args[1]==="task-create")return {ok:true,result:{task:{id:"task_fixture"+handoffs.length,run_id:"run_test"}}};
    if(args[1]==="send" && arg("--type")==="handoff"){
      const route=arg("--chat");
      const id=route==="new" ? "synthetic-chat-"+chats.length : route;
      const handoff={id,title:arg("--subject"),body:Buffer.from(bytes).toString()};
      if (route==="new") chats.push(handoff);
      handoffs.push(handoff);
      if (arg("--to")==="bot:synthetic-independent-ot") return {ok:true,result:{messageId:"msg_ot"+handoffs.length}};
      throw Error("Lost send receipt");
    }
    if(args[1]==="chats" && arg("--bot")==="synthetic-secretary-01")return {ok:true,result:{chats:[{id:"synthetic-origin-chat"}]}};
    if(args[1]==="chats")return {ok:true,result:{chats:visible?chats:[]}};
    if(args[1]==="read"){
      if(args.includes("orca_session_id:synthetic-origin-chat"))return {ok:true,result:{state:"done",entries:originEntries}};
      const chat=handoffs.findLast(c=>args.includes("orca_session_id:"+c.id));
      const {assignment}=JSON.parse(chat.body);
      if (replies.has(assignment)) {
        const reply=replies.get(assignment);
        const entries=[{role:"user",text:chat.title+"\n"+chat.body}];
        if (reply) entries.push({kind:"message",role:"assistant",text:reply});
        return {ok:true,result:{state:reply?"done":"working",entries}};
      }
      return {ok:true,result:{state:"done",entries:[{role:"user",text:chat.title+"\n"+chat.body},
        {kind:"message",role:"assistant",text:JSON.parse(chat.body).defect ? JSON.stringify({requiredOutputs:Object.fromEntries(JSON.parse(chat.body).profile.lock.requiredOutputs.map(k=>[k,{evidence:["fixture"]}]))}) : '{"candidate_id":"fixture","ssrs":{"empty":[]},"ssdd":{}}'}]}};
    }
    if(args[1]==="send")reports.push({id:"msg_fixture",type:"status",run_id:"run_test",from_handle:"term_test",
      to_handle:"orca_session_id:"+arg("--chat"),subject:arg("--subject"),body:Buffer.from(bytes).toString()});
    return {ok:true,result:{messages:reports}};
  }};
  let rt=openRuntime(config,scratch.path,deps);
  let otAssignment;
  const producer=(name,args)=>rt.execute("producer",name,args);
  const evaluator=async(name,args)=>{
    const handoff=handoffs.find(h=>JSON.parse(h.body).assignment===otAssignment);
    const independent=openRuntime(config,scratch.path,{...deps,nativeSession:handoff?.id});
    try {return await independent.execute("evaluator",name,args);} finally {independent.close();}
  };
  const goal={goalId:"ui-save",revision:1,objective:"Preserve the saved value after reopening",requiredTestIds:["save"]};
  const job={goalId:goal.goalId,revision:1,assignmentId:"develop",role:"software_pm",skill:"tdd",criteria:["save"],instructions:"Test saving a synthetic value."};
  const files=text=>[{path:"result.txt",base64:Buffer.from(text).toString("base64")}];
  const evidence=(who,candidate,testId,verdict)=>who("evidence",{...candidate,id:testId,testId,verdict,
    sourceRef:"result.txt",expected:"saved",observed:verdict==="PASS"?"saved":"lost"});
  const otJob=assignmentId=>({...job,assignmentId,role:"ot",skill:"product-acceptance",instructions:"Repeat the actual reopen check"});
  async function completeOt(assignmentId,candidate,verdict) {
    await evaluator("ot",{...candidate,verdict,evidenceIds:["ot:reopen"]});
    const requiredOutputs={roc_id:"reopen",baseline_id:"ui-save:1",candidate_id:candidate.candidateSha256,
      environment:"macos-native",independent_evaluator:"ot",expected:"saved",observed:verdict==="PASS"?"saved":"lost",
      evidence_refs:["ot:reopen"],verdict,retest_conditions:"Repeat after changes"};
    replies.set(assignmentId,JSON.stringify({disposition:"ready",requiredOutputs}));
    assert.equal((await producer("collect_role",otJob(assignmentId))).outputReview.state,"present");
  }
  try {
    await assert.rejects(producer("assign_role",job),/Register/);
    await producer("register_chat_goal",{...goal,chatId:"synthetic-origin-chat"});
    await producer("register_goal",goal);
    const testResults=async()=>(await producer("goal_status",goal)).requiredTests;
    assert.equal(await testResults(),null);
    await assert.rejects(producer("assign_role",{...job,role:"technical_research"}),/direct owner/);
    assert.equal((await producer("assign_role",job)).state,"unknown");
    rt.close(); rt=openRuntime(config,scratch.path,deps);
    visible=true;
    assert.equal((await producer("assign_role",job)).outputReview.state,"missing");
    assert.equal(chats.length,1);
    assert.equal(JSON.parse(handoffs.at(-1).body).otEvaluation,undefined);
    const a=await producer("submit",{...goal,files:files("lost")});
    assert.deepEqual(await testResults(),[{testId:"save",status:"missing",evidence:[]}]);
    await producer("evidence",{...a.candidate,id:"save-fail-old",testId:"save",verdict:"FAIL",
      sourceRef:"result.txt",expected:"saved",observed:"lost"});
    replies.set("test-first",null);
    await producer("assign_role",otJob("test-first"));
    const firstOt=JSON.parse(handoffs.at(-1).body);
    assert.deepEqual(firstOt.otEvaluation.target,{goalId:goal.goalId,revision:goal.revision,candidateSha256:a.candidate.candidateSha256});
    assert.deepEqual(firstOt.otEvaluation.testIds,[]);
    assert.match(firstOt.returnFormat,/evidence\.testId=ot:reopen and evidence\.id=observation-reopen-1/);
    otAssignment="test-first";
    await evidence(evaluator,a.candidate,"ot:reopen","FAIL");
    await completeOt("test-first",a.candidate,"FAIL");
    assert.equal((await producer("finish",{...a.candidate,unresolved:0})).state,"blocked");
    assert.equal(reports.length,0);
    assert.equal((await producer("collect_role",job)).outputReview.state,"missing");
    await producer("assign_rework",{...job,assignmentId:"repair",supersedes:"develop",candidateSha256:a.candidate.candidateSha256,evidenceId:"save-fail-old",instructions:"Retest the failed saved-value criterion against this build."});
    assert.deepEqual(JSON.parse(handoffs.at(-1).body).defect,
      {candidate:a.candidate.candidateSha256,evidenceId:"save-fail-old",testId:"save",sourceRef:"result.txt"});
    assert.equal(handoffs.at(-1).id,handoffs[0].id);
    const input={...goal,previousCandidateSha256:a.candidate.candidateSha256,files:files("saved")};
    const b=await producer("replace_candidate",input);
    assert.deepEqual(await producer("replace_candidate",input),b);
    assert.deepEqual(await testResults(),[{testId:"save",status:"missing",evidence:[]}]);
    assert.equal((await producer("collect_role",job)).state,"stale");
    await assert.rejects(producer("replace_candidate",{...input,files:files("late")}),/stale/);
    await assert.rejects(evidence(evaluator,a.candidate,"ot:old","PASS"),/mismatch/);
    replies.set("final-review",completedPmReply);
    await producer("assign_role",{...job,assignmentId:"final-review"});
    replies.set("test-replacement",null);
    await producer("assign_role",otJob("test-replacement"));
    const replacementOt=JSON.parse(handoffs.at(-1).body);
    assert.deepEqual(replacementOt.otEvaluation.target,{goalId:goal.goalId,revision:goal.revision,candidateSha256:b.candidate.candidateSha256});
    assert.deepEqual(replacementOt.otEvaluation.testIds,["ot:reopen"]);
    assert.equal(replacementOt.otEvaluation.toolServer,"agent-one-ot");
    assert.match(replacementOt.returnFormat,/read-only inspect.*missing or different edition.*signed evaluator launcher.*read-only check/);
    assert.match(replacementOt.returnFormat,/Do not retry a rejected evidence or verdict write/);
    assert.match(replacementOt.returnFormat,/evidence\.testId.*evidence\.id.*ot\.evidenceIds/);
    otAssignment="test-replacement";
    await producer("evidence",{...b.candidate,id:"save-pass",testId:"save",verdict:"PASS",
      sourceRef:"result.txt",expected:"saved",observed:"saved"});
    assert.deepEqual(await testResults(),[{testId:"save",status:"PASS",evidence:[{id:"save-pass",verdict:"PASS"}]}]);
    await evidence(evaluator,b.candidate,"ot:other","PASS");
    await assert.rejects(evaluator("ot",{...b.candidate,verdict:"PASS",evidenceIds:["ot:other"]}),/retest/);
    await evidence(evaluator,b.candidate,"ot:reopen","PASS");
    const rawHistory=(await producer("goal_status",goal)).history;
    assert.ok(rawHistory.some(({candidate,evidence})=>candidate===a.candidate.candidateSha256
      && evidence.id==="save-fail-old" && evidence.verdict==="FAIL"));
    await completeOt("test-replacement",b.candidate,"PASS");
    const result=await producer("finish",{...b.candidate,unresolved:0});
    assert.equal(result.decision?.state,"accepted",JSON.stringify(result));
    assert.equal(result.report.delivery,"unknown");
    assert.match(result.report.chatReply,/^<!-- Agent-One report .+ -->\nAgent-One 공식 수락\n/);
    // 처음 후보에서 실패하고 고친 후보에서 통과한 독립 시험은 담당 PM의 검증된 경험이 된다.
    assert.deepEqual(result.lessons.map(({role,testId})=>({role,testId})),[
      {role:"software_pm",testId:"ot:reopen"},{role:"software_pm",testId:"save"}]);
    const autoLessonIds=result.lessons.map(({id})=>id);
    const autoLesson=result.lessons[0].id;
    assert.deepEqual({...result.libraryPromotion,instructions:undefined},{goalId:goal.goalId,revision:goal.revision,
      assignmentId:"wiki-promote-r"+goal.revision,role:"wiki",skill:"library-wiki",taskTitle:"도서관 위키 정리",instructions:undefined});
    assert.match(result.libraryPromotion.instructions,/^PROMOTE: /);
    assert.equal(reports.length,0);

    // The Windows pilot already had an unconfirmed terminal reservation for this chat.
    const legacyRoute=JSON.stringify(["orca_session_id:synthetic-origin-chat","term_test"]);
    const db=new DatabaseSync(join(scratch.path,"runtime.sqlite"));
    try {
      db.prepare("UPDATE core_report_outbox SET route=? WHERE operation_ref=?").run(legacyRoute,result.report.requestRef);
    } finally { db.close(); }
    rt.close(); rt=openRuntime(config,scratch.path,deps);
    const linkedReply={kind:"message",role:"assistant",text:result.report.chatReply};
    const reply={...linkedReply,text:[
      `Agent-One 공식 수락 ${result.decision.acceptanceRef}`,
      goal.objective,
      `후보 ${b.candidate.candidateSha256}`,
      ...b.links,
    ].join("\n")};
    originEntries=[{...reply,role:"user"},{...reply,text:reply.text.split("\n")[0]}];
    await rt.reconcileWakes();
    assert.equal((await producer("goal_status",goal)).officialReport.delivery,"unknown");
    originEntries=[reply,linkedReply];
    await rt.reconcileWakes();
    const ambiguous=(await producer("finish",{...b.candidate,unresolved:0})).report;
    assert.equal(ambiguous.delivery,"unknown");
    assert.equal(ambiguous.chatReply,undefined);
    originEntries=[...originEntries.slice(0,1),{...reply,text:reply.text.split("\n")[0]}];
    await rt.reconcileWakes();
    const recovered=(await producer("finish",{...b.candidate,unresolved:0})).report;
    assert.equal(recovered.receiptRef,"chat:synthetic-origin-chat:"+sha256(Buffer.from(reply.text)));
    assert.equal(reports.length,0);
    assert.equal((await producer("goal_status",goal)).officialReport.delivery,"verified");
    // The accepted goal still takes one librarian promotion; other roles stay closed.
    // 사서 기본 답은 disposition도 requiredOutputs도 없는 자유 서술이라 이제 회신이 아니라 blocked_no_wake다(이슈 246).
    assert.equal((await producer("assign_role",result.libraryPromotion)).state,"blocked_no_wake");
    assert.match(handoffs.at(-1).body,/PROMOTE: /);
    assert.equal(handoffs.filter(h=>h.body.includes("PROMOTE: ")).length,1);
    await producer("assign_role",result.libraryPromotion);
    assert.equal(handoffs.filter(h=>h.body.includes("PROMOTE: ")).length,1);
    await assert.rejects(producer("assign_role",{...result.libraryPromotion,assignmentId:"late-pm",role:"software_pm",skill:"tdd",criteria:goal.requiredTestIds}),/accepted/);
    assert.equal((await producer("finish",{...b.candidate,unresolved:0})).decision.state,"accepted");
    const lesson={...b.candidate,role:"software_pm",id:"reopen",statement:"Reload saved state before accepting."};
    await producer("propose_experience",lesson);
    await evaluator("verify_experience",{...lesson,evidenceId:"ot:reopen"});
    const next={...goal,goalId:"next"};
    await producer("register_goal",next);
    await producer("assign_role",{...job,goalId:next.goalId});
    assert.deepEqual(JSON.parse(chats.at(-1).body).profile.experiences.map(e=>e.id).sort(),[...autoLessonIds,"reopen"].sort());
    assert.match(JSON.parse(chats.at(-1).body).profile.experiences.find(e=>e.id===autoLesson).statement,/^시험 ot:reopen에서 실패했던 점: .* 고친 뒤 통과: /);
    await producer("withdraw_experience",{...lesson,reason:"Superseded by a new contract"});
    await producer("assign_role",{...job,goalId:next.goalId,assignmentId:"again"});
    assert.equal(handoffs.at(-1).id,chats.at(-1).id);
    assert.deepEqual(JSON.parse(handoffs.at(-1).body).profile.experiences.map(e=>e.id).sort(),[...autoLessonIds].sort());
    // 소유자가 기억을 볼 때는 철회한 경험도 상태와 함께 보인다.
    assert.deepEqual((await producer("list_experiences",{role:"software_pm"})).experiences.map(({id,state})=>({id,state})).sort((x,y)=>x.id<y.id?-1:1),
      [...autoLessonIds.map(id=>({id,state:"verified"})),{id:"reopen",state:"withdrawn"}].sort((x,y)=>x.id<y.id?-1:1));
    const view=rt.viewer(async()=>({ownerId:"owner",projectId:"project",principalId:"secretary"}));
    assert.equal(await (await view(new Request(a.links[0]))).text(),"lost");
    assert.equal(await (await view(new Request(b.links[0]))).text(),"saved");
    const historical = new URL(a.links[0]).searchParams;
    const original = {libraryId:"library", sourceId:historical.get("source"), revision:1,
      manifestSha256:historical.get("manifest"), file:"result.txt"};
    assert.equal((await rt.execute("librarian","read_original",original)).text, "lost");
    await assert.rejects(producer("replace_candidate",{...input,previousCandidateSha256:b.candidate.candidateSha256,files:files("after acceptance")}));
    const acceptedBrief=await producer("read_project_progress",{goalId:goal.goalId});
    assert.match(acceptedBrief.brief,/공식 수락 및 보고 확인/);
    rt.revoke(goal.goalId,1);
    const revokedStatus=await producer("goal_status",goal);
    assert.equal(revokedStatus.archived,false);
    assert.equal(revokedStatus.officialReport.delivery,"verified");
    const revokedBrief=await producer("read_project_progress",{goalId:goal.goalId});
    assert.match(revokedBrief.brief,/보관 원본 접근 철회/);
    assert.doesNotMatch(revokedBrief.brief,/공식 수락 및 보고 확인/);
    assert.equal((await view(new Request(a.links[0]))).status,404);
    assert.equal((await view(new Request(b.links[0]))).status,404);
    await assert.rejects(rt.execute("librarian","read_original",original), /No authorized library original/);

    await t.test("every observation of a required test must pass on the current candidate",async()=>{
      const baseline={...goal,goalId:"test-diagnostics",requiredTestIds:["save","reopen"]};
      const {candidate}=await producer("submit",{...baseline,files:files("diagnostics")});
      await evidence(producer,candidate,"save","PASS");
      const observations=[{id:"save",verdict:"PASS"}];
      for(const verdict of ["NOT_RUN","UNPROVEN","FAIL"]){
        const id="save-"+verdict;
        await producer("evidence",{...candidate,id,testId:"save",verdict,sourceRef:"result.txt",
          expected:"saved",observed:"The reopen check has not demonstrated persistence"});
        observations.push({id,verdict});
        const status=await producer("goal_status",baseline);
        assert.deepEqual(status.requiredTests,[
          {testId:"save",status:verdict,evidence:[...observations].sort((a,b)=>a.id.localeCompare(b.id,"en"))},
          {testId:"reopen",status:"missing",evidence:[]},
        ]);
      }
      await assert.rejects(producer("evidence",{...candidate,id:"save-fail-follow-up",testId:"save",verdict:"PASS",
        sourceRef:"result.txt",expected:"saved",observed:"saved",supersedesEvidenceId:"save-FAIL"}));
      await assert.rejects(producer("evidence",{...candidate,id:"reopen-follow-up",testId:"reopen",verdict:"PASS",
        sourceRef:"result.txt",expected:"saved",observed:"saved",supersedesEvidenceId:"save-UNPROVEN"}));
      await assert.rejects(producer("evidence",{...candidate,id:"save-unproven-follow-up",testId:"save",verdict:"PASS",
        sourceRef:"result.txt",expected:"saved",observed:"saved",supersedesEvidenceId:"save-UNPROVEN"}));
      const afterFollowUp=await producer("goal_status",baseline);
      assert.equal(afterFollowUp.requiredTests.find(({testId})=>testId==="save").status,"FAIL");
      assert.equal(afterFollowUp.requiredTests.find(({testId})=>testId==="reopen").status,"missing");
    });
    await t.test("collects a parallel baseline assignment after the first candidate", async () => {
      const baseline={...goal,goalId:"parallel"};
      const first={...job,goalId:baseline.goalId,assignmentId:"first-pm"};
      const second={...first,assignmentId:"second-pm",separateChat:true};
      replies.set(first.assignmentId,null);
      replies.set(second.assignmentId,null);
      await producer("register_goal",baseline);
      assert.equal((await producer("assign_role",first)).state,"waiting");
      assert.equal((await producer("assign_role",second)).state,"waiting");

      replies.set(first.assignmentId,completedPmReply);
      assert.equal((await producer("collect_role",first)).outputReview.state,"present");
      assert.equal((await producer("submit",{...baseline,files:files("first candidate")})).state,"archived");
      replies.set(second.assignmentId,completedPmReply);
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

    await t.test("reconciles exact UNPROVEN and NOT_RUN follow-ups from another producer principal", async (t) => {
      const followupConfig={...config,producerId:"secretary-followup"};
      const followupRuntime=openRuntime(followupConfig,scratch.path,deps);
      const followupProducer=(name,args)=>followupRuntime.execute("producer",name,args);
      try {
        for (const verdict of ["UNPROVEN","NOT_RUN"]) await t.test(verdict,async()=>{
          const suffix=verdict.toLowerCase();
          const baseline={...goal,goalId:"followup-"+suffix};
          await producer("register_goal",baseline);
          const submitted=await producer("submit",{...baseline,files:files("follow-up-"+suffix)});
          const candidate=submitted.candidate;
          const priorId="prior-"+suffix;
          const priorObserved=verdict==="NOT_RUN"?"":"The expected result has not been demonstrated";
          await producer("evidence",{...candidate,id:priorId,testId:"save",verdict,sourceRef:"result.txt",
            expected:"saved",observed:priorObserved});
          assert.equal((await producer("goal_status",baseline)).requiredTests[0].status,verdict);

          await assert.rejects(producer("evidence",{...candidate,id:"self-"+suffix,testId:"save",verdict:"PASS",
            sourceRef:"result.txt",expected:"saved",observed:"saved",supersedesEvidenceId:priorId}),/different principal/);
          if (verdict==="UNPROVEN") {
            await assert.rejects(followupProducer("evidence",{...candidate,id:"wrong-expected-"+suffix,testId:"save",
              verdict:"PASS",sourceRef:"result.txt",expected:"different",observed:"different",supersedesEvidenceId:priorId}),/match the prior/);
            await assert.rejects(followupProducer("evidence",{...candidate,candidateSha256:"0".repeat(64),
              id:"wrong-candidate-"+suffix,testId:"save",verdict:"PASS",sourceRef:"result.txt",expected:"saved",
              observed:"saved",supersedesEvidenceId:priorId}),/Candidate mismatch/);
          }

          const followupId="followup-pass-"+suffix;
          await followupProducer("evidence",{...candidate,id:followupId,testId:"save",verdict:"PASS",
            sourceRef:"result.txt",expected:"saved",observed:"saved",supersedesEvidenceId:priorId});
          const status=await followupProducer("goal_status",baseline);
          assert.equal(status.requiredTests[0].status,"PASS");
          const history=status.history.filter(entry=>entry.candidate===candidate.candidateSha256);
          const prior=history.find(entry=>entry.evidence.id===priorId)?.evidence;
          const followup=history.find(entry=>entry.evidence.id===followupId)?.evidence;
          assert.equal(prior?.verdict,verdict);
          assert.equal(prior?.submittedBy,config.producerId);
          assert.equal(prior?.supersedesEvidenceId,undefined);
          assert.equal(followup?.submittedBy,followupConfig.producerId);
          assert.equal(followup?.supersedesEvidenceId,priorId);
        });
      } finally {
        followupRuntime.close();
      }
    });
  } finally {rt.close();}
});
