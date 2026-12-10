import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chmodSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspace, loadWorkspaceRoles } from "../../../platform/macos/work-space.mjs";
import { openWorkIntake, readAttachments } from "../../../platform/macos/work-intake.mjs";
import { updateProjectProgress } from "../../../packages/runtime/project-session.mjs";

test("workspace binds a reply and transcript to the selected registered bot and chat",async()=>{
  const bot="fixture-secretary", chat="fixture-thread-id", origin="https://owner.invalid";
  const config={secretaryBot:bot,workspaceBots:[],orcaExecutable:"/fixture/orca",runId:"run_test",senderHandle:"term_test",
    ownerId:"owner",projectId:"project:fixture",projectBriefDirectory:mkdtempSync(join(tmpdir(),"agent-one-work-brief-"))};
  const sent=[];
  async function call(args,body){
    const cmd=args.slice(0,2).join(" ");
    if(cmd==="bot list")return {ok:true,result:{bots:[{id:bot,name:"운영비서"},{id:"another-bot-id",name:"개인"}]}};
    if(cmd==="bot chats")return {ok:true,result:{chats:[{id:chat,title:"합성 시험"}]}};
    if(cmd==="agent read")return {ok:true,result:{orcaSessionId:chat,entries:[
      {kind:"message",role:"user",text:"──── From: ORCA:ITEMS (orca:items) (status) ────\nSubject: updated\n<<<\n일단 보류\n>>>\n[Payload: hidden]"},
      {kind:"message",role:"assistant",text:"NO_REPLY"},
      {kind:"message",role:"user",text:"사용자 질문"},
      {kind:"message",role:"assistant",text:"확인"},
    ]}};
    sent.push({args});
    return {ok:true,result:{status:"accepted",receipt:{orcaSessionId:chat,requestId:randomUUID()}}};
  }
  const intake=openWorkIntake(":memory:",config,call);
  try{
    const versions={orca:"1.4.291",core:{version:"1.1.5",source:"running"},dashboard:{version:"0.1.6"}};
    const handle=createWorkspace({authenticate:r=>r.headers.get("tailscale-user-login")==="owner",intake,origin,config,call,jobs:()=>[],linked:()=>[],versions:async()=>versions});
    const h={origin,"content-type":"application/json","tailscale-user-login":"owner"};
    const request=(path,method="GET",headers=h,form={})=>handle(new Request(origin+path,{method,headers}),()=>JSON.stringify(form));
    assert.equal((await request("/space/index","GET",{})).status,403);
    assert.equal((await request("/space/versions","GET",{})).status,403);
    assert.deepEqual(await (await request("/space/versions")).json(),versions);
    const index=await (await request("/space/index")).json();
    assert.equal(index.bots.length,1);
    assert.deepEqual(index.versions,versions);
    const route="?"+new URLSearchParams({bot,chat});
    assert.deepEqual((await (await request("/space/thread"+route)).json()).entries,[
      {role:"notice",text:"일단 보류"},{role:"user",text:"사용자 질문"},{role:"assistant",text:"확인"},
    ]);
    const form={id:randomUUID(),title:"합성 제목",message:"후속 요청"};
    for(const q of ["?bot=other&chat="+chat,"?bot="+bot+"&chat=outside-thread"])
      assert.equal((await request("/space/send"+q,"POST",h,form)).status,404);
    assert.equal((await request("/space/send"+route,"POST",{...h,origin:"https://other.invalid"},form)).status,403);
    assert.equal(sent.length,0);
    const send=async()=> (await request("/space/send"+route,"POST",h,form)).json();
    assert.equal((await send()).state,"sent");assert.equal((await send()).state,"duplicate");
    assert.equal(sent.length,1);assert.deepEqual(sent[0].args.slice(0,5),["agent","send","--id","orca_session_id:"+chat,"--text=후속 요청"]);
    assert.equal((await request("/space/send?bot="+bot+"&chat=new","POST",h,form)).status,409);
  }finally{intake.close();}
});


test("attachments accept exact bytes and reject path components and invalid Base64",()=>{
  const files=readAttachments([{name:"합성 자료.txt",data:"aGVsbG8="}]);
  assert.equal(files[0].bytes.toString(),"hello");
  for(const name of ["../sample.txt","folder/sample.txt","folder\\sample.txt","..","sample\n.txt"])
    assert.equal(readAttachments([{name,data:"aGVsbG8="}]),null);
  assert.equal(readAttachments([{name:"sample.txt",data:"aGVs-_-="}]),null);
});


test("a new web session keeps its unique recovery title until Orca returns the exact chat ID",async()=>{
  const bot="fixture-software-pm", secretary="fixture-secretary", chat="fixture-project-chat";
  const unrelated="fixture-other-chat", known="fixture-native-chat", origin="https://owner.invalid";
  const config={secretaryBot:secretary,workspaceBots:[bot],orcaExecutable:"/fixture/orca",runId:"run_test",senderHandle:"term_test",
    ownerId:"owner",projectId:"project:fixture",projectBriefDirectory:mkdtempSync(join(tmpdir(),"agent-one-work-brief-")),
    roleProfiles:[{botId:bot,ownerId:"owner",roleId:"software_pm"},{botId:bot,ownerId:"other-owner",roleId:"audit_pm"}]};
  let subject, nativeTitle, message, ready=false, mailReady=false, renameCount=0, sendCount=0;
  const nativeMessages=[];
  const sightings=Array.from({length:98},(_,index)=>({id:"fixture-historic-"+index,title:"기존 대화 "+index}));
  async function call(args,body){
    const cmd=args.slice(0,2).join(" ");
    if(cmd==="bot list")return {ok:true,result:{bots:[{id:bot,name:"바꿀 수 있는 이름"}]}};
    if(cmd==="bot chats")return {ok:true,result:{chats:[...sightings,{id:unrelated,title:"[개발 PM] project:fixture 그럴듯한 제목"},
      {id:known,title:"원장에 연결된 대화"},...(ready?[{id:chat,title:nativeTitle}]:[])]}};
    if(cmd==="orchestration send"){
      sendCount++;
      subject=args[args.indexOf("--subject")+1];
      nativeTitle="x".repeat(40)+": "+subject;
      message=body.toString();
      throw Error("The receipt was lost after the new chat was accepted");
    }
    if(cmd==="orchestration inbox")return {ok:true,result:{messages:mailReady?[{
      run_id:config.runId,type:"handoff",from_handle:config.senderHandle,to_handle:"orca_session_id:"+chat,
      subject,body:message,id:"msg_fixture",
    }]:[]}};
    if(cmd==="chat rename"){
      renameCount++;
      assert.equal(args[args.indexOf("--session")+1],chat);
      if(renameCount===1) throw Error("The host did not respond to the rename");
      nativeTitle=args[args.indexOf("--name")+1];
      throw Error("The rename receipt was lost after Orca renamed the chat");
    }
    if(cmd==="agent read")return {ok:true,result:{orcaSessionId:chat,entries:[
      {kind:"message",role:"user",text:`──── From: web ────\nSubject: ${subject}\n${message}\n[Reply: orca orchestration reply --id msg_fixture --body '...']\n${"─".repeat(60)}`},
      ...nativeMessages.map(text=>({kind:"message",role:"user",text})),
    ]}};
    if(cmd==="agent send"){
      nativeMessages.push(args[4].slice("--text=".length));
      return {ok:true,result:{status:"accepted",receipt:{orcaSessionId:args[3].slice("orca_session_id:".length),requestId:randomUUID()}}};
    }
    throw Error("Unexpected operation " + cmd);
  }
  const intake=openWorkIntake(":memory:",config,call);
  try{
    const handle=createWorkspace({authenticate:()=>true,intake,origin,config,call,jobs:()=>[],linked:()=>[],
      projectRefs:()=>["MyFolio","V3"],
      ownsRuntimeChat:(candidate,session)=>candidate===bot && session===known});
    const get=async(path)=> (await handle(new Request(origin+path))).json();
    const post=(path,form,requestOrigin=origin)=>handle(new Request(origin+path,{method:"POST",headers:{origin:requestOrigin,"content-type":"application/json"}}),()=>JSON.stringify(form));
    const index=await get("/space/index");
    assert.equal(index.projectId,config.projectId);
    assert.equal(index.bots[0].roleId,"software_pm");
    const route="?bot="+bot;
    const form={id:randomUUID(),title:"합성 업무",message:"합성 질문",projectRef:"MyFolio"};
    assert.equal((await post("/space/send"+route+"&chat=new",{...form,projectRef:"외부"})).status,400);
    const sendNew=async()=> (await post("/space/send"+route+"&chat=new",form)).json();
    const statusPath="/space/send-status"+route+"&id="+form.id;
    assert.deepEqual(await sendNew(),{state:"unknown",renamePending:true});
    assert.ok(subject.includes(form.id));
    assert.match(message,/MyFolio 진행현황/);
    assert.equal((await post("/space/send"+route+"&chat=new",{...form,projectRef:"V3"})).status,409);
    assert.match(message,/\[Agent-One 프로젝트 브리프\] .*\n\n합성 질문$/u);
    assert.equal((await post(statusPath,{},"https://other.invalid")).status,403);
    assert.equal((await post(statusPath.replace(bot,secretary),{})).status,404);
    assert.deepEqual(await sendNew(),{state:"unknown",renamePending:true});
    assert.equal(sendCount,1);
    ready=true;
    assert.deepEqual(await (await post(statusPath,{})).json(),{state:"unknown",renamePending:true});
    assert.equal(renameCount,0);
    mailReady=true;
    assert.deepEqual(await (await post(statusPath,{})).json(),{state:"sent",chatId:chat,renamePending:true});
    const pending=(await get("/space/chats"+route)).find(entry=>entry.id===chat);
    assert.match(pending.displayTitle,/^\[개발\] MyFolio · 합성 업무/);
    assert.equal(pending.projectId,"MyFolio");
    assert.deepEqual(await (await post(statusPath,{})).json(),{state:"sent",chatId:chat,renamePending:false});
    assert.equal(renameCount,2);
    assert.ok(!nativeTitle.includes(form.id));
    nativeTitle="사용자가 골라 붙인 이름";
    const list=await get("/space/chats"+route);
    assert.deepEqual(list.filter(item=>item.projectId===config.projectId).map(item=>item.id),[known]);
    assert.deepEqual(list.slice(0,98).map(({id,title})=>({id,title})),sightings);
    assert.equal(list.find(item=>item.id===chat).displayTitle,nativeTitle);
    assert.deepEqual(await (await post(statusPath,{})).json(),{state:"sent",chatId:chat,renamePending:false});
    for (const [session,question] of [[unrelated,"다른 일"],[known,"기존 관련 일"],[chat,"후속 합성 질문"]]) {
      assert.equal((await (await post("/space/send"+route+"&chat="+session,{id:randomUUID(),title:"테스트",message:question})).json()).chatId,session);
    }
    assert.equal(nativeMessages[0],"다른 일");
    assert.match(nativeMessages[1],/프로젝트 브리프.*\n\n기존 관련 일$/u);
    assert.match(nativeMessages[2],/MyFolio 진행현황/);
    assert.match(nativeMessages[2],/프로젝트 브리프.*\n\n후속 합성 질문$/u);
    const thread=await get("/space/thread"+route+"&chat="+chat);
    assert.deepEqual(thread.entries.map(entry=>entry.text),["합성 질문","다른 일","기존 관련 일","후속 합성 질문"]);
    assert.equal(renameCount,2);
  }finally{intake.close();}
});


test("the dashboard reads only allowlisted role labels from a private matching runtime config",()=>{
  const directory=realpathSync(mkdtempSync(join(tmpdir(),"agent-one-work-roles-")));
  const file=join(directory,"config.json"), symlink=join(directory,"linked.json");
  const config={ownerId:"owner",projectId:"project:fixture",libraryId:"library",secretaryBot:"fixture-secretary",
    workspaceBots:["fixture-software-pm","fixture-audit-pm"]};
  const runtime={...config,roleProfiles:[
    {ownerId:"owner",botId:"fixture-software-pm",roleId:"software_pm",skillPin:"do not return"},
    {ownerId:"someone-else",botId:"fixture-audit-pm",roleId:"audit_pm"},
    {ownerId:"owner",botId:"not-allowlisted",roleId:"wiki"},
  ]};
  writeFileSync(file,JSON.stringify(runtime),{mode:0o600});
  const allowed=[{botId:"fixture-software-pm",roleId:"software_pm"}];
  assert.deepEqual(loadWorkspaceRoles(file,{...config,roleProfiles:runtime.roleProfiles}),allowed);
  if(process.platform==="win32"){
    assert.deepEqual(loadWorkspaceRoles(file,config),[]);
    return;
  }
  assert.deepEqual(loadWorkspaceRoles(file,config),allowed);
  assert.deepEqual(loadWorkspaceRoles(file,{...config,projectId:"other"}),[]);
  symlinkSync(file,symlink);
  assert.deepEqual(loadWorkspaceRoles(symlink,config),[]);
  chmodSync(file,0o644);
  assert.deepEqual(loadWorkspaceRoles(file,config),[]);
});


test("confirmed project followups reuse the unchanged brief only inside the current visit",async()=>{
  const bot="fixture-secretary", chat="fixture-project-chat";
  const config={secretaryBot:bot,orcaExecutable:"/fixture/orca",runId:"run_test",senderHandle:"term_test",
    ownerId:"owner",projectId:"project:fixture",projectBriefDirectory:mkdtempSync(join(tmpdir(),"agent-one-work-brief-"))};
  const sent=[];
  const intake=openWorkIntake(":memory:",config,async args=>{
    sent.push(args.find(arg=>arg.startsWith("--text=")).slice("--text=".length));
    return {ok:true,result:{status:"accepted",receipt:{orcaSessionId:chat,requestId:randomUUID()}}};
  });
  try {
    const visit=randomUUID();
    const send=(question,visitId=visit)=>intake.send(randomUUID(),"질문",question,{bot,chat,projectOwned:true,visit:visitId});
    await send("첫 질문");
    await send("같은 열람");
    updateProjectProgress(config.projectBriefDirectory,config.ownerId,config.projectId,
      {goalId:"fixture-goal",revision:1,summary:"브리프 변경",next:"다음"});
    await send("변경 뒤 질문");
    await send("변경 뒤 후속 질문");
    await send("다시 열린 질문",randomUUID());
    await send("열람 번호 없는 질문",null);
    assert.match(sent[0],/프로젝트 브리프.*\n\n첫 질문$/u);
    assert.equal(sent[1],"같은 열람");
    assert.match(sent[2],/브리프 변경.*\n\n변경 뒤 질문$/u);
    assert.equal(sent[3],"변경 뒤 후속 질문");
    assert.match(sent[4],/브리프 변경.*\n\n다시 열린 질문$/u);
    assert.match(sent[5],/브리프 변경.*\n\n열람 번호 없는 질문$/u);
  } finally { intake.close(); }
});
