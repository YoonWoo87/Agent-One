// 발신 전 멈춘 동일 native Task의 정산과 승인된 단일 재개를 확인한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import {createFormalWorkflowFixture} from "./formal-workflow-fixture.mjs";

for (const scenario of ["changed predecessor Task", "conflicting formal reply", "unconfirmed block write", "unavailable history", "unknown handoff", "lost resumed handoff"]) {
  test(`stopped repair retains its native Task: ${scenario}`,async()=>{
    using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-stopped-task-"));
    const fixture=createFormalWorkflowFixture(directory.path,"synthetic-v3");
    let runtime=fixture.open(fixture.origin);
    using db=new DatabaseSync(join(directory.path,"runtime.sqlite"));
    const goal={goalId:"original-goal",revision:1,objective:"Review the synthetic screen",requiredTestIds:["display"]};
    const call=(name,input)=>runtime.execute("producer",name,input);
    const advance=fields=>call("advance_item",progress(fields));
    const progress=fields=>({itemNumber:fixture.item.number,expectedVersion:fixture.item.version,wakeId:"",
      nextActions:[],attempts:["Verified the original"],missing:"Retest evidence",prerequisite:"Authorized assignment",...fields});
    const read=id=>db.prepare("SELECT * FROM runtime_assignment WHERE assignment=?").get(id);
    const handoffs=()=>fixture.mail.filter(event=>event.type==="handoff").length;
    const collect=id=>call("collect_role",{...goal,assignmentId:id});
    try {
      await call("register_chat_goal",{...goal,chatId:fixture.origin});
      const {candidate}=await call("submit",{...goal,files:[{path:"proof.txt",base64:"c3ludGhldGlj"}]});
      const pm=await advance({remediation:fixture.job(goal,"ui_ux_pm")});
      const pmReply=fixture.reply(pm.assignmentId);
      assert.equal((await collect(pm.assignmentId)).outputReview.state,"present");
      const ot=await advance({missing:"First OT",remediation:fixture.job(goal,"ot")});
      const otReply=fixture.reply(ot.assignmentId,{},undefined,"blocked");
      assert.equal((await collect(ot.assignmentId)).outputReview.state,"blocked");
      const originals=[[pm,"old-pm",pmReply],[ot,"old-ot",otReply]];
      const links=originals.map(([role,id,replyId])=>{
        db.prepare(`INSERT INTO runtime_assignment(scope,goal,revision,assignment,role,bot,title,body,input,snapshot,run,sender)
          SELECT scope,goal,revision,?,role,bot,?,json_set(body,'$.assignment',?),input,snapshot,run,'term_formal'
          FROM runtime_assignment WHERE assignment=?`).run(id,`Archived ${id}`,id,role.assignmentId);
        return {assignmentId:id,successorId:role.assignmentId,messageId:read(role.assignmentId).message,replyId};
      });
      assert.equal((await advance({undeliveredLinks:{...candidate,links}})).state,"undelivered_linked");
      const predecessor=fixture.tasks.find(task=>task.id===read(ot.assignmentId).native_task);
      let conflict;
      if (scenario==="unknown handoff") fixture.interruptHandoff();
      else fixture.interruptBeforeNative("send",()=>{
        if (scenario==="unavailable history") {
          fixture.onHistoryRead(()=>({hasMore:true}));
        } else if (scenario==="conflicting formal reply") {
          fixture.reply(ot.assignmentId,{contradiction:"different outcome"});
          conflict=fixture.mail.at(-1);
        } else {
          predecessor.status="completed";
          fixture.interruptTaskUpdate(scenario==="unconfirmed block write" ? "before" : "after");
        }
      });
      const initialTasks=fixture.tasks.length, initialHandoffs=handoffs(), initialMemos=fixture.itemWrites.length;
      const remediation={...fixture.job(goal,"ot"),supersedes:ot.assignmentId};
      const attempted=await advance({missing:"Retest the blocked OT",remediation});
      assert.equal(attempted.state,"repair_unconfirmed");
      assert.equal(fixture.tasks.length,initialTasks+1);
      assert.equal(handoffs(),initialHandoffs);
      assert.equal(fixture.itemWrites.length,initialMemos+1);
      const row=read(attempted.assignmentId), task=fixture.tasks.at(-1);
      assert.equal(row.native_task,task.id);
      assert.equal(task.run_id,row.run);
      const resumeBlockedTask={goalId:goal.goalId,revision:goal.revision,assignmentId:attempted.assignmentId,taskId:task.id};

      runtime.close();
      runtime=fixture.open(fixture.origin);
      if (scenario==="unavailable history") {
        assert.equal((await collect(attempted.assignmentId)).state,"unknown");
        assert.equal(task.status,"ready");
        fixture.onHistoryRead(undefined);
        assert.equal((await collect(attempted.assignmentId)).state,"blocked");
        assert.equal(task.status,"blocked");
        assert.equal(handoffs(),initialHandoffs);
      }
      const replay=await advance({missing:"Retest the blocked OT",remediation});
      assert.equal(replay.assignmentId,attempted.assignmentId);
      if (scenario==="unavailable history") {
        assert.equal(replay.state,"repair_assigned");
        assert.equal(fixture.tasks.length,initialTasks+1);
        assert.equal(handoffs(),initialHandoffs+1);
        return;
      }
      if (scenario==="unknown handoff") {
        assert.equal(row.sending,1);
        assert.equal((await collect(attempted.assignmentId)).state,"unknown");
        assert.notEqual((await advance({resumeBlockedTask:{...resumeBlockedTask,approvalEventId:"e10"}})).state,"repair_assigned");
        assert.equal(task.status,"ready");
        assert.equal(fixture.tasks.length,initialTasks+1);
        assert.equal(handoffs(),initialHandoffs);
        assert.equal(fixture.itemWrites.length,initialMemos+1);
        return;
      }
      const settled=await collect(attempted.assignmentId);
      assert.equal(settled.state,"blocked");
      assert.equal(settled.taskId,task.id);
      assert.equal(task.status,"blocked");
      assert.match(task.result,new RegExp(attempted.assignmentId));
      assert.equal(row.sending,0);
      if (scenario==="changed predecessor Task" || scenario==="unconfirmed block write") {
        assert.equal((await advance({resumeBlockedTask})).state,"repair_unconfirmed");
        predecessor.status="blocked";
        if (scenario==="unconfirmed block write") {
          fixture.interruptTaskUpdate("before");
          assert.equal((await advance({missing:"Retest the blocked OT",remediation})).state,"repair_unconfirmed");
          assert.equal(task.status,"blocked");
          assert.equal(handoffs(),initialHandoffs);
        }
        const repeated=await advance({missing:"Retest the blocked OT",remediation});
        assert.equal(repeated.state,"repair_assigned");
        assert.equal(repeated.assignmentId,attempted.assignmentId);
        assert.equal(read(attempted.assignmentId).native_task,task.id);
        assert.equal(fixture.tasks.length,initialTasks+1);
        assert.equal(handoffs(),initialHandoffs+1);
        assert.equal(fixture.itemWrites.length,initialMemos+1);
        return;
      }
      fixture.ownerDecision("계속할까요?","범위를 다시 확인합니다.","보류");
      const required=await advance({resumeBlockedTask});
      assert.equal(required.reason,"task_resume_approval_unverified");
      const hold=fixture.ownerDecision(required.question,required.prerequisite,"보류");
      assert.equal((await advance({resumeBlockedTask:{...resumeBlockedTask,approvalEventId:hold}})).reason,"task_resume_approval_unverified");
      const approvalEventId=fixture.ownerDecision(required.question,required.prerequisite);
      const approved={resumeBlockedTask:{...resumeBlockedTask,approvalEventId}};
      assert.notEqual((await advance(approved)).state,"repair_assigned");
      assert.equal(task.status,"blocked");
      assert.equal(handoffs(),initialHandoffs);
      predecessor.status="blocked";
      if (conflict) fixture.mail.splice(fixture.mail.indexOf(conflict),1);
      const lostResume=scenario==="lost resumed handoff";
      if (lostResume) fixture.interruptHandoff();
      const restarted=fixture.open(fixture.origin);
      try {
        const attempts=await Promise.all([advance(approved),restarted.execute("producer","advance_item",progress(approved))]);
        assert.equal(attempts.filter(value=>value.state==="repair_assigned").length,Number(!lostResume));
      } finally {restarted.close();}
      assert.equal(read(attempted.assignmentId).native_task,task.id);
      assert.equal(read(attempted.assignmentId).sending,1);
      assert.equal((await advance(approved)).assignmentId,attempted.assignmentId);
      assert.equal(fixture.tasks.length,initialTasks+1);
      assert.equal(handoffs(),initialHandoffs+Number(!lostResume));
      assert.equal(fixture.handoffAttempts.filter(id=>id===task.id).length,1);
      assert.equal(fixture.itemWrites.length,initialMemos+1);
    } finally {runtime.close();}
  });
}
