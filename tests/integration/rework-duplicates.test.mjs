import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createFormalWorkflowFixture } from "./formal-workflow-fixture.mjs";

test("rework on the same candidate and failure reuses the recorded assignment", async () => {
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-repeat-rework-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic repeated rework");
  const runtime=fixture.open(fixture.origin);
  const concurrent=fixture.open(fixture.origin);
  const otherChat=fixture.open("synthetic-unrelated-chat");
  const execute=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"fixture-rework",revision:1,objective:"Check a synthetic marker",requiredTestIds:["marker"]};
  const files=text=>[{path:"result.txt",base64:Buffer.from(text).toString("base64")}];
  try {
    await execute("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
      goals:[{goalId:goal.goalId,projectRef:"Synthetic QA",pmRole:"software_pm"}]});
    await execute("register_chat_goal",{...goal,chatId:fixture.origin});
    const {candidate}=await execute("submit",{...goal,files:files("missing")});
    const failure={...candidate,id:"first-failure",testId:"marker",sourceRef:"result.txt",
      expected:"marker",observed:"missing",verdict:"FAIL"};
    await execute("evidence",failure);

    const pm=fixture.job(goal,"software_pm","initial-review");
    await execute("assign_role",pm);
    fixture.reply(pm.assignmentId,{},undefined,"blocked");
    await execute("collect_role",pm);

    const rework={...pm,assignmentId:"repair",supersedes:pm.assignmentId,candidateSha256:candidate.candidateSha256,
      evidenceId:failure.id,instructions:"Reproduce and repair the missing marker",separateChat:true};
    const repeated={...rework,assignmentId:"repeat-racing"};
    let winner;
    fixture.interruptBeforeNative("task-create",async()=>{
      winner=await concurrent.execute("producer","assign_rework",rework);
    });
    const race=await execute("assign_rework",repeated);
    assert.equal(winner.state,"sent");
    assert.equal(race.state,"duplicate");
    assert.equal(race.assignmentId,rework.assignmentId);
    assert.equal(race.outcome.state,"sent");

    fixture.reply(rework.assignmentId,{},undefined,"blocked");
    const reply=await execute("collect_role",rework);
    assert.equal(reply.outputReview.state,"blocked");
    assert.deepEqual(await execute("assign_rework",rework),reply);
    await assert.rejects(otherChat.execute("producer","assign_rework",rework),/secretary chat/);
    const repeatedEvidenceId="copied-failure";
    await execute("evidence",{...failure,id:repeatedEvidenceId});
    const same={...rework,assignmentId:"repeat-after-reply",supersedes:rework.assignmentId,
      evidenceId:repeatedEvidenceId,taskTitle:"A new title"};
    await assert.rejects(otherChat.execute("producer","assign_rework",same),/secretary chat/);
    const blocked=await execute("assign_rework",same);
    assert.equal(blocked.state,"duplicate");
    assert.equal(blocked.assignmentId,rework.assignmentId);
    assert.deepEqual(blocked.outcome,reply);
    assert.equal(fixture.tasks.length,2);
    assert.equal(fixture.handoffAttempts.length,2);
    assert.equal((await execute("goal_status",goal)).requiredTests[0].status,"FAIL");

    const changedFailureId="changed-observation";
    await execute("evidence",{...failure,id:changedFailureId,observed:"A different marker"});
    const repairTwo={...same,assignmentId:"repair-two",evidenceId:changedFailureId};
    assert.equal((await execute("assign_rework",repairTwo)).state,"sent");
    fixture.reply(repairTwo.assignmentId,{},undefined,"blocked");
    await execute("collect_role",repairTwo);
    const repairThree={...repairTwo,assignmentId:"repair-three",supersedes:repairTwo.assignmentId,
      instructions:"Replace the marker writer and test it before saving"};
    await assert.rejects(execute("assign_rework",repairThree),/2 repairs already targeted marker/);
    repairThree.reassessment="The goal itself requires the marker. Earlier repairs kept the faulty writer, which is now replaced.";
    assert.equal((await execute("assign_rework",repairThree)).state,"sent");
    fixture.reply(repairThree.assignmentId,{},undefined,"blocked");
    await execute("collect_role",repairThree);
    const historical=await execute("assign_rework",{...same,assignmentId:"repeat-superseded",supersedes:repairThree.assignmentId});
    assert.equal(historical.state,"duplicate");
    assert.equal(historical.assignmentId,rework.assignmentId);
    assert.deepEqual(historical.outcome,reply);

    const replacement=await execute("replace_candidate",{...goal,previousCandidateSha256:candidate.candidateSha256,
      files:files("new attempt")});
    await execute("evidence",{...failure,...replacement.candidate});
    await assert.rejects(execute("assign_rework",{...same,assignmentId:"repeat-stale"}),/stale/);
    const replacementRepair={...rework,assignmentId:"replacement-repair",
      supersedes:repairThree.assignmentId,candidateSha256:replacement.candidate.candidateSha256,
      reassessment:"The goal requires the marker. The replacement candidate has different bytes."};
    assert.equal((await execute("assign_rework",replacementRepair)).state,"sent");
    fixture.reply(replacementRepair.assignmentId,{},undefined,"blocked");
    await execute("collect_role",replacementRepair);
    const routeOnly={...replacementRepair,assignmentId:"only-chat-option-differs",
      supersedes:replacementRepair.assignmentId,separateChat:false};
    assert.equal((await execute("assign_rework",routeOnly)).state,"duplicate");
    assert.equal(fixture.tasks.length,5);
    assert.equal(fixture.handoffAttempts.length,5);

    const closeBeforeDelivery=id=>fixture.interruptBeforeNative("task-create",()=>{ fixture.handoff(id).closed=true; });
    closeBeforeDelivery(replacementRepair.assignmentId);
    const closedRoute={...routeOnly,assignmentId:"closed-route",instructions:"Try the alternate marker reader",
      reassessment:"The goal requires the marker. The writer is sound, so the reader is now checked."};
    assert.equal((await execute("assign_rework",closedRoute)).state,"blocked");
    assert.equal(fixture.handoffAttempts.length,5);
    const separateRoute={...closedRoute,assignmentId:"explicit-separate-route",supersedes:closedRoute.assignmentId,separateChat:true};
    fixture.handoff(replacementRepair.assignmentId).closed=false;
    fixture.onWorkerChats(()=>({chats:[],hasMore:true}));
    assert.equal((await execute("assign_rework",separateRoute)).state,"duplicate");
    assert.equal(fixture.tasks.length,6);
    assert.equal(fixture.handoffAttempts.length,5);
    fixture.onWorkerChats(undefined);
    fixture.handoff(replacementRepair.assignmentId).closed=true;
    assert.equal((await execute("assign_rework",separateRoute)).state,"sent");
    const sameRoute=await execute("assign_rework",{...separateRoute,assignmentId:"repeat-separate-route",
      supersedes:separateRoute.assignmentId});
    assert.equal(sameRoute.state,"duplicate");
    assert.equal(sameRoute.assignmentId,separateRoute.assignmentId);
    assert.equal(fixture.tasks.length,7);
    assert.equal(fixture.handoffAttempts.length,6);

    fixture.reply(separateRoute.assignmentId,{},undefined,"blocked");
    await execute("collect_role",separateRoute);
    closeBeforeDelivery(separateRoute.assignmentId);
    const candidateRace={...separateRoute,assignmentId:"candidate-race",supersedes:separateRoute.assignmentId,
      instructions:"Read the marker directly",separateChat:false,
      reassessment:"The goal requires the marker. Both tools failed, so the bytes are read directly."};
    assert.equal((await execute("assign_rework",candidateRace)).state,"blocked");
    fixture.handoff(separateRoute.assignmentId).closed=false;
    fixture.onWorkerChats(async chats=>{
      fixture.onWorkerChats(undefined);
      const next=await execute("replace_candidate",{...goal,previousCandidateSha256:replacement.candidate.candidateSha256,
        files:files("replacement during route read")});
      assert.equal(next.state,"archived");
      return {chats};
    });
    await assert.rejects(execute("assign_rework",{...candidateRace,assignmentId:"stale-route",
      supersedes:candidateRace.assignmentId,separateChat:true}),/stale|changed/);
    assert.equal(fixture.tasks.length,8);
    assert.equal(fixture.handoffAttempts.length,6);
  } finally {
    otherChat.close();
    concurrent.close();
    runtime.close();
  }
});

test("a reply in a busy Run is collected even when the full mailbox exceeds Orca's read limit", async () => {
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-busy-run-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic busy run");
  const runtime=fixture.open(fixture.origin);
  const execute=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"fixture-busy-run",revision:1,objective:"Check a synthetic marker",requiredTestIds:["marker"]};
  try {
    await execute("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
      goals:[{goalId:goal.goalId,projectRef:"Synthetic QA",pmRole:"ui_ux_pm"}]});
    await execute("register_chat_goal",{...goal,chatId:fixture.origin});
    const review=fixture.job(goal,"ui_ux_pm","busy-review");
    await execute("assign_role",review);
    // 이 Run에는 이미 오래된 메일이 많다. 500개를 한 번에 읽으면 응답이 4MB를 넘는다.
    for (let i=0;i<150;i++) fixture.mail.unshift({id:"msg_old"+i,type:"status",run_id:"run_formal",from_handle:"orca_session_id:old",
      to_handle:"run:run_formal",subject:"old",body:"{}"});
    fixture.onHistoryRead(args=>{
      if (args.includes("500")) throw Error("Orca response exceeds the local read limit");
    });
    fixture.reply(review.assignmentId);
    const collected=await execute("collect_role",review);
    assert.equal(collected.state,"replied");
  } finally {
    runtime.close();
  }
});

// 메일함 읽기가 실패한 것을 "아직 회신 없음(sent)"으로 알리면 이미 온 회신이 없는 것처럼 보인다(이슈 242).
test("a failed mailbox read is unknown, not sent, and calling collect_role again finds the reply", async () => {
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-mailbox-timeout-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic mailbox timeout");
  const runtime=fixture.open(fixture.origin);
  const execute=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"fixture-mailbox-timeout",revision:1,objective:"Check a synthetic marker",requiredTestIds:["marker"]};
  try {
    await execute("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
      goals:[{goalId:goal.goalId,projectRef:"Synthetic QA",pmRole:"ui_ux_pm"}]});
    await execute("register_chat_goal",{...goal,chatId:fixture.origin});
    const review=fixture.job(goal,"ui_ux_pm","mailbox-timeout-review");
    await execute("assign_role",review);
    fixture.reply(review.assignmentId);
    fixture.onHistoryRead(()=>{
      fixture.onHistoryRead(undefined);
      throw Error("Orca request timed out");
    });
    const first=await execute("collect_role",review);
    assert.equal(first.state,"unknown");
    assert.match(first.reason,/메일함/u);
    assert.equal((await execute("collect_role",review)).state,"replied");
  } finally {
    runtime.close();
  }
});

// 비서 대화에서 직접 보낸 배정은 회신이 와도 비서가 놓치면 아무도 다시 보지 않았다(Item 153은 34시간, 180은 18시간 멈춤).
for (const [kind,age,expected] of [["old",30*60_000,1],["just arrived",60_000,0],["days old",4*24*60*60_000,0],["conflicting",30*60_000,1]])
  test("a reply nobody collected wakes the secretary once: "+kind, async () => {
    using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-uncollected-"));
    const fixture=createFormalWorkflowFixture(directory.path,"synthetic uncollected reply");
    const runtime=fixture.open(fixture.origin);
    const execute=(name,input)=>runtime.execute("producer",name,input);
    const goal={goalId:"fixture-uncollected",revision:1,objective:"Check a synthetic marker",requiredTestIds:["marker"]};
    try {
      await execute("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
        goals:[{goalId:goal.goalId,projectRef:"Synthetic QA",pmRole:"ui_ux_pm"}]});
      await execute("register_chat_goal",{...goal,chatId:fixture.origin});
      const review=fixture.job(goal,"ui_ux_pm","uncollected-review");
      await execute("assign_role",review);
      // 시각이 같아야 충돌이다. 따로 재면 1ms 차이로 나중 회신이 선택돼 시험이 가끔 실패한다.
      const at=Date.now()-age;
      fixture.reply(review.assignmentId,{},undefined,"ready",at);
      if (kind==="conflicting") fixture.reply(review.assignmentId,{},undefined,"blocked",at);
      // 확인은 비서 대화가 아닌 호스트에서 돈다. 다시 시작해도 두 번 알리지 않는다.
      for (let i=0;i<2;i++) {
        const host=fixture.open();
        try { await host.reconcileWakes(); } finally { host.close(); }
      }
      assert.equal(fixture.wakes.length,expected);
      if (!expected) return;
      assert.equal(fixture.wakes[0].target,"orca_session_id:"+fixture.origin);
      assert.match(fixture.wakes[0].text,/uncollected-review.*collect_role/su);
      assert.equal((await execute("collect_role",review)).state,kind==="conflicting" ? "conflict" : "replied");
    } finally {
      runtime.close();
    }
  });

test("an objection in a reply reaches the secretary with the result and stays until it is answered", async () => {
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-objection-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic objection");
  const runtime=fixture.open(fixture.origin);
  const execute=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"fixture-objection",revision:1,objective:"Check a synthetic marker",requiredTestIds:["marker"]};
  try {
    await execute("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
      goals:[{goalId:goal.goalId,projectRef:"Synthetic QA",pmRole:"ui_ux_pm"}]});
    await execute("register_chat_goal",{...goal,chatId:fixture.origin});
    const work=fixture.job(goal,"ui_ux_pm","objection-work");
    await execute("assign_role",work);
    assert.match(fixture.handoff("objection-work").spec.voiceRule,/You may disagree/);
    fixture.reply("objection-work",{},undefined,"ready",Date.now()-60_000,
      {objection:{what:"목록보다 달력이 먼저여야 합니다",evidence:"사용 기록 3건"},proposals:["지시에 대상 화면 이름이 없었습니다"]});
    const collected=await execute("collect_role",work);
    assert.equal(collected.outputReview.state,"present");
    const [objection]=collected.objections;
    assert.deepEqual([objection.text,objection.evidence],["목록보다 달력이 먼저여야 합니다","사용 기록 3건"]);
    assert.match(collected.objectionsNext,/issue_board/u);
    const answered=await execute("issue_board",{answer:{id:objection.id,verdict:"accept",reason:"사용 기록을 확인함"}});
    assert.equal(answered.open.length,0);
    assert.equal(answered.proposals[0].text,"지시에 대상 화면 이름이 없었습니다");
    assert.equal((await execute("collect_role",work)).objections,undefined);
  } finally {
    runtime.close();
  }
});

// 여행 237은 "소유자 답 필요" 회신 3분 뒤에 온 완료 회신이 충돌로 처리되어 모으지도 닫지도 못했다.
for (const [kind,role,times,state] of [
  ["the later one wins","ui_ux_pm",[60_000,240_000],"ready"],
  ["the same time stays a conflict","ui_ux_pm",[60_000,60_000],"conflict"],
  ["an unknown time stays a conflict","ui_ux_pm",[60_000,undefined],"conflict"],
  ["an independent review stays a conflict","ot",[60_000,240_000],"conflict"],
]) test("two different replies to one handoff: "+kind, async () => {
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-two-replies-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic second reply");
  const runtime=fixture.open(fixture.origin);
  const execute=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"fixture-two-replies",revision:1,objective:"Check a synthetic marker",requiredTestIds:["marker"]};
  try {
    await execute("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
      goals:[{goalId:goal.goalId,projectRef:"Synthetic QA",pmRole:"ui_ux_pm"}]});
    await execute("register_chat_goal",{...goal,chatId:fixture.origin});
    const work=fixture.job(goal,role,"two-replies");
    await execute("assign_role",work);
    const base=Date.now()-600_000;
    // 메일함은 최신 회신이 앞에 오는 순서를 보장하지 않으므로 나중 회신을 뒤에 둔다.
    const [first]=["needs_owner","ready"].map((disposition,i)=>
      fixture.reply("two-replies",{notes:"가".repeat(68_000)},undefined,disposition,times[i] && base+times[i]));
    const collected=await execute("collect_role",work);
    if (state==="conflict") return assert.equal(collected.state,"conflict");
    assert.equal(collected.state,"replied");
    assert.equal(JSON.parse(collected.reply).disposition,state);
    assert.equal(collected.outputReview.state,"present");
    // 앞 회신은 결과로 쓰지 않아도 있었다는 사실, 상태, 메일 ID를 알린다. 메일함에서 밀려난 뒤 다시 읽어도 남는다.
    assert.deepEqual(collected.earlierReplies,[{messageId:first,receivedAt:new Date(base+times[0]).toISOString(),disposition:"needs_owner"}]);
    // 회신이 크면 대화에는 결과의 앞 2KB만 보인다(2026-12-26 여행 237의 68KB 회신). 그 안에 앞선 회신과 할 일이 모두 있어야 한다.
    const shown=Buffer.from(JSON.stringify(collected)).subarray(0,2048).toString();
    for (const part of [first,"needs_owner",collected.earlierRepliesNext]) assert.ok(shown.includes(part),part);
    fixture.mail.splice(0);
    assert.deepEqual((await execute("collect_role",work)).earlierReplies,collected.earlierReplies);
  } finally {
    runtime.close();
  }
});

test("the same reply sent twice reports no earlier reply", async () => {
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-same-reply-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic repeated reply");
  const runtime=fixture.open(fixture.origin);
  const execute=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"fixture-same-reply",revision:1,objective:"Check a synthetic marker",requiredTestIds:["marker"]};
  try {
    await execute("register_chat_goal",{...goal,chatId:fixture.origin});
    const work=fixture.job(goal,"ui_ux_pm","same-reply");
    await execute("assign_role",work);
    for (const age of [200_000,60_000]) fixture.reply("same-reply",{},undefined,"ready",Date.now()-age);
    const collected=await execute("collect_role",work);
    assert.equal(collected.state,"replied");
    assert.equal(collected.earlierReplies,undefined);
  } finally {
    runtime.close();
  }
});

test("an assignment cut off by an Orca timeout before it is recorded says so and can be sent again", async () => {
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-assign-timeout-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic assign timeout");
  const runtime=fixture.open(fixture.origin);
  const execute=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"fixture-assign-timeout",revision:1,objective:"Check a synthetic marker",requiredTestIds:["marker"]};
  try {
    await execute("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
      goals:[{goalId:goal.goalId,projectRef:"Synthetic QA",pmRole:"ui_ux_pm"}]});
    await execute("register_chat_goal",{...goal,chatId:fixture.origin});
    const review=fixture.job(goal,"ui_ux_pm","assign-timeout-review");
    fixture.interruptBeforeNative("task-create",()=>{ throw Error("Orca request timed out"); });
    const lost=await execute("assign_role",review);
    assert.equal(lost.state,"not_sent");
    assert.match(lost.next,/같은 배정 ID로 다시/u);
    assert.equal(fixture.handoffAttempts.length,0);
    assert.equal((await execute("assign_role",review)).state,"sent");
    assert.equal(fixture.handoffAttempts.length,1);
    await runtime.reconcileWakes();
    assert.equal(fixture.wakes.length,0);
  } finally {
    runtime.close();
  }
});

// 회신 없는 새 배정 8건이 확인 창을 채워도 더 오래된 미수집 회신을 알린다.
test("newer assignments without a reply do not hide an older uncollected reply", async () => {
  using directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-uncollected-old-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic uncollected reply");
  const runtime=fixture.open(fixture.origin);
  const execute=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"fixture-uncollected-old",revision:1,objective:"Check a synthetic marker",requiredTestIds:["marker"]};
  try {
    await execute("bind_formal_item",{itemNumber:fixture.item.number,expectedVersion:fixture.item.version,
      goals:[{goalId:goal.goalId,projectRef:"Synthetic QA",pmRole:"ui_ux_pm"}]});
    await execute("register_chat_goal",{...goal,chatId:fixture.origin});
    const old=fixture.job(goal,"ui_ux_pm","old-review");
    await execute("assign_role",old);
    // 회신 없는 새 배정 기록 8건을 그대로 복제해 만든다.
    const db=new DatabaseSync(join(directory.path,"runtime.sqlite"));
    try {
      const row=db.prepare("SELECT * FROM runtime_assignment WHERE assignment=?").get("old-review");
      const columns=Object.keys(row);
      const add=db.prepare(`INSERT INTO runtime_assignment(${columns}) VALUES(${columns.map(()=>"?")})`);
      for (let i=0;i<8;i++) add.run(...columns.map(c=>c==="assignment" ? "waiting-"+i : c==="message" ? "unanswered-"+i : row[c]));
    } finally { db.close(); }
    fixture.reply(old.assignmentId,{},undefined,"ready",Date.now()-30*60_000);
    const host=fixture.open();
    try {
      const later=Date.now();
      await host.reconcileWakes();
      const real=Date.now;
      Date.now=()=>later+11*60_000;
      try { await host.reconcileWakes(); } finally { Date.now=real; }
    } finally { host.close(); }
    assert.equal(fixture.wakes.length,1);
    assert.match(fixture.wakes[0].text,/old-review.*collect_role/su);
  } finally {
    runtime.close();
  }
});
