import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openRuntime } from "../../../platform/macos/runtime.mjs";
import { createFilesystemArchivePort } from "../../../packages/library/filesystem-archive.mts";
import { GoalLedger } from "../../../packages/core/goal-ledger.mts";

test("installed runtime keeps exact archive links and recovers one report for an already accepted legacy goal", async () => {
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
    await assert.rejects(runtime.execute("evaluator","evidence",{...standard,id:"o",testId:"ot:read"}),/formal OT/);
    const database=new DatabaseSync(join(directory,"runtime.sqlite"));
    const legacy=new GoalLedger(database);
    try {
      const {request,receipt}=database.prepare("SELECT request,receipt FROM runtime_editions").get();
      const producer={ownerId:"owner",projectId:"project",principalId:"secretary",permissions:["manage","accept"]};
      const evaluator={...producer,principalId:"ot",permissions:["evaluate"]};
      legacy.recordEvidence(evaluator,{...standard,id:"o",testId:"ot:read",environment:"macos-native",submittedBy:"ot"});
      legacy.recordOt(evaluator,{...candidate,evaluatorId:"ot",verdict:"PASS",evidenceIds:["o"]});
      legacy.recordDefectReview(producer,candidate,0);
      assert.equal((await legacy.evaluate(producer,candidate,{port:archive,request:JSON.parse(request),receipt:JSON.parse(receipt)},links)).state,"accepted");
    } finally {legacy.close();}
    const first=await runtime.execute("producer","finish",{...candidate,unresolved:0});
    assert.equal(first.report.delivery,"verified");
    assert.equal(first.formalProof,null);
    const {subject,body} = messages[0];
    assert.equal(subject,`Agent-One report:${first.report.acceptanceRef}`);
    assert.equal(body, ["```json", JSON.stringify({
      goalId:"goal",revision:1,candidateSha256:candidate.candidateSha256,
      objective:"Verify report",acceptanceRef:first.report.acceptanceRef,verdict:"PASS",
    }), "```", "", `[report.md](<${links[0]}>)`].join("\n"));
    runtime.close();runtime=openRuntime(config,directory,dependencies);
    assert.equal((await runtime.execute("producer","finish",{...candidate,unresolved:0})).report.delivery,"verified");
    assert.equal(messages.length,1);
    const viewer=runtime.viewer(async()=>({ownerId:"owner",projectId:"project",principalId:"secretary"}));
    assert.equal(await (await viewer(new Request(links[0]))).text(),"# Synthetic");
    const page=await viewer(new Request("https://example.invalid/items"));
    assert.equal(page.status,200);
    assert.match(await page.text(),/Item 진행 단계/u);
    const stranger=runtime.viewer(async()=>({ownerId:"other",projectId:"project",principalId:"secretary"}));
    assert.equal((await stranger(new Request("https://example.invalid/items"))).status,401);
    runtime.revoke("goal",1);
    assert.equal((await viewer(new Request(links[0]))).status,404);
  } finally {runtime.close();}
});

test("archive events resume from durable originals and cannot replay after revocation", async () => {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), "agent-one-archive-replay-"));
  const config = {ownerId:"owner", projectId:"project", libraryId:"library", producerId:"secretary",
    evaluatorId:"ot", origin:"https://example.invalid", report:{runId:"run_test", senderHandle:"term_test"}};
  const storage = createFilesystemArchivePort({ownerId:"owner", kind:"owner-nas", sinkId:"sink", root:directory},"owner");
  let offline = true;
  let captures = 0;
  const archive = {
    sink: storage.sink,
    lookup: request => storage.lookup(request),
    readOriginal: (...args) => storage.readOriginal(...args),
    async capture(request, originals) {
      captures++;
      if (offline) return {state:"unknown", requestRef:request.requestRef};
      return storage.capture(request, originals);
    },
  };
  const deps = {archive, callOrca: async () => { throw new Error("Archive replay must not send reports"); }};
  const request = {goalId:"replay", revision:1, objective:"Verify replay", requiredTestIds:["check"],
    files:[{path:"original.txt", base64:Buffer.from("synthetic original").toString("base64")}]};
  const selector = {goalId:request.goalId, revision:request.revision};
  let runtime = openRuntime(config,directory,deps);
  try {
    const queued = await runtime.execute("producer","submit",request);
    assert.equal(queued.state,"unknown");
    assert.match(queued.eventId,/^[0-9a-f]{64}$/);
    assert.equal(captures,1);
    runtime.close();
    runtime = openRuntime(config,directory,deps);

    await assert.rejects(runtime.execute("evaluator","replay_archive",selector));
    offline = false;
    const recovered = await runtime.execute("producer","replay_archive",selector);
    assert.equal(recovered.state,"archived");
    assert.equal(recovered.eventId,queued.eventId);
    assert.deepEqual(await runtime.execute("producer","replay_archive",selector),recovered);
    assert.equal(captures,2);
    const edition = await runtime.execute("evaluator","inspect",{...selector,file:"original.txt"});
    assert.equal(edition.base64,request.files[0].base64);
    const db = new DatabaseSync(join(directory,"runtime.sqlite"),{readOnly:true});
    try {
      const stored = db.prepare("SELECT event, originals FROM runtime_archive_events").get();
      assert.equal(stored.originals,null);
      assert.equal(JSON.parse(stored.event).kind,"archive.requested");
    } finally { db.close(); }

    const revoked = {...selector,goalId:"revoked"};
    offline = true;
    await runtime.execute("producer","submit",{...request,...revoked});
    assert.equal(runtime.revoke(revoked.goalId,revoked.revision),1);
    offline = false;
    await assert.rejects(runtime.execute("producer","replay_archive",revoked),/No authorized archive event/);
    assert.equal(captures,3);
  } finally { runtime.close(); }
});
