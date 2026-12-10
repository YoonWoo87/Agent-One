// 정식 PM 재사용, 미전송 원본 보존 및 독립 OT의 반복 복구를 검증한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {createFormalWorkflowFixture} from "./formal-workflow-fixture.mjs";

test("links two unsent rows and replaces only the collected blocked OT through the same Item",async()=>{
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-undelivered-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic-v3");
  const runtime=fixture.open(fixture.origin);
  const competing=fixture.open(fixture.origin);
  const otherChat=fixture.open("other-secretary-chat");
  using db=new DatabaseSync(join(directory.path,"runtime.sqlite"));
  const call=(action,input)=>runtime.execute("producer",action,input);
  const goal={goalId:"original-goal",revision:1,objective:"Review the synthetic screen",requiredTestIds:["display"]};
  const progress=overrides=>({itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
    nextActions:[],attempts:["Checked the original"],missing:"Original status",prerequisite:"Independent confirmation",wakeId:"",...overrides});
  const assign=(role,missing,extra={})=>progress({missing,remediation:{...fixture.job(goal,role),...extra}});
  const read=id=>db.prepare("SELECT * FROM runtime_assignment WHERE assignment=?").get(id);
  const linksCount=()=>db.prepare("SELECT count(*) AS n FROM runtime_undelivered_assignment_link").get().n;
  try {
    await call("register_chat_goal",{...goal,chatId:fixture.origin});
    const {candidate}=await call("submit",{...goal,files:[{path:"proof.txt",base64:"c3ludGhldGlj"}]});
    const finish=()=>call("finish",{...candidate,unresolved:0});
    const pm=await call("advance_item",assign("ui_ux_pm","Current PM"));
    assert.equal(pm.state,"repair_assigned",JSON.stringify(await call("item_progress",{itemNumber:fixture.item.number})));
    const pmReply=fixture.reply(pm.assignmentId);
    const collect=id=>call("collect_role",{...candidate,assignmentId:id});
    assert.equal((await collect(pm.assignmentId)).outputReview.state,"present");
    const ot=await call("advance_item",assign("ot","Blocked OT"));
    assert.equal(ot.state,"repair_assigned");
    const otReply=fixture.reply(ot.assignmentId,{},undefined,"blocked");
    assert.equal((await collect(ot.assignmentId)).outputReview.state,"blocked");
    for (const [id,source] of [["old-pm",pm],["old-ot",ot]]) {
      db.prepare(`INSERT INTO runtime_assignment(scope,goal,revision,assignment,role,bot,title,body,input,snapshot,run,sender)
        SELECT scope,goal,revision,?,role,bot,?,json_set(body,'$.assignment',?),input,snapshot,run,'term_formal'
        FROM runtime_assignment WHERE assignment=?`).run(id,`Archived ${id}`,id,source.assignmentId);
    }
    const original=["old-pm","old-ot"].map(read);
    const successors=[pm.assignmentId,ot.assignmentId].map(read);
    const links=successors.map((row,i)=>({assignmentId:original[i].assignment,successorId:row.assignment,
      messageId:row.message,replyId:[pmReply,otReply][i]}));
    const linkInput=progress({undeliveredLinks:{...candidate,links}});
    const unfinished=async()=>new Set((await finish()).assignments);
    assert.deepEqual(await unfinished(),new Set(["old-pm","old-ot",ot.assignmentId]));
    const pendingSends=fixture.tasks.length, pendingMail=fixture.mail.length, pendingWrites=fixture.itemWrites.length;
    const denied=async(input=linkInput)=>{
      const before=fixture.tasks.length, mailBefore=fixture.mail.length;
      assert.notEqual((await call("advance_item",input)).state,"undelivered_linked");
      assert.equal(linksCount(),0);
      assert.equal(fixture.tasks.length,before);
      assert.equal(fixture.mail.length,mailBefore);
      assert.equal(fixture.itemWrites.length,pendingWrites);
    };
    await assert.rejects(otherChat.execute("producer","advance_item",linkInput),/authenticated secretary chat/);
    await denied({...linkInput,expectedVersion:fixture.item.version-1});
    await denied({...linkInput,undeliveredLinks:{...candidate,revision:2,links}});
    await denied({...linkInput,undeliveredLinks:{...candidate,candidateSha256:"f".repeat(64),links}});
    await denied({...linkInput,undeliveredLinks:{...candidate,links:[links[0],{...links[1],assignmentId:"old-pm"}]}});
    await denied({...linkInput,undeliveredLinks:{...candidate,links:[
      {...links[1],assignmentId:"old-pm"},{...links[0],assignmentId:"old-ot"}]}});
    await denied({...linkInput,undeliveredLinks:{...candidate,links:[{...links[0],replyId:"msg_absent"},links[1]]}});
    fixture.item.uid="different-item-same-authenticated-chat";
    await denied();
    fixture.item.uid="fixture-formal-item";
    fixture.onHistoryRead(()=>({hasMore:true}));
    await denied();
    fixture.onHistoryRead(undefined);
    fixture.tasks.push({id:"task_unexpected",run_id:original[0].run,task_title:"Changed title",spec:original[0].body});
    await denied();
    fixture.tasks.pop();
    fixture.mail.push({id:"msg_old",type:"handoff",subject:original[1].title});
    await denied();
    fixture.mail.pop();
    fixture.reply(pm.assignmentId,{conflicting:"second copy"});
    await denied();
    fixture.mail.pop();
    fixture.onHistoryRead(()=>{
      db.prepare("UPDATE runtime_assignment SET sending=1 WHERE assignment='old-ot'").run();
      fixture.onHistoryRead(undefined);
    });
    await denied();
    db.prepare("UPDATE runtime_assignment SET sending=0 WHERE assignment='old-ot'").run();

    const results=await Promise.all([call("advance_item",linkInput),competing.execute("producer","advance_item",linkInput)]);
    assert.equal(results.filter(value=>value.state==="undelivered_linked").length,1);
    assert.equal(linksCount(),2);
    const audit=db.prepare("SELECT receipt FROM runtime_undelivered_assignment_link ORDER BY role").all().map(row=>JSON.parse(row.receipt));
    assert.deepEqual(new Set(audit.map(row=>row.replyId)),new Set([pmReply,otReply]));
    assert.ok(audit.every(row=>row.itemVersion===linkInput.expectedVersion && row.original.requests.length===2 &&
      row.successor.requests.length===2 && /^[0-9a-f]{64}$/.test(row.originalSpecSha256)));
    assert.deepEqual(["old-pm","old-ot"].map(read),original);
    assert.deepEqual([pm.assignmentId,ot.assignmentId].map(read),successors);
    assert.equal(fixture.tasks.length,pendingSends);
    assert.equal(fixture.mail.length,pendingMail);
    assert.equal(fixture.itemWrites.length,pendingWrites);
    assert.deepEqual(await unfinished(),new Set([ot.assignmentId]));
    assert.equal((await collect("old-pm")).state,"stale");
    await assert.rejects(call("reassign_role",{...fixture.job(goal,"ot","out-of-band"),supersedes:ot.assignmentId}),/authorized Item repair/);
    await assert.rejects(call("assign_role",fixture.job(goal,"ot","second-path")),/authorized Item repair/);
    assert.notEqual((await call("advance_item",assign("ot","Wrong predecessor",{supersedes:"old-ot"}))).state,"repair_assigned");

    const request=assign("ot","Independent retest",{supersedes:ot.assignmentId});
    const runs=await Promise.all([call("advance_item",request),competing.execute("producer","advance_item",request)]);
    let checked=runs.find(value=>value.state==="repair_assigned");
    assert.equal(runs.filter(value=>value.state==="repair_assigned").length,1);
    assert.equal(checked.state,"repair_assigned");
    assert.equal(read(checked.assignmentId).supersedes,ot.assignmentId);
    assert.equal(fixture.tasks.length,pendingSends+1);
    const repeated=await call("advance_item",assign("ot","Changed reason for same retest",{supersedes:ot.assignmentId}));
    assert.equal(repeated.assignmentId,checked.assignmentId);
    assert.equal(fixture.tasks.length,pendingSends+1);
    assert.deepEqual(await unfinished(),new Set([checked.assignmentId]));

    for (let failure=0;failure<4;failure++) {
      const previous=checked.assignmentId;
      fixture.reply(previous,{},undefined,"blocked");
      assert.equal((await collect(previous)).outputReview.state,"blocked");
      const repair=assign("ot","Retest after correcting the new blocker",{supersedes:previous});
      const written=fixture.itemWrites.length;
      if (failure===0) {
        const oldTask=fixture.tasks.find(task=>task.id===read(ot.assignmentId).native_task);
        oldTask.status="completed";
        assert.equal((await call("advance_item",repair)).state,"repair_unconfirmed");
        assert.equal(fixture.tasks.length,pendingSends+1);
        oldTask.status="blocked";
        fixture.reply(ot.assignmentId,{conflicting:"late official reply"});
        repair.expectedVersion=fixture.item.version;
        repair.remediation.instructions+=" Verify both replies.";
        assert.equal((await call("advance_item",repair)).state,"repair_unconfirmed");
        assert.equal(fixture.tasks.length,pendingSends+1);
        fixture.mail.pop();
        repair.expectedVersion=fixture.item.version;
        repair.remediation.instructions+=" Confirm the settled original.";
      }
      if (failure>=2) {
        fixture.interruptItemWrite(failure===2 ? "conflict" : "lost_receipt");
        const pending=await call("advance_item",repair);
        assert.equal(pending.reason,failure===2 ? "item_changed" : "write_unconfirmed");
        assert.equal(fixture.tasks.length,pendingSends+2+failure);
        repair.expectedVersion=fixture.item.version;
      }
      if (failure===1) {
        const path=join(directory.path,"skill.md"), contents=readFileSync(path);
        writeFileSync(path,"Changed fixture input");
        const failed=await call("advance_item",repair);
        assert.equal(failed.state,"repair_unconfirmed");
        assert.equal(read(failed.assignmentId),undefined);
        writeFileSync(path,contents);
        repair.remediation.instructions+=" Use the restored verified input.";
        repair.expectedVersion=fixture.item.version;
      }
      checked=await call("advance_item",repair);
      assert.equal(checked.state,"repair_assigned",JSON.stringify(checked));
      assert.equal(read(checked.assignmentId).supersedes,previous);
      if (failure>=2) assert.equal(fixture.itemWrites.length,written+(failure===3 ? 1 : 0));
      assert.deepEqual(await unfinished(),new Set([checked.assignmentId]));
      assert.equal(fixture.tasks.length,pendingSends+2+failure);
    }

    fixture.reply(checked.assignmentId,{},undefined,"blocked");
    await collect(checked.assignmentId);
    fixture.loseNextHandoff();
    const lost=await call("advance_item",assign("ot","Uncertain handoff",{supersedes:checked.assignmentId}));
    assert.equal(lost.state,"repair_unconfirmed");
    const count=fixture.tasks.length;
    assert.equal(read(lost.assignmentId).message,null);
    await collect(lost.assignmentId);
    assert.equal(db.prepare("SELECT assigned FROM runtime_item_repair WHERE assignment=?").get(lost.assignmentId).assigned,0);
    fixture.reply(lost.assignmentId,{},undefined,"blocked");
    assert.equal((await collect(lost.assignmentId)).taskSettled,true);
    assert.equal(read(lost.assignmentId).message,fixture.handoff(lost.assignmentId).messageId);
    checked=await call("advance_item",assign("ot","Retest after verified blocked reply",{supersedes:lost.assignmentId}));
    assert.equal(checked.state,"repair_assigned");
    assert.equal(fixture.tasks.length,count+1);
    const observation={...candidate,sourceRef:"proof.txt",expected:"synthetic",observed:"synthetic",verdict:"PASS"};
    await call("evidence",{...observation,id:"display-proof",testId:"display"});
    const evaluator=fixture.open(fixture.handoff(checked.assignmentId).id);
    try {
      await evaluator.execute("evaluator","evidence",{...observation,id:"ot-display-proof",testId:"ot:display"});
      await evaluator.execute("evaluator","ot",{...candidate,verdict:"PASS",evidenceIds:["ot-display-proof"]});
    } finally {evaluator.close();}
    assert.equal((await finish()).reason,"role-outputs");
    fixture.reply(checked.assignmentId,{candidate_id:candidate.candidateSha256,verdict:"PASS",evidence_refs:["ot-display-proof"]});
    assert.equal((await collect(checked.assignmentId)).outputReview.state,"present");
    const accepted=await finish();
    assert.equal(accepted.decision.state,"accepted");
    assert.equal(accepted.formalProof.pm.assignmentId,pm.assignmentId);
    assert.equal(accepted.formalProof.ot.assignmentId,checked.assignmentId);
    fixture.confirmReport(accepted.report.chatReply);
    assert.equal((await finish()).report.delivery,"verified");
  } finally {
    runtime.close();
    competing.close();
    otherChat.close();
  }
});
