import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openWorkIntake, submitWorkRequest } from "../../../platform/macos/work-intake.mjs";
import { createWorkDashboard, tailscaleViewerIdentity } from "../../../platform/macos/work-reader.mts";

test("web requests only reach a configured Orca secretary once and remain visible in the dashboard",async()=>{
  const origin="https://example.invalid";
  const config={ownerId:"owner",projectId:"project",producerId:"secretary",viewer:{login:"owner@example.invalid"}};
  const authenticate=tailscaleViewerIdentity(config);
  const calls=[];
  const intake=openWorkIntake(":memory:",{...config,secretaryBot:"fixture-secretary",runId:"run_test",senderHandle:"term_test",
    orcaExecutable:resolve("orca"),projectBriefDirectory:mkdtempSync(join(tmpdir(),"agent-one-work-brief-"))},async (args,body)=>{
    if (args[0] === "bot") return {ok:true,result:{chats:[]}};
    calls.push({args,body:body.toString()});
    if (body.toString().endsWith("확인 불가 예시")) throw new Error("response lost");
    return {ok:true,result:{messageId:"msg_fixture"}};
  });
  try{
    const id=randomUUID();
    const params=new URLSearchParams({id,title:"검토 <예시>",message:"자료를 확인해 주세요."});
    const submit=(overrides={},form=params)=>submitWorkRequest(new Request(origin+"/requests",{
      method:"POST",headers:{"content-type":"application/x-www-form-urlencoded",origin,"tailscale-user-login":"owner@example.invalid",...overrides},
    }),authenticate,intake,async()=>form.toString());
    assert.equal((await submit({origin:"https://different.invalid"})).status,403);
    assert.equal((await submit({"tailscale-user-login":"other@example.invalid"})).status,403);
    assert.equal((await submit({},new URLSearchParams({...Object.fromEntries(params),target:"other-bot"}))).status,400);
    assert.equal(calls.length,0);
    const results=await Promise.all([submit(),submit()]);
    assert.deepEqual(results.map(r=>r.status),[303,303]);
    assert.equal(calls.length,1);
    assert.ok(calls[0].args.includes("bot:fixture-secretary") && calls[0].args.includes("new"));
    assert.match(calls[0].body,/\[Agent-One 프로젝트 브리프\]/);
    assert.match(calls[0].body,/자료를 확인해 주세요\.$/);
    assert.equal((await submit({},new URLSearchParams({...Object.fromEntries(params),message:"바뀐 입력"}))).status,409);
    const uncertain = new URLSearchParams({id:randomUUID(),title:"확인 불가",message:"확인 불가 예시"});
    await submit({},uncertain);
    await submit({},uncertain);
    assert.equal(calls.length,2);
    const view=createWorkDashboard(authenticate,()=>[],"/",intake);
    const response=await view(new Request(origin+results[0].location,{headers:{"tailscale-user-login":"owner@example.invalid"}}));
    const html=await response.text();
    assert.match(html,/Orca 운영비서에게 보내기/);
    assert.match(html,/Orca 접수 확인/);
    assert.match(html,/전달 확인 필요/);
    assert.match(html,/검토 &lt;예시&gt;/);
    assert.match(response.headers.get("content-security-policy"),/form-action 'self'/);
  }finally{intake.close();}
});
