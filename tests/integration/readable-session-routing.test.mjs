import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

const goal = {goalId:"graph",revision:1,objective:"마이폴리오 자산 그래프",requiredTestIds:["render"]};
const job = {goalId:goal.goalId,revision:1,assignmentId:"first",role:"ui_ux_pm",skill:"web-design-guidelines",criteria:["render"],
  instructions:"마이폴리오 자산 그래프"};

function fixture(directory) {
  const skill = Buffer.from("Synthetic role workflow");
  const path = join(directory,"skill.md");
  writeFileSync(path,skill);
  const pin = {path,sha256:sha256(skill)};
  const profile = {ownerId:"owner",provider:"codex",model:"fixture",effort:"fixture",memoryRef:"fixture",
    permissionRef:"grant",projectRevision:"baseline"};
  const config = {ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",
    origin:"https://example.invalid",report:{runId:"run_fixture",senderHandle:"term_fixture"},roleProfiles:[
      {...profile,roleId:"ui_ux_pm",botId:"synthetic-ui-bot",displayName:"UI 검토",skills:{"web-design-guidelines":pin}},
      {...profile,roleId:"software_pm",botId:"synthetic-dev-bot",displayName:"개발 PM",skills:{tdd:pin}},
    ]};
  const archive = createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:directory},"owner");
  const tasks=[], chats=[], mail=[], dispatches=[];
  const controls={};
  const deps = {archive,environment:"macos-native",terminalHandle:config.report.senderHandle,callOrca:async (args,bytes)=>{
    const arg = name => args[args.indexOf(name)+1];
    const ok = result => ({ok:true,result});
    if (args[1]==="run-current") return ok({run:{id:config.report.runId,coordinator_handle:config.report.senderHandle}});
    if (args[1]==="task-create") {
      if (controls.failTaskCreate) throw Error("Orca unavailable");
      await controls.duringTaskCreate?.();
      const task={id:"task_fixture"+tasks.length,run_id:"run_fixture",
        task_title:arg("--task-title"),spec:Buffer.from(bytes).toString()};
      tasks.push(task);
      if (controls.loseTaskReceipt) throw Error("Lost task-create receipt");
      return ok({task});
    }
    if (args[1]==="task-list") return ok({tasks});
    if (args[1]==="task-update") {
      const task=tasks.find(t=>t.id===arg("--id"));
      task.status=arg("--status");
      if (args.includes("--result")) task.result=arg("--result");
      return ok({task});
    }
    if (args[1]==="send") {
      const bot=arg("--to").slice(4), target=arg("--chat"), subject=arg("--subject");
      dispatches.push({bot,target,subject});
      await controls.beforeSend?.();
      let chat=chats.find(c=>c.bot===bot && c.id===target && !c.closed);
      if (target==="new") {
        chat={id:"synthetic-chat-"+chats.length,bot,title:"담당 비서: "+subject,entries:[],state:"done"};
        chats.push(chat);
      }
      if (!chat) return {ok:false,error:{code:"bot_chat_closed"}};
      const body=Buffer.from(bytes).toString();
      const message={id:"msg_fixture"+mail.length,to_handle:"orca_session_id:"+chat.id,from_handle:"term_fixture",
        run_id:"run_fixture",type:"handoff",body,subject};
      mail.push(message);
      const request=JSON.parse(body);
      chat.entries.push({role:"user",text:subject+"\n"+body},{role:"assistant",kind:"message",
        text:JSON.stringify({requiredOutputs:Object.fromEntries(request.profile.lock.requiredOutputs.map(
          key=>[key,request.assignment]))})});
      if (controls.loseSendReceipt) throw Error("Lost send receipt");
      return ok({message});
    }
    if (args[1]==="inbox") return ok({messages:controls.hideMail?[]:mail});
    if (args[1]==="chats") return ok({chats:chats.filter(c=>!controls.hideChats && c.bot===arg("--bot")
      && (args.includes("--all") || !c.closed)).map(({id,title,closed})=>({id,title,closed}))});
    if (args[1]==="read") {
      const chat=chats.find(c=>args.includes("orca_session_id:"+c.id));
      return ok({state:chat.state,entries:chat.entries});
    }
    assert.fail("Unexpected Orca command "+args.slice(0,2));
  }};
  const open = () => openRuntime(config,directory,deps);
  return {open,chats,dispatches,controls,tasks};
}

test("reuse-and-isolation · 같은 목표와 역할에서 채팅 ID가 유지되고 다른 목표 또는 역할은 별도다", async () => {
  using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-routing-"));
  const {open,chats,dispatches}=fixture(scratch.path);
  const rt=open();
  const producer=(name,args)=>rt.execute("producer",name,args);
  try {
    await producer("register_goal",goal);
    const initial=await producer("assign_role",job);
    assert.equal(initial.state,"replied");
    const revised={...goal,revision:2,objective:"마이폴리오 자산 그래프 검토"};
    // Existing unbound databases can contain revisions admitted by an earlier release.
    await assert.rejects(producer("register_goal",revised),/verified owner approval/);
    using historical = new DatabaseSync(join(scratch.path,"runtime.sqlite"));
    const {value}=historical.prepare("SELECT value FROM core_goal WHERE goal=? AND revision=1").get(goal.goalId);
    historical.prepare("INSERT INTO core_goal VALUES(?,?,?,?,?)").run("owner","project",goal.goalId,2,
      JSON.stringify({...JSON.parse(value),...revised}));
    const follow={...job,revision:2,assignmentId:"follow"};
    assert.equal((await producer("assign_role",follow)).chat,initial.chat,
      "A later assignment for the same goal and role must reuse its native chat");
    const otherRole=await producer("assign_role",{...follow,assignmentId:"other-role",role:"software_pm",skill:"tdd"});
    const otherGoal={...goal,goalId:"graph-copy"};
    await producer("register_goal",otherGoal);
    const other=await producer("assign_role",{...job,goalId:otherGoal.goalId});
    assert.equal(new Set([initial.chat,otherRole.chat,other.chat]).size,3);
    assert.deepEqual(dispatches.map(d=>d.target),["new",initial.chat,"new","new"]);
    assert.equal(chats.length,3);
    assert.equal(JSON.parse((await producer("collect_role",follow)).reply).requiredOutputs.user_journey,"follow");
  } finally { rt.close(); }
});

test("readable-subject · 과제 요약과 역할이 표시되며 제목이 같은 두 배정을 복구한다", async () => {
  using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-routing-"));
  const {open,chats,dispatches,controls,tasks}=fixture(scratch.path);
  const rt=open();
  const producer=(name,args)=>rt.execute("producer",name,args);
  try {
    controls.loseTaskReceipt=true;
    controls.loseSendReceipt=true;
    controls.hideMail=true;
    await producer("register_goal",goal);
    const first=await producer("assign_role",job);
    await producer("register_goal",{...goal,goalId:"another-graph"});
    const second=await producer("assign_role",{...job,goalId:"another-graph",
      instructions:"Contact person@example.invalid or open https://private.example.invalid/item"});
    assert.deepEqual(dispatches.map(d=>d.subject),["마이폴리오 자산 그래프 · UI 검토","마이폴리오 자산 그래프 · UI 검토"]);
    assert.deepEqual(tasks.map(t=>t.task_title),dispatches.map(d=>d.subject));
    assert.equal(chats[0].title,"담당 비서: 마이폴리오 자산 그래프 · UI 검토");
    assert.equal(first.chat,chats[0].id);
    assert.equal(second.chat,chats[1].id);
    assert.equal(second.state,"replied");
    await producer("register_goal",{...goal,goalId:"wide-graph",objective:"그래프 📈 ".repeat(10).trim()});
    await producer("assign_role",{...job,goalId:"wide-graph"});
    const longSubject=dispatches.at(-1).subject;
    assert.match(longSubject,/^그래프 📈 .+ · UI 검토$/u);
    assert.ok(longSubject.isWellFormed() && longSubject.length<=38,
      "The role must survive Orca's 80-character title with a 40-character sender prefix");
  } finally { rt.close(); }
});

test("legacy-and-concurrent-dispatch · 첫 채팅 확인 전 동시 배정과 영수증 유실을 안전하게 재개한다", async () => {
  using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-routing-"));
  const {open,chats,dispatches,controls,tasks}=fixture(scratch.path);
  const rt=open(), concurrent=open();
  const producer=(name,args)=>rt.execute("producer",name,args);
  const parallel=(name,args)=>concurrent.execute("producer",name,args);
  const sendEntered=Promise.withResolvers(), release=Promise.withResolvers();
  controls.beforeSend=()=>{
    if (dispatches.length===1) {
      sendEntered.resolve();
      return release.promise;
    }
  };
  controls.loseSendReceipt=true;
  controls.hideChats=true;
  controls.hideMail=true;
  const follow={...job,assignmentId:"parallel"};
  let first;
  try {
    await producer("register_goal",goal);
    first=producer("assign_role",job);
    await sendEntered.promise;
    const retry=await parallel("assign_role",job);
    assert.equal(retry.state,"unknown");
    const second=await parallel("assign_role",follow);
    assert.equal(dispatches.length,1,"One new dispatch while the route has no verified chat");
    assert.equal(second.state,"unknown");
    release.resolve();
    assert.equal((await first).state,"unknown");
    chats[0].title="사용자가 바꾼 제목";
    controls.hideChats=false;
    controls.hideMail=false;
    chats[0].state="working";
    assert.equal((await parallel("collect_role",follow)).state,"unknown");
    assert.equal(dispatches.length,1,"A known chat must finish the previous turn before reuse");
    chats[0].state="done";
    const recovered=await parallel("collect_role",follow);
    assert.equal(recovered.chat,chats[0].id);
    assert.equal(recovered.state,"replied");
    assert.equal(JSON.parse(recovered.reply).requiredOutputs.user_journey,"parallel");
    assert.equal(tasks[0].status,"completed","Recovery for the follow-up also settles the original Task");
    const original=await producer("collect_role",job);
    assert.equal(JSON.parse(original.reply).requiredOutputs.user_journey,"first");
    assert.equal(chats.length,1);
    assert.equal(tasks.length,2);
    assert.deepEqual(tasks.map(t=>t.status),["completed","completed"]);
  } finally {
    release.resolve();
    await first?.catch(()=>{});
    rt.close(); concurrent.close();
  }
});

test("legacy-and-concurrent-dispatch · UUID 제목의 기존 매핑은 방이 닫히면 대기하고 다시 열리면 같은 ID를 쓴다", async () => {
  using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-routing-"));
  const {open,chats,dispatches}=fixture(scratch.path);
  let rt=open();
  const producer=(name,args)=>rt.execute("producer",name,args);
  try {
    await producer("register_goal",goal);
    const original=await producer("assign_role",job);
    rt.close();
    // A pre-change row already has a confirmed chat and reply, with its old UUID title and unmarked body.
    const db=new DatabaseSync(join(scratch.path,"runtime.sqlite"));
    try {
      const row=db.prepare("SELECT body FROM runtime_assignment WHERE assignment=?").get(job.assignmentId);
      const {correlationId,...legacyBody}=JSON.parse(row.body);
      db.prepare("UPDATE runtime_assignment SET title=?,body=? WHERE assignment=?")
        .run("Agent-One 12345678-1234-1234-1234-1234567890ab",JSON.stringify(legacyBody),job.assignmentId);
    } finally { db.close(); }
    rt=open();
    chats[0].title="담당 비서: Agent-One 12345678-1234-1234-1234-1234567890ab";
    chats[0].closed=true;
    const follow={...job,assignmentId:"after-close"};
    assert.equal((await producer("assign_role",follow)).state,"blocked");
    assert.equal(dispatches.length,1,"Closed mapped chats must neither be mailed nor replaced");
    chats[0].closed=false;
    assert.equal((await producer("collect_role",follow)).chat,original.chat);
    assert.equal(chats.length,1);
    assert.equal(JSON.parse((await producer("collect_role",job)).reply).requiredOutputs.user_journey,"first");
  } finally { rt.close(); }
});

// task-create가 한 번 실패하면 배정이 never_sent로 남던 문제(Item 187). 같은 배정 ID로 다시 부르면 빠진 Task를 만들어 보낸다.
test("lost-task-create · Task 생성이 실패한 배정은 같은 ID로 다시 불러 보내고 Task를 한 번만 만든다", async () => {
  using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-routing-"));
  const {open,dispatches,controls,tasks}=fixture(scratch.path);
  const rt=open();
  const producer=(name,args)=>rt.execute("producer",name,args);
  try {
    await producer("register_goal",goal);
    controls.failTaskCreate=true;
    const lost=await producer("assign_role",job);
    assert.equal(lost.state,"unknown");
    assert.match(lost.reason ?? "",/Task/u,"The result must say why nothing was sent: "+JSON.stringify(lost));
    assert.equal(dispatches.length,0);
    controls.failTaskCreate=false;
    const retried=await producer("assign_role",job);
    assert.equal(retried.state,"replied",JSON.stringify(retried));
    assert.equal(tasks.length,1);
    assert.equal(dispatches.length,1);
    const again=await producer("assign_role",job);
    assert.equal(again.state,"replied");
    assert.equal(tasks.length,1,"A repeated call must not create another Task");
  } finally { rt.close(); }
});

// collect_role만 불러서는 Task를 만들지 않는다. 자리 확인을 거치는 assign_role을 같은 ID로 다시 부를 때만 만든다(PR 206 권고).
test("lost-task-create · collect_role은 빠진 Task를 만들지 않고 assign_role 재호출만 만든다", async () => {
  using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-routing-"));
  const {open,controls,tasks,dispatches}=fixture(scratch.path);
  const rt=open();
  const producer=(name,args)=>rt.execute("producer",name,args);
  try {
    await producer("register_goal",goal);
    controls.failTaskCreate=true;
    assert.equal((await producer("assign_role",job)).state,"unknown");
    controls.failTaskCreate=false;
    const collected=await producer("collect_role",job);
    assert.equal(collected.state,"unknown");
    assert.equal(tasks.length,0,"collect_role must not create a Task");
    assert.equal(dispatches.length,0);
    assert.equal((await producer("assign_role",job)).state,"replied");
    assert.equal(tasks.length,1);
  } finally { rt.close(); }
});

// 동시에 이어받은 호출이 먼저 Task를 기록했으면 방금 만든 Task는 쓰지 않고 blocked로 닫는다(PR 206 권고).
test("lost-task-create · 경쟁에서 진 호출이 만든 Task는 blocked로 닫고 먼저 기록된 Task를 쓴다", async () => {
  using scratch=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"agent-one-routing-"));
  const {open,controls,tasks}=fixture(scratch.path);
  const rt=open();
  const producer=(name,args)=>rt.execute("producer",name,args);
  try {
    await producer("register_goal",goal);
    controls.failTaskCreate=true;
    assert.equal((await producer("assign_role",job)).state,"unknown");
    controls.failTaskCreate=false;
    // 두 번째 task-create가 진행되는 사이 다른 호출이 같은 배정에 이미 Task를 기록한 상황이다.
    controls.duringTaskCreate=async()=>{
      controls.duringTaskCreate=undefined;
      tasks.push({id:"task_winner",run_id:"run_fixture",task_title:"winner",spec:"winner"});
      using db=new DatabaseSync(join(scratch.path,"runtime.sqlite"));
      db.prepare("UPDATE runtime_assignment SET native_task=? WHERE assignment=?").run("task_winner",job.assignmentId);
    };
    await producer("assign_role",job);
    const orphan=tasks.find(task=>task.id!=="task_winner");
    assert.ok(orphan,"The losing call created its own Task");
    assert.equal(orphan.status,"blocked");
    assert.match(orphan.result ?? "",/Agent-One/u);
    using db=new DatabaseSync(join(scratch.path,"runtime.sqlite"));
    assert.equal(db.prepare("SELECT native_task FROM runtime_assignment WHERE assignment=?").get(job.assignmentId).native_task,"task_winner");
  } finally { rt.close(); }
});
