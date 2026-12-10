// 등록 소스의 응답과 원래 Item을 연결하는 전달·회수 계약을 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { join, resolve } from "node:path";
import { receiveRegisteredItemReply, receiveRegisteredTrialReplies, watchRegisteredItemReplies } from "../../packages/runtime/registered-item-replies.mjs";
import { openNasDeployment, runTrialStatus, TrialTransportUnavailable } from "../../packages/runtime/nas-deployment.mjs";

const route = { source: "travel-local-direct", project: "travel", item: 129, itemUid: "travel-item",
  botId: "secretary-bot", chat: "travel-chat", requestId: "1".repeat(32), candidate: "2".repeat(40), readerRoot: resolve(".") };
const reply = { kind: "travel-delivery", request_id: route.requestId, sha: route.candidate,
  nonce: "3".repeat(32), state: "deployed" };

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const item = { number: route.item, uid: route.itemUid, owner: { botId: route.botId },
    assignee: { botId: route.botId }, chat: { id: route.chat }, status: "planned" };
  const deliveries = new Map();
  const state = { item, deliveries, reads: 0, reply, lost: false, beforeSend: () => {} };
  const deps = { db,
    orca: async args => {
      if (args[0] === "bot") return { ok: true, result: { item } };
      assert.equal(args[2], "orca_session_id:" + route.chat);
      assert.equal(args[4], "--retry-request");
      const sent = deliveries.get(args[5]);
      assert.equal(args[3], sent.text);
      return sent.response;
    },
    read: async () => { state.reads++; return state.reply; },
    send: async ({ target, text, requestId, prepare, begin }) => {
      assert.equal(target, "orca_session_id:" + route.chat);
      state.beforeSend();
      if (prepare && !await prepare()) return null;
      if (!begin()) return null;
      const response = { ok: true, result: { receipt: { orcaSessionId: route.chat, requestId } } };
      deliveries.set(requestId, { response, text });
      return state.lost ? null : response;
    },
  };
  return Object.assign(state, { call: (overrides = {}, probe = false) =>
    receiveRegisteredItemReply({ ...route, ...overrides }, { ...deps, probe }) });
}

test("a pending NAS request never wakes the chat, then its verified reply wakes the original Planned item once", async t => {
  const f = fixture(t);
  f.reply = { ...reply, state: "running" };
  assert.equal((await f.call()).state, "awaiting_reply");
  assert.equal(f.deliveries.size, 0);
  f.reply = reply;
  const results = await Promise.all([f.call(), f.call()]);
  const settled = await f.call();
  assert.equal(results.some(result => result.state === "accepted"), true);
  assert.equal(settled.state, "accepted");
  assert.equal(f.deliveries.size, 1);
  assert.match(f.deliveries.get(settled.requestId).text, /advance_item/);
  assert.deepEqual(await f.call(), settled);
});

test("the reply is fenced to the registered project, request, candidate, and active Item", async t => {
  const f = fixture(t);
  await assert.rejects(f.call({ project: "v3" }), /Invalid registered/);
  await assert.rejects(f.call({ chat: "other-project-chat" }), /original Item/);
  f.item.status = "needs_you";
  assert.equal((await f.call()).state, "item_inactive");
  assert.equal(f.reads, 0);
  f.item.status = "planned";
  f.reply = { ...reply, request_id: "4".repeat(32) };
  await assert.rejects(f.call(), /registered request/);
  f.reply = { ...reply, sha: "4".repeat(40) };
  await assert.rejects(f.call(), /registered candidate/);
  assert.equal(f.deliveries.size, 0);
});

test("a probe cannot consume the production wake and the original lost acknowledgement is replayed", async t => {
  const f = fixture(t);
  const probe = await f.call({}, true);
  assert.match(f.deliveries.get(probe.requestId).text, /연결 시험/);
  f.lost = true;
  const lost = await f.call();
  assert.notEqual(lost.requestId, probe.requestId);
  assert.equal(lost.state, "delivery_unconfirmed");
  f.reply = null;
  f.item.status = "needs_you";
  const recovered = await f.call();
  assert.equal(recovered.requestId, lost.requestId);
  assert.equal(recovered.state, "accepted");
  assert.equal(f.deliveries.size, 2);
  await assert.rejects(f.call({ chat: "changed-chat" }), /another registered route/);
});

function trialFixture(t) {
  const folder=mkdtempDisposableSync(resolve(tmpdir(),"agent-one-trial-reply-"));
  const ledger=resolve(folder.path,"test.sqlite");
  let db=new DatabaseSync(ledger);
  t.after(()=>{db.close();folder.remove();});
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
  const opts={...route,source:"travel-signed-admin",reviewParent:"f".repeat(32),controller:"travel-trial",
    issuer:"synthetic-test-issuer",phase:"execute",imageDigest:"sha256:"+"3".repeat(64),inputSha256:"4".repeat(64),
    reader:process.execPath,readerSha256:"5".repeat(64),publicKey:publicKey.export({type:"spki",format:"pem"}),
    publicKeySha256:hash(publicKey.export({type:"spki",format:"der"}))};
  const item={number:route.item,uid:route.itemUid,owner:{botId:route.botId},assignee:{botId:route.botId},
    chat:{id:route.chat},status:"planned"};
  const sent=new Map();
  const state={opts,item,sent,source:{receipts:[]},lost:false,turn:"success"};
  const deps={
    read:async()=>state.source,
    orca:async args=>{
      if (args[0]==="bot") return {ok:true,result:{item}};
      if (args[1]==="wait") {
        assert.ok(sent.has(args[2]));
        return {ok:true,result:{requestId:args[2],orcaSessionId:route.chat,
          status:state.turn ? "done" : "timed_out",turn:"own",outcome:state.turn}};
      }
      const original=sent.get(args[5]);
      assert.deepEqual(args.slice(2,5),[original.target,original.text,"--retry-request"]);
      return original.response;
    },
    send:async({prepare,begin,target,text,requestId})=>{
      await state.beforeSend?.();
      if (!await prepare() || !begin()) return null;
      assert.equal(target,"orca_session_id:"+route.chat);
      const response={ok:true,result:{receipt:{orcaSessionId:route.chat,requestId}}};
      sent.set(requestId,{target,text,response});
      if (state.lost) throw Error("Synthetic lost admission acknowledgement");
      return response;
    }
  };
  return Object.assign(state,{
    directory:folder.path,
    status:async(read=deps.read)=>{
      writeFileSync(resolve(folder.path,"nas-deployment.json"),JSON.stringify({travelTrial:[opts]}));
      return openNasDeployment({dir:folder.path,db,scope:"synthetic",nativeSession:opts.chat,
        orca:deps.orca,trialStatus:read}).status({itemNumber:opts.item,requestId:opts.requestId,project:"travel"});
    },
    call:(overrides={},dependencies={})=>receiveRegisteredTrialReplies({...opts,...overrides},{db,...deps,...dependencies}),
    restart:()=>{db.close();db=new DatabaseSync(ledger);},
    stored:()=>db.prepare("SELECT packet FROM registered_trial_original ORDER BY position").all().map(row=>JSON.parse(row.packet)),
    append:(stateName,overrides={},key=privateKey)=>{
      const receipts=state.source.receipts;
      const original=Buffer.from(`Synthetic provider original for ${stateName}`);
      const index=receipts.length+1;
      const claims={project:"travel",operation:"travel-item129-test-controller",request_id:opts.requestId,
        review_parent:opts.reviewParent,controller:opts.controller,phase:opts.phase,item_number:opts.item,item_uid:opts.itemUid,
        bot_id:opts.botId,chat:opts.chat,candidate:opts.candidate,image_digest:opts.imageDigest,input_sha256:opts.inputSha256,
        receipt_id:(6+index).toString().repeat(32),state:stateName,original_sha256:hash(original),
        previous_sha256:state.lastHash??null,...overrides};
      const canonical=Object.fromEntries(Object.entries(claims).sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0));
      const bytes=Buffer.from("agent-one-travel-protected-reply.v1\0"+JSON.stringify({claims:canonical,key_id:opts.issuer}));
      const packet={original:original.toString("base64"),envelope:{key_id:opts.issuer,claims,signature:sign(null,bytes,key).toString("base64")}};
      receipts.push(packet);
      state.lastHash=hash(bytes);
      return packet;
    }
  });
}

test("a signed Travel admission awaits its exact original and a failure and recovery each wake the same Item once",async t=>{
  const f=trialFixture(t);
  assert.equal((await f.call()).state,"request_not_registered");
  f.append("registered");
  assert.equal((await f.call()).state,"awaiting_reply");
  assert.equal(f.sent.size,0);
  f.append("failed");
  f.lost=true;
  const lost=await f.call();
  assert.equal(lost.state,"delivery_unconfirmed");
  assert.equal(f.sent.size,1);
  f.restart();
  f.lost=false;
  f.turn=null;
  f.append("recovered");
  assert.equal((await f.call()).state,"turn_unconfirmed");
  assert.equal(f.sent.size,1);
  f.turn="success";
  await Promise.all([f.call(),f.call()]);
  const result=await f.call();
  assert.equal(result.state,"resumed");
  assert.equal(result.deliveries[0].requestId,lost.deliveries[0].requestId);
  assert.deepEqual(result.deliveries.map(delivery=>delivery.sourceReceipt.state),["failed","recovered"]);
  assert.equal(f.sent.size,2);
  assert.deepEqual(f.stored(),f.source.receipts);
  f.source.receipts.pop();
  await assert.rejects(f.call(),/history changed/);
  assert.equal(f.sent.size,2);
});

test("a protected review parent, unregistered provider, wrong signer, wrong target, or changed original never wakes the Item",async t=>{
  for (const [name,change,pattern] of [
    ["candidate",{candidate:"a".repeat(40)},/registered request/],
    ["item",{item_uid:"another-item"},/registered request/],
    ["chat",{chat:"another-chat"},/registered request/],
    ["image",{image_digest:"sha256:"+"a".repeat(64)},/registered request/],
    ["input",{input_sha256:"a".repeat(64)},/registered request/],
    ["request",{request_id:"f".repeat(32)},/registered request/],
    ["phase",{phase:"prepare-web"},/registered request/],
    ["controller",{controller:"different-controller"},/registered request/],
    ["original",{},/original hash mismatch/],
    ["signature",{},/signature rejected/]
  ]) await t.test(name,async st=>{
    const f=trialFixture(st);
    f.append("registered");
    const packet=f.append("succeeded",change,name==="signature" ? generateKeyPairSync("ed25519").privateKey : undefined);
    if (name==="original") packet.original=Buffer.from("changed").toString("base64");
    await assert.rejects(f.call(),pattern);
    assert.equal(f.sent.size,0);
  });
  const f=trialFixture(t);
  await assert.rejects(f.call({requestId:f.opts.reviewParent}),/Invalid protected trial registration/);
  await assert.rejects(f.call({},{read:undefined}),/provider is required/);
  await assert.rejects(runTrialStatus(f.opts),/reader hash mismatch/);
});

test("a signed rejection preserves an owner question raised after read and separately reports a failed native turn",async t=>{
  const f=trialFixture(t);
  f.append("rejected");
  f.beforeSend=()=>{f.item.status="needs_you";};
  assert.equal((await f.call()).state,"delivery_unconfirmed");
  assert.equal((await f.call()).state,"item_inactive");
  assert.equal(f.sent.size,0);
  f.item.status="planned";
  f.beforeSend=undefined;
  f.turn="error";
  assert.equal((await f.call()).state,"turn_failed");
  assert.equal(f.sent.size,1);
});

test("the production registration adapter exposes only a verified pending original to the same Item",async t=>{
  const f=trialFixture(t);
  using db=new DatabaseSync(":memory:");
  const adapter=openNasDeployment({dir:f.directory,db,scope:"synthetic",nativeSession:f.opts.chat,
    orca:async()=>({ok:true,result:{item:f.item}}),trialStatus:async route=>{
      assert.equal(route.requestId,f.opts.requestId);
      return f.source;
    }});
  assert.deepEqual(await adapter.trialRoutes(),[]);
  assert.equal(await adapter.observeWait(f.item),undefined);
  writeFileSync(resolve(f.directory,"nas-deployment.json"),JSON.stringify({travelTrial:[f.opts]}));
  const lookup={itemNumber:f.item.number,requestId:f.opts.requestId,project:"travel"};
  assert.equal((await adapter.status(lookup)).state,"submission_unconfirmed");
  f.append("registered");
  assert.match((await adapter.observeWait(f.item)).note,new RegExp(f.opts.requestId));
  assert.equal((await adapter.status(lookup)).state,"registered");
  assert.equal(await adapter.observeWait({...f.item,uid:"other-item"}),undefined);
  f.append("succeeded");
  assert.equal((await adapter.status(lookup)).state,"succeeded");
  f.source.receipts.pop();
  assert.equal(await adapter.observeWait(f.item),undefined);
  assert.equal((await adapter.status(lookup)).state,"submission_unconfirmed");
});

test("a pause during transport preparation defers the first wake until the same Item is active again", async t => {
  const f = fixture(t);
  f.beforeSend = () => { f.item.status = "needs_you"; };
  const paused = await f.call();
  assert.equal(f.deliveries.size, 0);
  assert.equal((await f.call()).state, "item_inactive");
  f.beforeSend = () => {};
  f.item.status = "in_progress";
  const recovered = await f.call();
  assert.equal(recovered.state, "accepted");
  assert.equal(recovered.requestId, paused.requestId);
  assert.equal(f.deliveries.size, 1);
});

test("the watcher still checks valid routes when the other registration source is malformed", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "nas-reply-watch-"));
  using db = new DatabaseSync(":memory:");
  const path = join(dir.path, "registered-item-replies.json");
  let reads = 0;
  const orca = async () => {
    reads++;
    return { ok: true, result: { item: { number: route.item, uid: route.itemUid,
      status: "needs_you", chat: { id: route.chat }, owner: { botId: route.botId }, assignee: { botId: route.botId } } } };
  };
  writeFileSync(path, JSON.stringify([route]));
  await watchRegisteredItemReplies(dir.path, db, orca, async () => { throw SyntaxError(); })();
  assert.equal(reads, 1);
  writeFileSync(path, "{");
  await watchRegisteredItemReplies(dir.path, db, orca, async () => [route])();
  assert.equal(reads, 2);
});

test("lost acknowledgement and the exact failed native turn remain observable across offline restarts", async t => {
  const f = trialFixture(t);
  const offline = async () => { throw new TrialTransportUnavailable(); };
  assert.equal((await f.call({}, {read:offline})).state, "provider_unavailable");
  f.append("registered");
  assert.equal((await f.call()).state, "awaiting_reply");
  assert.equal((await f.call({}, {read:offline})).state, "provider_unavailable");
  f.append("succeeded");
  f.lost = true;
  const first = await f.call();
  const requestId = first.deliveries[0].requestId;
  const expected = {sourceState:"succeeded", requestId};
  assert.deepEqual((await f.status()).turns, [{...expected, state:"delivery_unconfirmed"}]);
  f.restart();
  f.lost = false;
  f.turn = null;
  assert.equal((await f.call({}, {read:offline})).state, "turn_unconfirmed");
  assert.deepEqual((await f.status(offline)).turns, [{...expected, state:"turn_unconfirmed"}]);
  // The original turn may close the Item before the watcher collects its outcome.
  f.item.status = "done";
  f.turn = "error";
  assert.equal((await f.call({}, {read:offline})).state, "turn_failed");
  f.restart();
  f.turn = null;
  assert.deepEqual((await f.status(offline)).turns, [{...expected, state:"turn_failed", turnOutcome:"error"}]);
  assert.equal((await f.call({}, {read:offline})).state, "turn_failed");
  assert.equal(f.sent.size, 1);
});

test("a malformed or shortened live reply cannot replay saved signed evidence", async t => {
  const f = trialFixture(t);
  f.append("registered");
  f.append("failed");
  f.beforeSend = () => { f.item.status = "needs_you"; };
  assert.equal((await f.call()).state, "delivery_unconfirmed");
  f.beforeSend = undefined;
  f.item.status = "planned";
  f.restart();
  await assert.rejects(f.call({}, {read:async () => { throw SyntaxError("bad live JSON"); }}), /bad live JSON/);
  await assert.rejects(f.call({}, {read:async () => ({receipts:[]})}), /history changed/);
  assert.equal(f.sent.size, 0);
  const offline = async () => { throw new TrialTransportUnavailable(); };
  assert.equal((await f.call({}, {read:offline})).state, "resumed");
  assert.equal(f.sent.size, 1);
});

test("a closed Item recovers lost admission through its exact original turn without sending again", async t => {
  const f = trialFixture(t);
  f.append("rejected");
  f.lost = true;
  const first = await f.call();
  const requestId = first.deliveries[0].requestId;
  assert.equal(first.state, "delivery_unconfirmed");
  f.item.status = "done";
  f.restart();
  const calls = [];
  let observed = {requestId, orcaSessionId:f.opts.chat, status:"done", turn:"own", outcome:"error"};
  const readOnly = {
    send:async () => { calls.push("send"); },
    orca:async args => {
      if (args[0] === "bot") return {ok:true,result:{item:f.item}};
      calls.push(args[1]);
      assert.deepEqual(args.slice(0,3), ["agent","wait",requestId]);
      return {ok:true,result:observed};
    },
  };
  const exact = observed;
  for (const wrong of [{requestId:"another"}, {orcaSessionId:"another"}, {turn:"other"}]) {
    observed = {...exact, ...wrong};
    await f.call({},readOnly);
    assert.equal((await f.status()).turns[0].state, "delivery_unconfirmed");
  }
  observed = exact;
  assert.equal((await f.call({},readOnly)).state, "turn_failed");
  f.restart();
  assert.deepEqual((await f.status()).turns, [{sourceState:"rejected",requestId,state:"turn_failed",turnOutcome:"error"}]);
  assert.equal((await f.call({},readOnly)).state, "turn_failed");
  assert.deepEqual(calls, ["wait","wait","wait","wait"]);
  assert.equal(f.sent.size, 1);
});
