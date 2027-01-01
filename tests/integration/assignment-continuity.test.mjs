// 회수하지 않은 회신, 뒤늦은 후속 연결, 끊긴 대화와 공급자 변경에서 업무가 이어지는지 확인한다.
import assert from "node:assert/strict";
import {mkdtempDisposableSync,readFileSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import test from "node:test";
import { releaseRule, itemRule } from "../../packages/core/assignment-continuity.mts";
import {mailTime} from "../../packages/runtime/assignments.mjs";
import {createFormalWorkflowFixture} from "./formal-workflow-fixture.mjs";

async function open(t) {
  const directory=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"assignment-continuity-"));
  const fixture=createFormalWorkflowFixture(directory.path,"synthetic continuity");
  const runtime=fixture.open(fixture.origin);
  t.after(()=>{runtime.close(); directory.remove();});
  const call=(name,input)=>runtime.execute("producer",name,input);
  const goal={goalId:"release",revision:1,objective:"Release the feature",requiredTestIds:["works","looks-right"]};
  await call("register_chat_goal",{...goal,chatId:fixture.origin});
  const job=(id,extra={},role="software_pm")=>({...fixture.job(goal,role,id),...extra});
  const at=id=>({goalId:goal.goalId,revision:1,assignmentId:id});
  const status=async()=>(await call("goal_status",{goalId:goal.goalId})).unfinished;
  const link=(id,successorId,reason="The later repair fixed the same receiver")=>call("link_followup",{...at(id),successorId,reason});
  const sql=(statement,...values)=>{
    using db=new DatabaseSync(join(directory.path,"runtime.sqlite"));
    return db.prepare(statement).run(...values);
  };
  const query=(statement,...values)=>{
    using db=new DatabaseSync(join(directory.path,"runtime.sqlite"));
    return db.prepare(statement).all(...values);
  };
  return {fixture,call,goal,job,at,status,link,sql,query};
}

test("release rules ask for one walk from the first action to the last result",()=>{
  assert.match(releaseRule,/once from the first thing a person does to the last result[^.]*release\.tests/);
  assert.match(releaseRule,/postDeployCheck \([^)]*first presses or sends to the last result/);
});

test("the guidance does not promise a further assignment for the next step of one fix",()=>{
  const read=file=>readFileSync(new URL("../../"+file,import.meta.url),"utf8");
  assert.doesNotMatch(itemRule,/next stage/);
  assert.doesNotMatch(read("profiles/roles/ot/SOUL.template.md"),/다음 단계는 새 배정/);
  assert.doesNotMatch(read("packages/runtime/mcp.mjs"),/for a new step in the same goal/);
  const secretary=read("profiles/roles/secretary/SOUL.template.md");
  assert.doesNotMatch(secretary,/다음 단계는 `continueFrom`/);
  assert.match(secretary,/수정 하나는 배정 하나[^\n]*`followUp`[^\n]*`continueFrom`/);
  assert.match(secretary,/배포 Item 뒤에 서지 않[^.]*첫 배정에서 배포 준비까지[^.]*승인 기준은 같다/);
  for (const [sentence,reason] of [[/작은 요청은 목록에 더해[^\n]*?한 번 더 맡긴다[^.]*\./,"owner_added"],[/배포 뒤 확인은 같은 대화에[^.]*\./,"after_deploy"],
    [/`takeIn`으로 함께 내보낸다[^.]*\./,"owner_added"],[/그 Item에서 고쳐 다시 배포한다[^.]*\./,"failed"]])
    assert.match(secretary.match(sentence)?.[0] ?? "",new RegExp("`"+reason+"`"),reason);
  const progress=read("packages/runtime/item-progress.mjs");
  for (const guidance of ["실패한 단계의 원인을 해결할 담당","남은 일이 있으면 담당을 배정해","직접 이어가거나 담당을 배정","개발 PM 배정 하나로 지금 맡기세요","assign_role로 배정하세요","남은 일을 나누거나 방법을 바꿔","따로 할 수 있는 일이 있으면 지금 배정"])
    assert.match(progress.split("\n").find(line=>line.includes(guidance)) ?? "",/followUpNote/,guidance);
  assert.doesNotMatch(progress,/다음 단계 준비/);
});

test("a reply that reached the mailbox counts without collect_role",async t=>{
  const {fixture,call,goal,job,status}=await open(t);
  await call("assign_role",job("first"));
  assert.deepEqual((await status()).map(({assignmentId,state})=>({assignmentId,state})),[{assignmentId:"first",state:"no_reply"}]);
  fixture.reply("first");
  assert.deepEqual(await status(),[]);
  const [first]=(await call("goal_status",{goalId:goal.goalId})).assignments;
  assert.equal(first.replied,1);
  assert.equal(fixture.tasks[0].status,"completed");
  assert.equal(fixture.handoffAttempts.length,1);
});

test("an assignment records when it was sent and when its reply reached the mailbox",async t=>{
  const {fixture,call,job,at,query}=await open(t);
  const before=Date.now();
  await call("assign_role",job("first"));
  const times=()=>({...query("SELECT sending_at,replied_at FROM runtime_assignment WHERE assignment='first'")[0]});
  assert.equal(times().replied_at,null);
  // 비서가 늦게 수집해도 메일이 도착한 시각을 적는다.
  const arrived=before+90_000;
  fixture.reply("first",{},undefined,"ready",arrived);
  await call("collect_role",at("first"));
  await call("collect_role",at("first"));
  assert.ok(times().sending_at>=before);
  assert.equal(times().replied_at,arrived);
});

test("a mail time without a time zone is read as UTC on any PC",()=>{
  const utc=Date.UTC(2026,11,25,16,41,17);
  for (const written of ["2026-12-25 16:41:17","2026-12-25T16:41:17","2026-12-25T16:41:17.000Z","2026-12-26T01:41:17+09:00"]) assert.equal(mailTime(written),utc);
  assert.ok(Number.isNaN(mailTime(undefined)));
});

test("an assignment states the time earlier ones took, once there are enough of them",async t=>{
  const {fixture,call,job,at,sql,query}=await open(t);
  await call("assign_role",job("first"));
  assert.equal(fixture.handoff("first").spec.timeAllotted,undefined);
  fixture.reply("first");
  await call("collect_role",at("first"));
  const columns=query("PRAGMA table_info(runtime_assignment)").map(({name})=>name).filter(name=>name!=="assignment");
  for (const id of ["e1","e2","e3","e4"])
    sql(`INSERT INTO runtime_assignment(assignment,${columns}) SELECT ?,${columns} FROM runtime_assignment WHERE assignment='first'`,id);
  sql("UPDATE runtime_assignment SET sending_at=1000,replied_at=1000+rowid*600000");
  await call("assign_role",job("second",{separateChat:true}));
  const {timeAllotted,timeRule}=fixture.handoff("second").spec;
  assert.deepEqual(timeAllotted,{typicalMinutes:30,limitMinutes:40,samples:5});
  assert.match(timeRule,/never skip or narrow a test/);
});

test("finish collects arrived replies and names what is still open",async t=>{
  const {fixture,call,goal,job}=await open(t);
  const {candidate}=await call("submit",{...goal,files:[{path:"result.txt",base64:Buffer.from("done").toString("base64")}]});
  await call("assign_role",job("answered"));
  await call("assign_role",job("open",{separateChat:true}));
  fixture.reply("answered");
  const result=await call("finish",{...candidate,unresolved:0});
  assert.equal(result.reason,"role-outputs");
  assert.deepEqual(result.assignments,["open"]);
  assert.equal(result.details[0].state,"no_reply");
  fixture.reply("open");
  assert.notEqual((await call("finish",{...candidate,unresolved:0})).reason,"role-outputs");
});

test("a finished later assignment closes an earlier blocked one only with proof",async t=>{
  const {fixture,call,job,at,status,link}=await open(t);
  await call("assign_role",job("blocked"));
  await assert.rejects(link("blocked","later"),/two specialist assignments/);
  await call("assign_role",job("later",{separateChat:true}));
  await assert.rejects(link("blocked","later"),/may still be working/);
  fixture.reply("blocked",{},undefined,"blocked");
  await call("collect_role",at("blocked"));
  await assert.rejects(link("blocked","later"),/finished result from the successor/);
  fixture.reply("later");
  await call("collect_role",at("later"));
  await assert.rejects(link("later","blocked"),/later assignment/);
  await assert.rejects(link("blocked","later"," "),/State in reason/);
  assert.deepEqual((await status()).map(row=>[row.assignmentId,row.state]),[["blocked","blocked"]]);
  assert.equal((await link("blocked","later")).state,"linked");
  assert.equal((await link("blocked","later")).state,"linked");
  assert.deepEqual(await status(),[]);
  assert.equal((await call("collect_role",at("blocked"))).state,"stale");
  await assert.rejects(call("reassign_role",job("again",{supersedes:"blocked"})),/Invalid predecessor/);
});

test("a successor with other criteria or another role cannot be linked, and older rows rely on the role",async t=>{
  const {fixture,call,goal,job,at,link,sql}=await open(t);
  await call("assign_role",job("blocked"));
  fixture.reply("blocked",{},undefined,"blocked");
  await call("assign_role",job("screens",{criteria:["looks-right"],separateChat:true}));
  fixture.reply("screens");
  await call("goal_status",{goalId:goal.goalId});
  await assert.rejects(link("blocked","screens"),/does not serve these criteria: works/);
  await call("assign_role",job("review",{},"audit_pm"));
  assert.equal(fixture.handoff("review").spec.premiseRule,undefined);
  fixture.reply("review",{},undefined,"blocked");
  await call("collect_role",at("review"));
  await call("assign_role",job("own",{separateChat:true}));
  fixture.reply("own");
  await call("collect_role",at("own"));
  await assert.rejects(link("review","own"),/same role/);
  sql("UPDATE runtime_assignment SET body=json_remove(body,'$.criteria') WHERE assignment='blocked'");
  // Assignments from releases before criteria name none, so the same role and the reason decide.
  assert.equal((await link("blocked","own")).state,"linked");
  await call("assign_role",fixture.job(goal,"ot"));
  fixture.reply("ot",{},undefined,"blocked");
  await call("collect_role",at("ot"));
  await assert.rejects(link("ot","screens"),/independent OT result/);
});

test("work for an earlier candidate is settled by the same role's finished work on the current one",async t=>{
  const {fixture,call,goal,job,at,status,link}=await open(t);
  const files=text=>[{path:"result.txt",base64:Buffer.from(text).toString("base64")}];
  const {candidate}=await call("submit",{...goal,files:files("first")});
  await call("assign_role",job("early"));
  await call("assign_role",{...fixture.job(goal,"ot","early-ot"),separateChat:true});
  const current=(await call("replace_candidate",{...goal,previousCandidateSha256:candidate.candidateSha256,files:files("second")})).candidate;
  fixture.reply("early");
  assert.equal((await call("collect_role",at("early"))).state,"stale");
  assert.deepEqual((await status()).map(row=>[row.assignmentId,row.state]),[["early","earlier_candidate"],["early-ot","earlier_candidate"]]);
  await call("assign_role",job("late",{separateChat:true}));
  await assert.rejects(link("early","late"),/finished result from the successor/);
  fixture.reply("late");
  await call("collect_role",at("late"));
  assert.equal((await link("early","late")).state,"linked");
  await assert.rejects(link("early-ot","late"),/same role/);
  await call("assign_role",{...fixture.job(goal,"ot","late-ot"),separateChat:true});
  fixture.reply("late-ot",{candidate_id:current.candidateSha256,verdict:"PASS",evidence_refs:["ot:late"]});
  // Without a registered verdict, the current OT reply is not finished and cannot settle the earlier one.
  assert.equal((await call("collect_role",at("late-ot"))).outputReview.state,"blocked");
  await assert.rejects(link("late-ot","early-ot"),/earlier candidate/);
  await assert.rejects(link("early-ot","late-ot"),/finished result from the successor/);
});

test("library work on the current candidate is never settled by another library result",async t=>{
  const {fixture,call,goal,at,link}=await open(t);
  await call("assign_role",fixture.job(goal,"wiki","lookup"));
  fixture.reply("lookup",{},undefined,"blocked");
  await call("collect_role",at("lookup"));
  await call("assign_role",{...fixture.job(goal,"wiki","other"),separateChat:true});
  fixture.reply("other");
  await call("collect_role",at("other"));
  await assert.rejects(link("lookup","other"),/names no criteria/);
});

test("a handoff that was never delivered is replaced and cannot be sent afterwards",async t=>{
  const {fixture,call,job,at,status}=await open(t);
  await call("assign_role",job("first"));
  fixture.reply("first");
  await call("collect_role",at("first"));
  fixture.interruptBeforeNative("task-create",()=>{ fixture.handoff("first").closed=true; });
  const stuck=await call("assign_role",job("stuck",{continueFrom:"first"}));
  assert.equal(stuck.state,"blocked");
  assert.match(stuck.reason,/reassign_role/);
  assert.equal((await status())[0].state,"never_sent");
  assert.equal((await call("reassign_role",job("replacement",{supersedes:"stuck"}))).state,"sent");
  assert.equal(fixture.tasks.find(task=>JSON.parse(task.spec).assignment==="stuck").status,"blocked");
  assert.equal(fixture.handoff("replacement").spec.previousWork.assignmentId,"first");
  fixture.handoff("first").closed=false;
  assert.equal((await call("collect_role",at("stuck"))).state,"stale");
  assert.equal(fixture.handoff("stuck"),undefined);
  fixture.reply("replacement");
  assert.deepEqual(await status(),[]);
});

test("a closed chat continues in a new chat with the specialist's handoff",async t=>{
  const {fixture,call,job,at}=await open(t);
  await call("assign_role",job("first"));
  const first=fixture.handoff("first");
  assert.equal(first.spec.handoffFile,"handoff/first.md");
  assert.match(first.spec.teamRule,/dev-scout[\s\S]*dev-builder[\s\S]*dev-reviewer/u);
  assert.match(first.spec.workspaceRule,/\.worktrees\/<name>[\s\S]*\.agent-one\/<assignment>\/[\s\S]*C:\\wt/u);
  assert.match(first.spec.tempRule,/\.agent-one\/<assignment>\/tmp\/[\s\S]*\.git\/info\/exclude[\s\S]*delete only the ones you made/u);
  // PM 대화는 운영 쓰기를 실행하지 않고 스크립트와 sha256을 회신한다(2026-12-19 Item 153).
  assert.match(first.spec.operationRule,/Never run writes to the NAS[\s\S]*operationScripts[\s\S]*sha256/u);
  assert.match(first.spec.operationRule,/operationTemplates[\s\S]*\{\{AGENT_ONE_CANDIDATE\}\}/u);
  assert.match(first.spec.itemRule,/Do not open a new Item[\s\S]*mark it done/u);
  assert.match(first.spec.premiseRule,/미확인 전제[\s\S]*hold together/u);
  assert.equal(first.spec.previousWork,undefined);
  fixture.reply("first");
  const sent=JSON.parse(fixture.mail.at(-1).body);
  fixture.mail.at(-1).body=JSON.stringify({...sent,handoff:"Branch work/receiver. Next: run the receiver test.",files:[{path:"a",base64:"AAAA"}]});
  await call("collect_role",at("first"));
  first.closed=true;
  assert.equal((await call("assign_role",job("second",{continueFrom:"first"}))).state,"sent");
  const second=fixture.handoff("second");
  assert.notEqual(second.id,first.id);
  assert.equal(second.spec.newChat,"closed");
  assert.deepEqual(second.spec.previousWork,{assignmentId:"first",instructions:"Release the feature",handoffFile:"handoff/first.md",
    disposition:"ready",handoff:"Branch work/receiver. Next: run the receiver test."});
  fixture.reply("second");
  await call("collect_role",at("second"));
  await call("assign_role",job("third"));
  assert.equal(fixture.handoff("third").spec.newChat,undefined);
  assert.equal(fixture.handoff("third").spec.previousWork,undefined);
});

// 같은 Item의 배정이 한 대화에 계속 쌓이면 문맥이 커지므로, 회신한 배정이 다섯 개가 된 대화는 새 대화로 넘긴다.
test("a chat that already answered five assignments hands the next one to a new chat",async t=>{
  const {fixture,call,job,at,sql,query}=await open(t);
  await call("assign_role",job("first"));
  fixture.reply("first");
  await call("collect_role",at("first"));
  const columns=query("PRAGMA table_info(runtime_assignment)").map(({name})=>name).filter(name=>name!=="assignment");
  // 같은 대화가 앞서 회신한 배정 네 개를 더 둔다.
  for (const id of ["e1","e2","e3","e4"])
    sql(`INSERT INTO runtime_assignment(assignment,${columns}) SELECT ?,${columns} FROM runtime_assignment WHERE assignment='first'`,id);
  assert.equal((await call("assign_role",job("second"))).state,"sent");
  const second=fixture.handoff("second");
  assert.equal(second.spec.newChat,"long_chat");
  assert.equal(second.spec.previousWork.assignmentId,"e4");
  fixture.reply("second");
  await call("collect_role",at("second"));
  await call("assign_role",job("third"));
  assert.equal(fixture.handoff("third").spec.newChat,undefined);
});

test("a changed provider opens a new chat and an unchanged one keeps the conversation",async t=>{
  const {fixture,call,job,at,sql}=await open(t);
  await call("assign_role",job("first"));
  fixture.reply("first");
  await call("collect_role",at("first"));
  fixture.provider("claude");
  sql("UPDATE runtime_assignment SET snapshot=json_set(snapshot,'$.observed.provider','codex') WHERE assignment='first'");
  await call("assign_role",job("second",{continueFrom:"first"}));
  const second=fixture.handoff("second");
  assert.equal(second.spec.newChat,"provider_changed");
  assert.equal(second.spec.previousWork.assignmentId,"first");
  assert.match(second.spec.previousWork.handoff,/Observed in the synthetic project/);
  fixture.reply("second");
  await call("collect_role",at("second"));
  await call("assign_role",job("third",{continueFrom:"second"}));
  assert.equal(fixture.handoff("third").spec.newChat,undefined);
});

test("work whose chat ended without a reply can move to a successor, running work cannot",async t=>{
  const {fixture,call,job,at}=await open(t);
  await call("assign_role",job("first"));
  await assert.rejects(call("reassign_role",job("second",{supersedes:"first"})),/Collect a blocked or incomplete handoff/);
  fixture.handoff("first").closed=true;
  assert.equal((await call("reassign_role",job("second",{supersedes:"first"}))).state,"sent");
  const {spec}=fixture.handoff("second");
  assert.equal(spec.newChat,"ended_without_reply");
  assert.equal(spec.previousWork.disposition,"no_reply");
  assert.equal(spec.previousWork.handoffFile,"handoff/first.md");
  fixture.reply("first");
  assert.equal((await call("collect_role",at("first"))).state,"stale");
});

test("a chain of replacements carries the card of the last assignment that answered",async t=>{
  const {fixture,call,job,at}=await open(t);
  await call("assign_role",job("first"));
  fixture.reply("first",{},undefined,"blocked");
  const sent=JSON.parse(fixture.mail.at(-1).body);
  fixture.mail.at(-1).body=JSON.stringify({...sent,handoff:"Branch work/a. Next: step 3."});
  await call("collect_role",at("first"));
  await call("reassign_role",job("second",{supersedes:"first"}));
  // The second assignment continued in the first chat, which then closed without its reply.
  fixture.handoff("first").closed=true;
  assert.equal((await call("reassign_role",job("third",{supersedes:"second"}))).state,"sent");
  const {spec}=fixture.handoff("third");
  assert.equal(spec.newChat,"ended_without_reply");
  assert.equal(spec.previousWork.assignmentId,"first");
  assert.equal(spec.previousWork.handoff,"Branch work/a. Next: step 3.");
});

test("independent OT never receives the specialist's earlier work",async t=>{
  const {fixture,call,goal,at}=await open(t);
  await call("assign_role",fixture.job(goal,"ot"));
  fixture.reply("ot",{},undefined,"blocked");
  await call("collect_role",at("ot"));
  await call("reassign_role",{...fixture.job(goal,"ot","retest"),supersedes:"ot"});
  const {spec}=fixture.handoff("retest");
  assert.equal(spec.previousWork,undefined);
  assert.equal(spec.handoffFile,undefined);
});

test("the tier is recorded and deep work states its question",async t=>{
  const {fixture,call,goal,job,at}=await open(t);
  await assert.rejects(call("assign_role",job("deep",{tier:"deep"})),/State in tierReason/);
  await assert.rejects(call("assign_role",job("deep",{tier:"max"})),/Invalid assignment tier/);
  const tierReason="Which lock blocks the writer? The standard attempt ruled out the index.";
  await call("assign_role",job("deep",{tier:"deep",tierReason}));
  await call("assign_role",job("plain",{separateChat:true}));
  assert.equal(fixture.handoff("deep").spec.tierReason,tierReason);
  await assert.rejects(call("assign_role",job("critical",{tier:"critical"})),/수석연구원/);
  // A reason alone does not open the top grade: the code needs the deep assignment that could not settle the question.
  const basis="The 책임연구원 could not decide which rule wins, and the leverage rule needs the deepest judgment.";
  await assert.rejects(call("assign_role",job("critical",{tier:"critical",separateChat:true,tierReason:basis})),/tierBasis/);
  await assert.rejects(call("assign_role",job("critical",{tier:"critical",separateChat:true,tierReason:basis,tierBasis:"missing"})),/no assignment named missing/);
  await assert.rejects(call("assign_role",job("critical",{tier:"critical",separateChat:true,tierReason:basis,tierBasis:"plain"})),/not a deep assignment/);
  await assert.rejects(call("assign_role",job("critical",{tier:"critical",separateChat:true,tierReason:basis,tierBasis:"deep"})),/has not reported back/);
  fixture.reply("deep",{},undefined,"blocked");
  await call("collect_role",at("deep"));
  await call("assign_role",job("critical",{tier:"critical",separateChat:true,tierReason:basis,tierBasis:"deep"}));
  assert.equal(fixture.handoff("critical").spec.tier,"critical");
  assert.equal(fixture.handoff("critical").spec.tierBasis,"deep");
  assert.deepEqual((await call("goal_status",{goalId:goal.goalId})).assignments.map(({assignment,tier})=>[assignment,tier]),
    [["critical","critical"],["deep","deep"],["plain","standard"]]);
});

// 비서 대화가 보내는 도중 끊기면 sending만 남아 다시 보내지도, 교체하지도, 닫지도 못했다(2026-12-23 Item 250).
async function interrupted(t) {
  const opened=await open(t);
  // 업무 제목이 있어야 배정마다 다른 이름이 붙어 다른 배정의 전달과 구분된다.
  const cut=opened.job("cut",{taskTitle:"Release the feature"});
  opened.fixture.interruptHandoff();
  assert.equal((await opened.call("assign_role",cut)).state,"unknown");
  const settle=()=>opened.sql("UPDATE runtime_assignment SET sending_at=sending_at-60000 WHERE assignment='cut'");
  return {...opened,settle,cut};
}

test("보내다 끊긴 배정은 전달된 적이 없을 때 같은 ID로 다시 보낸다",async t=>{
  const {fixture,call,cut,at,settle}=await interrupted(t);
  assert.equal((await call("assign_role",cut)).state,"unknown","A send that may still be running must not repeat");
  assert.equal(fixture.handoffAttempts.length,1);
  settle();
  assert.match((await call("collect_role",at("cut"))).reason,/link_followup/u);
  assert.equal(fixture.handoffAttempts.length,1,"collect_role must not send again");
  assert.equal((await call("assign_role",cut)).state,"sent");
  assert.equal(fixture.handoffAttempts.length,2);
  assert.equal(fixture.tasks.length,1);
});

test("보내다 끊긴 배정은 새 배정으로 교체할 수 있다",async t=>{
  const {call,job,status,settle,fixture}=await interrupted(t);
  settle();
  assert.equal((await call("reassign_role",job("next",{supersedes:"cut"}))).state,"sent");
  fixture.reply("next");
  assert.deepEqual(await status(),[]);
});

test("보내다 끊긴 배정은 같은 일을 끝낸 뒤 배정에 연결해 닫는다",async t=>{
  const {fixture,call,job,status,link,settle,query}=await interrupted(t);
  settle();
  await call("assign_role",job("other",{separateChat:true,taskTitle:"Release the feature"}));
  await assert.rejects(link("cut","other"),/finished result from the successor/);
  assert.equal(query("SELECT sending FROM runtime_assignment WHERE assignment='cut'")[0].sending,1,"A refused link must leave the assignment as it was");
  fixture.reply("other");
  await call("collect_role",{goalId:"release",revision:1,assignmentId:"other"});
  assert.equal((await link("cut","other")).state,"linked");
  assert.deepEqual(await status(),[]);
});

test("영수증만 잃고 전달된 배정과 메일을 다 읽지 못한 배정은 다시 보내지 않는다",async t=>{
  const {fixture,call,job,sql}=await open(t);
  fixture.loseNextHandoff();
  await call("assign_role",job("delivered"));
  sql("UPDATE runtime_assignment SET chat=NULL,message=NULL,sending_at=0");
  await call("assign_role",job("delivered"));
  assert.equal(fixture.handoffAttempts.length,1);
  const cut=await interrupted(t);
  cut.settle();
  cut.fixture.onHistoryRead(()=>({hasMore:true}));
  assert.equal((await cut.call("assign_role",cut.cut)).state,"unknown");
  assert.equal(cut.fixture.handoffAttempts.length,1);
});
