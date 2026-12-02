import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openRuntime } from "../../../platform/macos/runtime.mjs";
import { createFilesystemArchivePort } from "../../../packages/library/filesystem-archive.mts";

test("installed runtime flow keeps independent assessment, exact archive links and one official report", async () => {
  const directory=mkdtempSync(join(realpathSync.native(tmpdir()),"agent-one-runtime-"));
  const config={ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",evaluatorId:"ot",
    origin:"https://example.invalid",report:{runId:"run_test",senderHandle:"term_test"}};
  const archive=createFilesystemArchivePort({ownerId:"owner",kind:"owner-nas",sinkId:"sink",root:directory},"owner");
  const messages=[];
  const dependencies={archive,callOrca:async (args,bytes)=>{
    if(args[1]==="send") messages.push({id:"msg_test",type:"status",to_handle:"run:run_test",from_handle:"term_test",run_id:"run_test",
      subject:args[args.indexOf("--subject")+1],body:Buffer.from(bytes).toString()});
    return {ok:true,result:{messages}};
  }};
  let runtime=openRuntime(config,directory,dependencies);
  try{
    const input={goalId:"goal",revision:1,requiredTestIds:["check"],objective:"Verify report",
      files:[{path:"report.md",base64:Buffer.from("# Synthetic").toString("base64")}]};
    const {candidate,links}=await runtime.execute("producer","submit",input);
    assert.equal((await runtime.execute("producer","finish",{...candidate,unresolved:0})).state,"blocked");
    const standard={...candidate,expected:"1",observed:"1",sourceRef:"report.md",verdict:"PASS"};
    await runtime.execute("producer","evidence",{...standard,id:"p",testId:"check"});
    await assert.rejects(runtime.execute("producer","ot",{...candidate,verdict:"PASS",evidenceIds:["p"]}));
    assert.equal((await runtime.execute("evaluator","inspect",{...candidate,file:"report.md"})).base64,input.files[0].base64);
    await runtime.execute("evaluator","evidence",{...standard,id:"o",testId:"ot:read"});
    await runtime.execute("evaluator","ot",{...candidate,verdict:"PASS",evidenceIds:["o"]});
    assert.equal((await runtime.execute("producer","finish",{...candidate,unresolved:0})).report.delivery,"verified");
    runtime.close();runtime=openRuntime(config,directory,dependencies);
    assert.equal((await runtime.execute("producer","finish",{...candidate,unresolved:0})).report.delivery,"verified");
    assert.equal(messages.length,1);
    const viewer=runtime.viewer(async()=>({ownerId:"owner",projectId:"project",principalId:"secretary"}));
    assert.equal(await (await viewer(new Request(links[0]))).text(),"# Synthetic");
    runtime.revoke("goal",1);
    assert.equal((await viewer(new Request(links[0]))).status,404);
  } finally {runtime.close();}
});
