import assert from "node:assert/strict";
import { mkdtempDisposableSync,realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createFormalWorkflowFixture } from "./formal-workflow-fixture.mjs";

const projects=[
  {project:"V3",goalId:"v3-reopen",objective:"Reopen the saved synthetic setting",role:"software_pm"},
  {project:"MyFolio",goalId:"myfolio-balance",objective:"Calculate the balance of two synthetic positions",role:"quant_pm"},
  {project:"업무일지",goalId:"journal-check",objective:"Check a synthetic work log against its source entry",role:"audit_pm"},
  {project:"가계부",goalId:"budget-save",objective:"Show a saved synthetic expense on the list",role:"ui_ux_pm"},
];

test("each project requires its own verified formal PM and independent OT",async t=>{
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-formal-proof-"));
  let otherProjectOtChat;
  for (const {project,goalId,objective,role} of projects) await t.test(project,async()=>{
    const fixture=createFormalWorkflowFixture(directory.path,project);
    const secretaryChat=["업무일지","MyFolio"].includes(project) ? fixture.origin : undefined;
    let runtime=fixture.open(secretaryChat);
    const produce=(action,args)=>runtime.execute("producer",action,args);
    const baseline={goalId,revision:project==="업무일지"?2:1,objective,requiredTestIds:["actual-use"]};
    const file={path:"evidence.txt",base64:Buffer.from(objective).toString("base64")};
    async function evaluateInChat(chat,action,args) {
      const evaluator=fixture.open(chat);
      try {return await evaluator.execute("evaluator",action,args);} finally {evaluator.close();}
    }
    try {
      let approval={};
      if (baseline.revision===2) {
        const previous={...baseline,revision:1};
        await produce("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
          goals:[{goalId,projectRef:project,pmRole:role}]});
        await produce("register_chat_goal",{...previous,chatId:fixture.origin});
        const priorPm=fixture.job(previous,role,"pm-prior-revision");
        await produce("assign_role",priorPm);
        fixture.reply(priorPm.assignmentId);
        assert.equal((await produce("collect_role",priorPm)).outputReview.state,"present");
        const {revisionProposal}=await produce("goal_status",{goalId,proposedRevision:baseline});
        approval={approvalEventId:fixture.ownerComment(revisionProposal.confirmation)};
      }
      await produce("register_chat_goal",{...baseline,chatId:fixture.origin,...approval});
      let {candidate}=await produce("submit",{...baseline,files:[file]});
      const finish=()=>produce("finish",{...candidate,unresolved:0});
      assert.equal((await finish()).reason,"formal-pm");
      const pm=fixture.job(baseline,role);
      await assert.rejects(produce("assign_role",{...pm,role:"worker"}),/role binding unavailable/);
      await produce("assign_role",pm);
      fixture.reply(pm.assignmentId,{},"synthetic-unrelated-worker");
      assert.notEqual((await produce("collect_role",pm)).state,"replied");
      assert.equal((await finish()).reason,"role-outputs");
      fixture.reply(pm.assignmentId);
      assert.equal((await produce("collect_role",pm)).outputReview.state,"present");
      const observation=()=>({...candidate,sourceRef:"evidence.txt",expected:objective,observed:objective,verdict:"PASS"});
      const recordPrimary=()=>produce("evidence",{...observation(),testId:"actual-use",id:"primary"});
      await recordPrimary();
      assert.equal((await finish()).reason,"independent-ot");
      await assert.rejects(runtime.execute("evaluator","evidence",{...observation(),testId:"ot:actual-use",id:"unassigned"}),/formal OT/);
      await assert.rejects(runtime.execute("evaluator","evidence",{...observation(),testId:"actual-use",id:"plain"}),/starting with ot:\. Record this check as ot:actual-use/);

      const initialOt=fixture.job(baseline,"ot","ot-first");
      await produce("assign_role",initialOt);
      const initialChat=fixture.handoff(initialOt.assignmentId).id;
      const recordOt=async(chat,id)=>{
        const evidence={...observation(),id,testId:"ot:actual-use"};
        const decision={...candidate,verdict:"PASS",evidenceIds:[id]};
        await evaluateInChat(chat,"evidence",evidence);
        await evaluateInChat(chat,"ot",decision);
        return decision;
      };
      if (otherProjectOtChat)
        await assert.rejects(recordOt(otherProjectOtChat,"cross-project"),/formal OT assignment chat/);
      assert.equal((await evaluateInChat(initialChat,"inspect",{...candidate,file:"evidence.txt"})).base64,file.base64);
      const firstDecision=await recordOt(initialChat,"ot-first-evidence");
      assert.equal((await finish()).reason,"role-outputs");
      let currentOt=initialOt, currentChat=initialChat, decision=firstDecision;
      if (project==="가계부") {
        // The cited evidence matches, but a second hash in the note leaves the evaluated candidate unclear.
        fixture.reply(initialOt.assignmentId,{candidate_id:candidate.candidateSha256+" (also "+"a".repeat(64)+")",verdict:"PASS",evidence_refs:firstDecision.evidenceIds});
        assert.equal((await produce("collect_role",initialOt)).outputReview.state,"blocked");
        currentOt={...initialOt,assignmentId:"ot-reassigned",supersedes:initialOt.assignmentId};
        await produce("reassign_role",currentOt);
        await assert.rejects(recordOt(initialChat,"late-ot"),/formal OT assignment chat/);
        currentChat=fixture.handoff(currentOt.assignmentId).id;
        await assert.rejects(evaluateInChat(currentChat,"ot",firstDecision),/Cite evidence recorded by this OT assignment/);
        decision=await recordOt(currentChat,"ot-reassigned-evidence");
      }
      if (project==="MyFolio") {
        fixture.reply(initialOt.assignmentId,{candidate_id:candidate.candidateSha256,verdict:"PASS",evidence_refs:firstDecision.evidenceIds});
        assert.equal((await produce("collect_role",initialOt)).outputReview.state,"present");
        const replacement=await produce("replace_candidate",{...baseline,previousCandidateSha256:candidate.candidateSha256,
          files:[file,{path:"revision.txt",base64:"bmV3"}]});
        candidate=replacement.candidate;
        await recordPrimary();
        assert.equal((await finish()).reason,"formal-pm");
        assert.equal((await produce("collect_role",initialOt)).state,"stale");
        await assert.rejects(evaluateInChat(initialChat,"ot",firstDecision),/Candidate mismatch/);
        const newPm=fixture.job(baseline,"software_pm","pm-for-replacement");
        await produce("assign_role",newPm);
        fixture.reply(newPm.assignmentId,{candidate_id:firstDecision.candidateSha256});
        assert.equal((await produce("collect_role",newPm)).outputReview.state,"blocked");
        assert.equal((await finish()).reason,"role-outputs");
        const corrected={...newPm,assignmentId:"pm-corrected-reference",supersedes:newPm.assignmentId,separateChat:true};
        await produce("reassign_role",corrected);
        fixture.reply(corrected.assignmentId,{candidate_id:candidate.candidateSha256});
        assert.equal((await produce("collect_role",corrected)).outputReview.state,"present");
        const supplemental={...newPm,assignmentId:"zz-supplemental",separateChat:true};
        await produce("assign_role",supplemental);
        fixture.reply(supplemental.assignmentId,{candidate_id:candidate.candidateSha256});
        assert.equal((await produce("collect_role",supplemental)).outputReview.state,"present");
        assert.equal((await finish()).reason,"independent-ot");
        currentOt=fixture.job(baseline,"ot","ot-for-replacement");
        await produce("assign_role",currentOt);
        currentChat=fixture.handoff(currentOt.assignmentId).id;
        decision=await recordOt(currentChat,"ot-replacement-evidence");
      }
      // A note after the exact hash does not hide which candidate was evaluated.
      fixture.reply(currentOt.assignmentId,{candidate_id:candidate.candidateSha256+" (reviewed: synthetic result files)",verdict:"PASS",evidence_refs:decision.evidenceIds});
      assert.equal((await produce("collect_role",currentOt)).outputReview.state,"present");
      if (project==="가계부") {
        const uncertain=fixture.job(baseline,"ot","zz-uncertain");
        await produce("assign_role",uncertain);
        const chat=fixture.handoff(uncertain.assignmentId).id;
        const evidence={...observation(),id:"uncertain",testId:"ot:uncertain",verdict:"UNPROVEN"};
        await evaluateInChat(chat,"evidence",evidence);
        await evaluateInChat(chat,"ot",{...candidate,verdict:"UNPROVEN",evidenceIds:[evidence.id]});
        fixture.reply(uncertain.assignmentId,{candidate_id:candidate.candidateSha256,verdict:"UNPROVEN",evidence_refs:[evidence.id]});
        assert.equal((await produce("collect_role",uncertain)).outputReview.state,"present");
        assert.equal((await finish()).reason,"independent-ot");
        const checked={...uncertain,assignmentId:"zz-checked",supersedes:uncertain.assignmentId};
        await produce("reassign_role",checked);
        const checkedDecision=await recordOt(fixture.handoff(checked.assignmentId).id,"uncertainty-resolved");
        fixture.reply(checked.assignmentId,{candidate_id:candidate.candidateSha256,verdict:"PASS",evidence_refs:checkedDecision.evidenceIds});
        assert.equal((await produce("collect_role",checked)).outputReview.state,"present");
      }
      runtime.close();
      runtime=fixture.open(secretaryChat);
      const accepted=await finish();
      assert.equal(accepted.decision.state,"accepted");
      assert.equal(accepted.formalProof.candidateSha256,candidate.candidateSha256);
      assert.equal(accepted.formalProof.pm.role,project==="MyFolio"?"software_pm":role);
      assert.equal(accepted.formalProof.ot.chatId,currentChat);
      assert.deepEqual(accepted.formalProof.ot.evidenceIds,decision.evidenceIds);
      fixture.confirmReport(accepted.report.chatReply);
      const confirmed=await finish();
      assert.equal(confirmed.report.delivery,"verified");
      assert.deepEqual(confirmed.formalProof,accepted.formalProof);
      if (project==="MyFolio") {
        // Recreate the persisted reply from a release which settled this supplemental PM as completed.
        using db=new DatabaseSync(join(directory.path,"runtime.sqlite"));
        const supplemental=fixture.job(baseline,"software_pm","zz-supplemental");
        const original=fixture.job(baseline,"software_pm","pm-for-replacement");
        assert.notEqual(confirmed.formalProof.pm.assignmentId,supplemental.assignmentId);
        assert.equal(db.prepare(`UPDATE runtime_assignment SET reply=json_set(reply,'$.requiredOutputs.candidate_id',?)
          WHERE goal=? AND assignment=? AND task_settled=1`).run(firstDecision.candidateSha256,goalId,supplemental.assignmentId).changes,1);
        const dispositions=()=>fixture.tasks.map(({id,status,result})=>({id,status,result}));
        const tasks=dispositions();
        const nativeTask=id=>db.prepare("SELECT native_task FROM runtime_assignment WHERE goal=? AND assignment=?").get(goalId,id).native_task;
        assert.equal(tasks.find(t=>t.id===nativeTask(supplemental.assignmentId)).status,"completed");
        assert.equal(tasks.find(t=>t.id===nativeTask(original.assignmentId)).status,"blocked");
        db.prepare(`INSERT INTO runtime_item_repair(scope,item,item_number,bot,chat,checkpoint,assignment,details,plan,assigned,collected)
          SELECT scope,?,?,bot,chat,?,?,?,?,1,1 FROM runtime_origin WHERE goal=? AND revision=?`)
          .run(fixture.item.uid,fixture.item.number,"past-repair",supplemental.assignmentId,'{"reviewFailure":null}',
            JSON.stringify({goalId,revision:baseline.revision}),goalId,baseline.revision);
        db.exec(`CREATE TRIGGER reject_historical_repair_write BEFORE UPDATE ON runtime_item_repair
          WHEN OLD.checkpoint='past-repair' BEGIN SELECT RAISE(ABORT,'Historical Item repair changed'); END`);
        // The native update committed but its acknowledgement was lost before local settlement.
        db.prepare("UPDATE runtime_assignment SET task_settled=0 WHERE goal=? AND assignment=?").run(goalId,supplemental.assignmentId);
        fixture.interruptTaskList();
        assert.equal((await produce("collect_role",supplemental)).state,"unknown");
        const native=fixture.tasks.find(t=>t.id===nativeTask(supplemental.assignmentId));
        native.status="active";
        assert.equal((await produce("collect_role",supplemental)).state,"unknown");
        assert.equal(native.status,"active");
        native.status="completed";
        const review=await produce("collect_role",supplemental);
        assert.equal(review.outputReview.state,"present");
        assert.equal(review.taskSettled,true);
        assert.equal((await produce("collect_role",original)).state,"stale");
        assert.deepEqual(dispositions(),tasks);
        assert.deepEqual((await finish()).report,confirmed.report);
      }
      otherProjectOtChat=currentChat;
    } finally {runtime.close();}
  });
});

test("one Item closes only after all four bound project leads and independent OT reports are verified",async()=>{
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-formal-item-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic-installation");
  const runtime=fixture.open(fixture.origin);
  let viewer=fixture.open();
  const produce=(action,args)=>runtime.execute("producer",action,args);
  const itemKey=()=>({itemNumber:fixture.item.number,expectedVersion:fixture.item.version});
  const complete=()=>produce("complete_formal_item",itemKey());
  const target=({goalId,role,project})=>({goalId,pmRole:role,projectRef:project});
  const reports=[];
  let closed;
  fixture.onWake(async text=>{
    assert.match(text,/item_progress.*complete_formal_item/);
    const nativeTurn=fixture.open(fixture.origin);
    try {
      const {version}=await nativeTurn.execute("producer","item_progress",{itemNumber:fixture.item.number});
      closed=await nativeTurn.execute("producer","complete_formal_item",{itemNumber:fixture.item.number,expectedVersion:version});
    } finally {nativeTurn.close();}
  });
  try {
    const bound=await produce("bind_formal_item",{...itemKey(),goals:projects.map(target)});
    assert.equal(bound.state,"bound");
    assert.equal(bound.goals.length,4);
    for (const [index,{goalId,objective,role,project}] of projects.entries()) {
      const goal={goalId,revision:1,objective,requiredTestIds:["required"]};
      await produce("register_chat_goal",{...goal,chatId:fixture.origin});
      const progress={...goal,summary:"Accepted project decision for "+project,next:"Verify "+goalId,evidence:"synthetic-reference"};
      await produce("record_project_progress",progress);
      const scopedBrief=await produce("read_project_progress",{goalId});
      assert.equal(scopedBrief.projectRef,project);
      assert.ok(scopedBrief.brief.includes(progress.summary));
      for (const other of projects.filter(entry=>entry.project!==project)) assert.ok(!scopedBrief.brief.includes(other.objective));
      const file={path:"proof.txt",base64:Buffer.from(objective).toString("base64")};
      const {candidate}=await produce("submit",{...goal,files:[file]});
      const finish=()=>produce("finish",{...candidate,unresolved:0});
      if (index===0) {
        const secondary=fixture.job(goal,"audit_pm","secondary-pm");
        await produce("assign_role",secondary);
        fixture.reply(secondary.assignmentId);
        assert.equal((await produce("collect_role",secondary)).outputReview.state,"present");
        assert.equal((await finish()).reason,"formal-pm");
      }
      const pm={...fixture.job(goal,role,goalId+"-pm"),taskTitle:"Confirm the result"};
      await produce("assign_role",pm);
      const handoff=fixture.handoff(pm.assignmentId);
      assert.equal(handoff.spec.projectRef,project);
      assert.ok(handoff.spec.projectBrief.includes(progress.summary));
      assert.ok(handoff.spec.sessionName.includes(` ${project} · Confirm the result · `));
      fixture.reply(pm.assignmentId);
      assert.equal((await produce("collect_role",pm)).outputReview.state,"present");
      const observation={...candidate,sourceRef:file.path,expected:objective,observed:objective,verdict:"PASS"};
      await produce("evidence",{...observation,id:"required",testId:"required"});

      const ot=fixture.job(goal,"ot",goalId+"-ot");
      await produce("assign_role",ot);
      const evaluator=fixture.open(fixture.handoff(ot.assignmentId).id);
      try {
        const original=await evaluator.execute("evaluator","inspect",{...candidate,file:file.path});
        assert.equal(original.base64,file.base64);
        await evaluator.execute("evaluator","evidence",{...observation,id:"ot:required",testId:"ot:required"});
        await evaluator.execute("evaluator","ot",{...candidate,verdict:"PASS",evidenceIds:["ot:required"]});
      } finally {evaluator.close();}
      fixture.reply(ot.assignmentId,{candidate_id:candidate.candidateSha256,verdict:"PASS",evidence_refs:["ot:required"]});
      assert.equal((await produce("collect_role",ot)).outputReview.state,"present");
      const accepted=await finish();
      assert.equal(accepted.decision.state,"accepted");
      assert.equal(accepted.formalProof.pm.role,role);
      assert.equal(accepted.formalProof.projectRef,project);
      if (index===projects.length-2) {
        const pending=await complete();
        assert.equal(pending.state,"blocked");
        assert.equal(pending.missing.find(row=>row.goalId===projects.at(-1).goalId).reason,"goal_unregistered");
        assert.equal(fixture.itemWrites.length,0);
      }
      assert.ok(accepted.report.chatReplyBlock.includes(accepted.report.chatReply));
      reports.push({candidate,block:accepted.report.chatReplyBlock});
    }
    assert.equal((await complete()).missing.filter(row=>row.reason==="official_report_unverified").length,4);
    fixture.confirmReport(reports[0].block.replace("Agent-One 공식 수락\n","Agent-One 공식 수락 (변조)\n"));
    await viewer.reconcileWakes();
    assert.equal((await complete()).missing.filter(row=>row.reason==="official_report_unverified").length,4);
    assert.equal(fixture.readyWakes.length,0);
    // 수락 ID·후보 해시를 본문에 보이던 예전 블록으로 여러 목표를 한 응답에 보고한 경우도 도착으로 인식한다.
    const legacyBlock=({candidate,block})=>block.replace(/^(<!-- Agent-One report (\S+) -->)\nAgent-One 공식 수락\n(.*)$/mu,
      (_,open,ref,objective)=>`${open}\nAgent-One 공식 수락 ${ref}\n${objective}\n후보 ${candidate.candidateSha256}`);
    assert.ok(reports.every(report=>legacyBlock(report)!==report.block));
    fixture.confirmReport(reports.map((report,i)=>i%2 ? report.block : legacyBlock(report)).join("\n\n"));
    const assigned=fixture.item.assignee;
    fixture.item.assignee={...assigned,botId:"other-secretary"};
    await viewer.reconcileWakes();
    assert.equal(fixture.readyWakes.length,0);
    assert.equal(fixture.itemWrites.length,0);
    fixture.item.assignee=assigned;
    viewer.close();
    viewer=fixture.open();
    fixture.interruptNextWake();
    await Promise.all([viewer.reconcileWakes(),viewer.reconcileWakes()]);
    assert.equal(fixture.readyWakes.length,1);
    assert.equal(fixture.readyWakes[0].target,"orca_session_id:"+fixture.origin);
    assert.equal(fixture.itemWrites.length,0);
    viewer.close();
    viewer=fixture.open();
    fixture.recoveryDue();
    await viewer.reconcileWakes();
    assert.deepEqual(fixture.retriedWakes,[fixture.readyWakes[0].requestId]);
    assert.equal(fixture.item.status,"done");
    for (const {candidate} of reports) {
      const verified=await produce("finish",{...candidate,unresolved:0});
      assert.equal(verified.report.delivery,"verified");
      assert.equal(verified.report.chatReplyBlock,undefined);
    }
    assert.equal(closed.state,"completed");
    assert.deepEqual(closed.goals.map(({goalId,pmRole,projectRef})=>({goalId,pmRole,projectRef})).sort((a,b)=>a.goalId.localeCompare(b.goalId)),
      projects.map(target).sort((a,b)=>a.goalId.localeCompare(b.goalId)));
    assert.equal(fixture.item.status,"done");
    assert.equal(fixture.itemWrites.length,1);
    assert.deepEqual(await complete(),closed);
    await viewer.reconcileWakes();
    assert.equal(fixture.readyWakes.length,1);
    assert.equal(fixture.itemWrites.length,1);
  } finally {viewer.close();runtime.close();}
});

test("software PM distinguishes an earlier goal candidate from drafts and unrelated references",async()=>{
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-pm-references-"));
  const fixture=createFormalWorkflowFixture(directory.path,"PM references");
  const runtime=fixture.open(fixture.origin);
  const produce=(name,input)=>runtime.execute("producer",name,input);
  const baseline={goalId:"pm-references",revision:1,objective:"Check the document",requiredTestIds:["document"]};
  const other={...baseline,goalId:"another-goal"};
  const files=text=>[{path:"document.txt",base64:Buffer.from(text).toString("base64")}];
  async function pmReply(goal,id,reference) {
    const assignment={...fixture.job(goal,"software_pm",id),separateChat:true};
    await produce("assign_role",assignment);
    fixture.reply(id,{candidate_id:reference});
    return (await produce("collect_role",assignment)).outputReview.state;
  }
  try {
    await produce("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
      goals:[baseline,other].map(g=>({goalId:g.goalId,projectRef:"Documents",pmRole:"software_pm"}))});
    for (const goal of [other,baseline]) await produce("register_chat_goal",{...goal,chatId:fixture.origin});
    const foreign=await produce("submit",{...other,files:files("Other goal")});
    const first=await produce("submit",{...baseline,files:files("Initial edition")});
    const revision={...baseline,revision:2,objective:"Check the revised document"};
    const {revisionProposal}=await produce("goal_status",{goalId:baseline.goalId,proposedRevision:revision});
    await produce("register_chat_goal",{...revision,chatId:fixture.origin,
      approvalEventId:fixture.ownerComment(revisionProposal.confirmation)});

    // A new revision's draft has no archived candidate to contradict yet.
    assert.equal(await pmReply(revision,"draft",first.candidate.candidateSha256),"present");
    const second=await produce("submit",{...revision,files:files("Second edition")});
    await produce("replace_candidate",{...revision,previousCandidateSha256:second.candidate.candidateSha256,
      files:files("Current edition")});
    assert.equal(await pmReply(revision,"stale-revision","sha256:"+first.candidate.candidateSha256.toUpperCase()),"blocked");
    assert.equal(await pmReply(revision,"other-goal",foreign.candidate.candidateSha256),"present");
    assert.equal(await pmReply(revision,"inline-reference",{document:"new-draft.md"}),"present");
  } finally {runtime.close();}
});

test("a previously collected OT with a blank observation can be reassigned before acceptance",async()=>{
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-legacy-ot-"));
  const fixture=createFormalWorkflowFixture(directory.path,"Review reports");
  const runtime=fixture.open(fixture.origin);
  const produce=(action,input)=>runtime.execute("producer",action,input);
  const baseline={goalId:"review-report",revision:1,objective:"Read the synthetic report",requiredTestIds:["original"]};
  try {
    await produce("register_chat_goal",{...baseline,chatId:fixture.origin});
    const {candidate}=await produce("submit",{...baseline,
      files:[{path:"report.txt",base64:Buffer.from("synthetic report").toString("base64")}]});
    const pm=fixture.job(baseline,"software_pm","pm");
    await produce("assign_role",pm);
    fixture.reply(pm.assignmentId);
    assert.equal((await produce("collect_role",pm)).outputReview.state,"present");
    const observation={...candidate,sourceRef:"report.txt",expected:"synthetic report",observed:"synthetic report",verdict:"PASS"};
    await produce("evidence",{...observation,id:"pm-original",testId:"original"});
    async function completeOt(assignment,id) {
      const evaluator=fixture.open(fixture.handoff(assignment.assignmentId).id);
      try {
        await evaluator.execute("evaluator","evidence",{...observation,id,testId:"ot:original"});
        await evaluator.execute("evaluator","ot",{...candidate,verdict:"PASS",evidenceIds:[id]});
      } finally {
        evaluator.close();
      }
      fixture.reply(assignment.assignmentId,{candidate_id:candidate.candidateSha256,verdict:"PASS",evidence_refs:[id]});
      assert.equal((await produce("collect_role",assignment)).outputReview.state,"present");
    }
    const older=fixture.job(baseline,"ot","old-ot");
    await produce("assign_role",older);
    await completeOt(older,"legacy-observation");
    using db = new DatabaseSync(join(directory.path,"runtime.sqlite"));
    db.prepare("UPDATE core_evidence SET value=json_set(value,'$.observed','') WHERE id=?").run("legacy-observation");
    const finish=()=>produce("finish",{...candidate,unresolved:0});
    assert.equal((await finish()).reason,"independent-ot");
    const current={...older,assignmentId:"new-ot",supersedes:older.assignmentId};
    await produce("reassign_role",current);
    await completeOt(current,"documented-ot");
    const accepted=await finish();
    assert.equal(accepted.decision.state,"accepted");
    assert.equal(accepted.formalProof.ot.assignmentId,current.assignmentId);
    assert.equal(db.prepare("SELECT count(*) AS total FROM runtime_ot_verdict").get().total,2);
  } finally {
    runtime.close();
  }
});
