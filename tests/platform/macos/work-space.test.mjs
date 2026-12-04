import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createWorkspace } from "../../../platform/macos/work-space.mjs";
import { openWorkIntake, readAttachments } from "../../../platform/macos/work-intake.mjs";

test("workspace binds a reply and transcript to the selected registered bot and chat",async()=>{
  const bot="fixture-secretary", chat="fixture-thread-id", origin="https://owner.invalid";
  const config={secretaryBot:bot,workspaceBots:[],orcaExecutable:"/fixture/orca",runId:"run_test",senderHandle:"term_test"};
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
    const handle=createWorkspace({authenticate:r=>r.headers.get("tailscale-user-login")==="owner",intake,origin,config,call,jobs:()=>[],linked:()=>[]});
    const h={origin,"content-type":"application/json","tailscale-user-login":"owner"};
    const request=(path,method="GET",headers=h,form={})=>handle(new Request(origin+path,{method,headers}),()=>JSON.stringify(form));
    assert.equal((await request("/space/index","GET",{})).status,403);
    assert.equal((await (await request("/space/index")).json()).bots.length,1);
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
