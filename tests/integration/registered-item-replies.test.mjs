// 등록 소스의 응답과 원래 Item을 연결하는 전달·회수 계약을 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { receiveRegisteredItemReply, watchRegisteredItemReplies } from "../../packages/runtime/registered-item-replies.mjs";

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
