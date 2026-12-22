// 역할 답변 복구와 병렬 작업의 판본 경계를 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync,realpathSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

for (const wakeRoute of ["chat","coordinator-run"]) test("secretary reconciles a wake delivered to the "+wakeRoute+" mailbox", async () => {
  using tmp=mkdtempDisposableSync(join(realpathSync.native(tmpdir()),"secretary-mail-"));
  const bytes=Buffer.from("synthetic skill"), path=join(tmp.path,"skill.md");
  writeFileSync(path,bytes);
  const binding=role=>({ownerId:"owner",roleId:role,botId:"synthetic-bot-"+role.replaceAll("_","-"),provider:"codex",model:"fixture",
    effort:"fixture",displayName:role,memoryRef:"fixture",permissionRef:"grant",projectRevision:"r1",skills:{[role==="wiki"?"obsidian-markdown":role==="ot"?"product-acceptance":"tdd"]:{path,sha256:sha256(bytes)}}});
  const cfg={ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",
    origin:"https://example.invalid",report:{runId:"run_test",senderHandle:"term_test"},roleProfiles:["secretary","software_pm","wiki","ot"].map(binding)};
  const chats=[],mail=[];
  let requests=0, inboxReads=0;
  const origin="synthetic-secretary-chat";
  let reportText;
  let stageWithoutSend=false, closeBeforeDelivery=false;
  const deps={archive:createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:tmp.path},"owner"),
    environment:"macos-native",terminalHandle:"term_test",callOrca:async(args,body)=>{
      const arg=flag=>args[args.indexOf(flag)+1];
      switch(args[1]){
        case "run-current":return {ok:true,result:{run:{id:"run_test",coordinator_handle:"term_test"}}};
        case "task-create":return {ok:true,result:{task:{id:"task_fixture"+chats.length,run_id:"run_test"}}};
        case "chats":return {ok:true,result:{chats:arg("--bot")===binding("secretary").botId?[{id:origin,title:"여행"}]:chats}};
        case "rename":{
          const chat=chats.find(chat=>chat.id===arg("--session"));
          chat.title=arg("--name");
          return {ok:true,result:{sessionId:chat.id,title:chat.title}};
        }
        case "send":{
          if(arg("--type")==="status"){
            mail.push({id:"msg_official",run_id:"run_test",from_handle:arg("--from"),to_handle:"orca_session_id:"+arg("--chat"),
              type:"status",subject:arg("--subject"),body:Buffer.from(body).toString()});
            return {ok:true,result:{messageId:"msg_official"}};
          }
          if(arg("--subject").startsWith("Resume ")){
            mail.push({id:"msg_wake",run_id:wakeRoute==="chat"?"run_test":"run_origin",from_handle:arg("--from"),
              to_handle:wakeRoute==="chat"?"orca_session_id:"+arg("--chat"):"run:run_origin",
              type:arg("--type"),subject:arg("--subject"),body:Buffer.from(body).toString()});
            for(let i=0;i<100;i++) mail.push({id:"msg_chat"+i,run_id:"run_test",to_handle:"orca_session_id:"+origin});
            throw Error("Wake stored, response lost");
          }
          const route=arg("--chat");
          const id=route==="new" ? "synthetic-worker-chat-"+chats.length : route;
          const request="msg_request"+requests++;
          if (route==="new") chats.push({id,title:arg("--subject")});
          mail.push({id:request,run_id:"run_test",from_handle:arg("--from"),to_handle:"orca_session_id:"+id,
            type:"handoff",subject:arg("--subject"),body:Buffer.from(body).toString()});
          if (requests===1) throw Error("Original handoff stored, response lost");
          return {ok:true,result:{messageId:request}};
        }
        case "read":return {ok:true,result:{state:"done",entries:[{kind:"message",role:"assistant",
          text:args.includes("orca_session_id:"+origin) ? reportText ?? "NO_REPLY" : "NO_REPLY"}]}};
        case "inbox":inboxReads+=1; return {ok:true,result:{messages:mail.filter(m=>m.run_id===arg("--run") &&
          (!args.includes("--terminal") || m.to_handle===arg("--terminal")))
          .slice(-Number(arg("--limit"))).reverse()}};
        case "task-update":return {ok:true,result:{task:{id:arg("--id"),status:arg("--status")}}};
        default:return {ok:true,result:{tasks:[]}};
      }
    }};
  deps.callOrca.prepare=async args=>{
    if (closeBeforeDelivery && args[1]==="task-create") chats[0].closed=true;
    if (stageWithoutSend && args[1]==="send") throw Error("Stage fixture without sending the handoff");
    return args;
  };
  const rt=openRuntime(cfg,tmp.path,deps),call=(name,args)=>rt.execute("producer",name,args);
  const goal={goalId:"flow",revision:1,objective:"Deliver exact bytes",requiredTestIds:["exact-bytes"]};
  const pm={goalId:"flow",revision:1,assignmentId:"pm",role:"software_pm",skill:"tdd",criteria:["exact-bytes"],instructions:"Deliver report.txt",taskTitle:"인터뷰 진행률 수정"};
  try {
    await call("register_chat_goal",{...goal,chatId:origin});
    assert.equal((await call("assign_role",pm)).state,"unknown");
    const request=mail[0];
    assert.match(chats[0].title,/^\[개발\] 여행 · 인터뷰 진행률 수정 · [a-f0-9]{8}$/);
    const blockedFields=Object.fromEntries(JSON.parse(request.body).profile.lock.requiredOutputs.map(k=>[k,"Observed"]));
    blockedFields.subsystem_str={status:"BLOCKED",blocker:"No approved path"};
    for(let i=0;i<100;i++) mail.push({id:"msg_worker"+i,run_id:"run_test",to_handle:request.to_handle});
    const reply={id:"msg_reply1",run_id:"run_test",type:"status",to_handle:"run:run_test",from_handle:"orca_session_id:"+chats[0].id,
      thread_id:request.id,payload:JSON.stringify({requestId:request.id,botAnswer:{}}),
      body:JSON.stringify({requiredOutputs:blockedFields})};
    mail.push({...reply,id:"msg_impostor",from_handle:"orca_session_id:wrong-worker"});
    assert.notEqual((await call("collect_role",pm)).state,"replied");
    mail.push({...reply,id:"msg_ack1",body:"I accepted the handoff."});
    assert.notEqual((await call("collect_role",pm)).state,"replied");
    await rt.reconcileWakes();
    assert.equal(mail.filter(m=>m.id==="msg_wake").length,0);
    mail.push(reply);
    mail.push({...reply,id:"msg_ack",body:"I accepted the handoff."});
    for(let i=0;i<99;i++) mail.push({id:"msg_other"+i,run_id:"run_test",to_handle:"run:run_test"});
    await Promise.all([rt.reconcileWakes(),rt.reconcileWakes()]);
    await rt.reconcileWakes();
    const wakes=mail.filter(m=>m.id==="msg_wake");
    assert.equal(wakes.length,1);
    if (wakeRoute==="coordinator-run") {
      const answer={id:"msg_answer",type:"status",run_id:"run_test",to_handle:"run:run_test",
        from_handle:"orca_session_id:"+origin,subject:"Re: "+wakes[0].subject,thread_id:wakes[0].id,
        payload:JSON.stringify({requestId:wakes[0].id,botAnswer:{}})};
      mail.push({...answer,from_handle:"orca_session_id:another-chat"}, {...answer,thread_id:"msg_other"});
      await rt.reconcileWakes();
      assert.equal((await call("goal_status",goal)).assignments.find(a=>a.assignment===pm.assignmentId).wake,"unknown");
      // 답이 없는 알림을 매번 다시 읽지 않고 간격을 늘리며, 때가 되면 다시 확인한다.
      for(let i=0;i<10;i++) await rt.reconcileWakes();
      mail.push(answer);
      inboxReads=0;
      await rt.reconcileWakes();
      assert.equal(inboxReads,0);
      using db=new DatabaseSync(join(tmp.path,"runtime.sqlite"));
      assert.equal(db.prepare("UPDATE runtime_assignment_wake_check SET next_at=0").run().changes,1);
      await rt.reconcileWakes();
      assert.equal(mail.filter(m=>m.id==="msg_wake").length,1);
    } else {
      assert.equal(wakes[0].to_handle,"orca_session_id:"+origin);
    }
    assert.equal(JSON.parse(wakes[0].body).assignmentId,pm.assignmentId);
    assert.equal((await call("goal_status",goal)).assignments.find(a=>a.assignment===pm.assignmentId).wake,"verified");
    const result=await call("collect_role",pm);
    assert.equal(result.state,"replied");
    assert.equal(result.outputReview.state,"blocked");
    assert.equal(request.from_handle,"term_test");
    await call("reassign_role",{...pm,assignmentId:"pm-inline",supersedes:"pm",instructions:"Return Base64 inline"});
    assert.equal(chats.length,1);
    const followup=mail.filter(m=>m.type==="handoff" && m.body.includes('"assignment":"pm-inline"')).at(-1);
    assert.equal(followup.to_handle,request.to_handle);
    assert.notEqual(followup.id,request.id);
    assert.notEqual((await call("collect_role",{...pm,assignmentId:"pm-inline"})).state,"replied");
    await call("reassign_role",{...pm,assignmentId:"pm-inline",supersedes:"pm",instructions:"Return Base64 inline"});
    assert.equal(mail.filter(m=>m.type==="handoff" && m.body.includes('"assignment":"pm-inline"')).length,1);
    await assert.rejects(call("reassign_role",{...pm,assignmentId:"redundant",supersedes:"pm"}));
    const file={path:"report.txt",base64:Buffer.from("FLOW-8IPNUC\n").toString("base64")};
    async function completeHandoff(job,outputs,extra={}) {
      const sent=mail.filter(m=>m.type==="handoff" && m.body.includes('"assignment":"'+job.assignmentId+'"')).at(-1);
      const spec=JSON.parse(sent.body);
      const report={disposition:"ready",requiredOutputs:Object.fromEntries(spec.profile.lock.requiredOutputs.map(k=>[k,outputs])),...extra};
      mail.push({...reply,id:"msg_done"+chats.length,from_handle:sent.to_handle,thread_id:sent.id,
        payload:JSON.stringify({requestId:sent.id,botAnswer:{}}),body:JSON.stringify(report)});
      const collected=await call("collect_role",job);
      assert.equal(collected.outputReview.state,"present");
      return JSON.parse(collected.reply);
    }
    const recovered=await completeHandoff({...pm,assignmentId:"pm-inline"},"synthetic PM evidence",{files:[file]});
    const nextStep={...pm,assignmentId:"pm-next",continueFrom:"pm-inline",instructions:"Verify the same work once more"};
    closeBeforeDelivery=true;
    const beforeClosed=requests;
    assert.equal((await call("assign_role",nextStep)).state,"blocked");
    assert.equal((await call("collect_role",nextStep)).state,"blocked");
    assert.equal(requests,beforeClosed);
    assert.equal(chats.length,1);
    closeBeforeDelivery=chats[0].closed=false;
    await call("assign_role",nextStep);
    assert.equal(mail.at(-1).to_handle,request.to_handle);
    await completeHandoff(nextStep,"A separate reply for the next step",{disposition:"completed"});
    assert.equal((await call("collect_role",{...pm,assignmentId:"pm-inline"})).state,"replied");
    const isolated={...nextStep,assignmentId:"pm-isolated",separateChat:true};
    await call("assign_role",isolated);
    assert.notEqual(mail.at(-1).to_handle,request.to_handle);
    await completeHandoff(isolated,"A required isolated run");
    const otherGoal={...goal,goalId:"unrelated-project-goal"};
    await call("register_chat_goal",{...otherGoal,chatId:origin});
    await assert.rejects(call("assign_role",{...nextStep,goalId:otherGoal.goalId}),/same goal and role/);
    const earlyWiki={...pm,role:"wiki",skill:"obsidian-markdown",assignmentId:"parallel-wiki",instructions:"Review the baseline"};
    await call("assign_role",earlyWiki);
    const archived=await call("submit",{...goal,files:recovered.files});
    assert.equal(archived.state,"archived");
    await completeHandoff(earlyWiki,"A different role verified the original baseline");
    const oldCheck={...pm,assignmentId:"old-check",instructions:"Verify this exact candidate"};
    await call("assign_role",oldCheck);
    const corrected=await call("replace_candidate",{...goal,previousCandidateSha256:archived.candidate.candidateSha256,
      files:[file,{path:"correction.txt",base64:"Y29ycmVjdGVk"}]});
    const oldRequest=mail.find(m=>m.type==="handoff" && m.body.includes('"assignment":"old-check"'));
    mail.push({...reply,id:"msg_late",from_handle:oldRequest.to_handle,thread_id:oldRequest.id,
      payload:{requestId:oldRequest.id,botAnswer:{}},body:JSON.stringify({disposition:"ready",requiredOutputs:blockedFields})});
    assert.equal((await call("collect_role",oldCheck)).state,"stale");
    const {candidate}=corrected;
    assert.equal((await call("finish",{...candidate,unresolved:0})).reason,"role-outputs");
    const replacement={...oldCheck,assignmentId:"current-check",supersedes:"old-check"};
    await call("reassign_role",replacement);
    assert.notEqual(mail.at(-1).to_handle,oldRequest.to_handle);
    await completeHandoff(replacement,"Evidence for the replacement only");
    const wiki={...pm,taskTitle:undefined,role:"wiki",skill:"obsidian-markdown",assignmentId:"wiki-source",instructions:"Look up the stored source"};
    const lookup=await call("search",{libraryId:"library",text:"FLOW-8IPNUC"});
    assert.equal(lookup.complete,true);
    assert.equal(lookup.results.length,1);
    await call("assign_role",wiki);
    const stage=JSON.parse(mail.at(-1).body).stageRecord;
    assert.equal(stage.candidate,candidate.candidateSha256);
    assert.ok(stage.assignments.some(a=>a.assignment==="pm-inline" && a.supersedes==="pm" && a.replied));
    assert.equal(new Set(chats.map(chat=>chat.title)).size,chats.length);
    assert.match(chats[0].title,/^\[개발\] 여행 · 인터뷰 진행률 수정 · [a-f0-9]{8}$/);
    const priorWiki=mail.find(m=>m.type==="handoff" && JSON.parse(m.body).assignment===earlyWiki.assignmentId);
    assert.equal(mail.at(-1).to_handle,priorWiki.to_handle);
    assert.match(mail.at(-1).subject,/^Deliver exact bytes · /);
    await completeHandoff(wiki,lookup.results[0].url);
    const read=await rt.execute("evaluator","inspect",{...goal,file:file.path});
    assert.equal(read.base64,file.base64);
    const observation={...candidate,sourceRef:file.path,expected:"FLOW-8IPNUC plus LF",
      observed:Buffer.from(read.base64,"base64").toString(),verdict:"PASS"};
    await call("evidence",{...observation,id:"bytes",testId:"exact-bytes"});
    assert.equal((await call("finish",{...candidate,unresolved:0})).reason,"independent-ot");
    const ot={...pm,role:"ot",skill:"product-acceptance",assignmentId:"independent-ot",instructions:"Read the exact archive"};
    await call("assign_role",ot);
    const nativeSession=mail.at(-1).to_handle.slice("orca_session_id:".length);
    const evaluator=openRuntime(cfg,tmp.path,{...deps,nativeSession});
    try {
      await evaluator.execute("evaluator","evidence",{...observation,id:"ot:bytes",testId:"ot:bytes"});
      await evaluator.execute("evaluator","ot",{...candidate,verdict:"PASS",evidenceIds:["ot:bytes"]});
    } finally {evaluator.close();}
    assert.equal((await call("finish",{...candidate,unresolved:0})).reason,"role-outputs");
    const requiredOutputs={roc_id:"exact-bytes",baseline_id:"flow:1",candidate_id:candidate.candidateSha256,
      environment:"macos-native",independent_evaluator:"ot",expected:"Exact original",observed:observation.observed,
      evidence_refs:["ot:bytes"],verdict:"PASS",retest_conditions:"repeat after any edit"};
    await completeHandoff(ot,"",{requiredOutputs});
    const end=await call("finish",{...candidate,unresolved:0});
    assert.equal(end.decision.state,"accepted");
    assert.equal(end.report.delivery,"unknown");
    reportText="결론: 원문 대조와 독립 검수를 모두 통과해 공식 수락을 마쳤습니다.\n\n"+
      "남은 확인: 배포는 요청 범위에 없어 실행하지 않았습니다.\n\n"+
      end.report.chatReplyBlock;
    await rt.reconcileWakes();
    const confirmed=(await call("finish",{...candidate,unresolved:0})).report;
    assert.equal(confirmed.delivery,"verified");
    assert.match(confirmed.receiptRef,/^chat:synthetic-secretary-chat:/);
    assert.equal(mail.filter(m=>m.id==="msg_official").length,0);

    const upgrade={...goal,goalId:"upgrade",objective:"Resume a prepared legacy assignment"};
    const prepared={...pm,goalId:upgrade.goalId,assignmentId:"legacy-prepared"};
    await call("register_chat_goal",{...upgrade,chatId:origin});
    stageWithoutSend=true;
    assert.equal((await call("assign_role",prepared)).state,"unknown");
    stageWithoutSend=false;
    const legacy=new DatabaseSync(join(tmp.path,"runtime.sqlite"));
    try {
      legacy.prepare(`UPDATE runtime_assignment SET body=json_remove(body,'$.projectBrief','$.sessionName')
        WHERE assignment=? AND sending=0`).run(prepared.assignmentId);
    } finally { legacy.close(); }
    const originalCount=chats.length;
    const blocked=await call("collect_role",prepared);
    assert.equal(blocked.state,"blocked");
    assert.match(blocked.reason,/reassign_role.*supersedes/);
    assert.equal(chats.length,originalCount);
    await call("reassign_role",{...prepared,assignmentId:"upgrade-ready",supersedes:prepared.assignmentId});
    assert.equal(chats.length,originalCount+1);
    assert.match(JSON.parse(mail.at(-1).body).projectBrief,/Resume a prepared legacy assignment/);
  } finally {rt.close();}
});
