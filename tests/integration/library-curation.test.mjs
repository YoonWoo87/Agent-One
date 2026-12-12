// 하루 한 번 도서관봇 전용 대화에 위키 정리를 맡기는 흐름을 가짜 Orca로 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { curationSubject, openLibraryCuration } from "../../packages/runtime/library-curation.mjs";

const day = 24 * 3600_000;
const bot = "bot_wiki";

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE runtime_checkpoints(scope TEXT, source TEXT, goal TEXT, revision INTEGER, kind TEXT, checkpoint_id TEXT,
    request TEXT, pending TEXT, receipt TEXT, text_by_path TEXT, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope, source)) STRICT;`);
  const add = (source, { receipt = "{}", revoked = 0, scope = "s" } = {}) => db.prepare(
    "INSERT INTO runtime_checkpoints VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(scope, source, "item-" + source, 1, "item_closed", "v1",
    JSON.stringify({ manifest: { files: [{ path: source + ".md" }] } }), null, receipt, null, revoked);
  const calls = [];
  const orca = { chats: [{ id: "home1", home: true, closed: false, title: "Home" }], fail: false };
  const call = async (args) => {
    calls.push(args);
    if (orca.fail) return { ok: false };
    if (args[0] === "bot" && args[1] === "chats") return { ok: true, result: { chats: orca.chats } };
    if (args[0] === "agent" && args[1] === "send") return { ok: true, result: {} };
    throw Error("unexpected " + args.join(" "));
  };
  let enabled = true;
  const curation = openLibraryCuration({ db, scope: "s", call, librarianBot: () => bot, enabled: () => enabled });
  return { db, add, calls, orca, curation, disable: () => { enabled = false; } };
}

test("nothing new or a disabled library never calls Orca", async () => {
  const fixture = setup();
  assert.equal((await fixture.curation.tick(1000)).state, "idle");
  fixture.add("a", { receipt: null });
  fixture.add("b", { revoked: 1 });
  fixture.add("c", { scope: "other" });
  assert.equal((await fixture.curation.tick(2000)).state, "idle");
  fixture.add("d");
  fixture.disable();
  assert.equal((await fixture.curation.tick(3000)).state, "idle");
  assert.equal(fixture.calls.length, 0);
});

test("the Home Chat is asked once for a dedicated chat, then new archives go there once a day", async () => {
  const fixture = setup();
  fixture.add("a");
  fixture.add("b");
  const start = 10 * day;
  assert.equal((await fixture.curation.tick(start)).state, "requested");
  const ask = fixture.calls.at(-1);
  assert.deepEqual(ask.slice(0, 3), ["agent", "send", "orca_session_id:home1"]);
  assert.match(ask[3], new RegExp(`--to bot:${bot} --chat new --type handoff --subject '${curationSubject}'`));
  // 대화가 아직 없으면 하루 안에는 다시 부탁하지 않고, 10분 안에는 Orca도 부르지 않는다.
  const before = fixture.calls.length;
  assert.equal((await fixture.curation.tick(start + 60_000)).state, "idle");
  assert.equal(fixture.calls.length, before);
  assert.equal((await fixture.curation.tick(start + 11 * 60_000)).state, "waiting_for_chat");

  fixture.orca.chats.push({ id: "curate1", closed: false, title: curationSubject, lastActivityAt: 1 });
  const sent = await fixture.curation.tick(start + 22 * 60_000);
  assert.deepEqual(sent, { state: "sent", chat: "curate1", count: 2 });
  const message = fixture.calls.at(-1);
  assert.deepEqual(message.slice(0, 3), ["agent", "send", "orca_session_id:curate1"]);
  assert.match(message[3], /^PROMOTE \d{4}-\d{2}-\d{2} 정기 정리/u);
  assert.match(message[3], /item_closed · sourceId a · a\.md\n- item_closed · sourceId b · b\.md$/u);
  assert.ok(message.includes("--retry-request"));

  // 같은 날에는 새 보관본이 생겨도 다시 보내지 않는다. 다음 날에는 새 것만 보낸다.
  fixture.add("c");
  assert.equal((await fixture.curation.tick(start + day / 2)).state, "idle");
  const next = await fixture.curation.tick(start + 22 * 60_000 + day);
  assert.deepEqual(next, { state: "sent", chat: "curate1", count: 1 });
  assert.match(fixture.calls.at(-1)[3], /sourceId c · c\.md$/u);
});

test("a lost send reuses the same request ID and does not advance", async () => {
  const { db, add } = setup();
  add("a");
  const chats = [{ id: "curate1", closed: false, title: curationSubject }];
  const ids = [];
  // 대화 목록은 읽히고 전송 응답만 처음 한 번 잃는다.
  const call = async (args) => {
    if (args[1] === "chats") return { ok: true, result: { chats } };
    ids.push(args[args.indexOf("--retry-request") + 1]);
    return ids.length === 1 ? { ok: false } : { ok: true, result: {} };
  };
  const curation = openLibraryCuration({ db, scope: "s", call, librarianBot: () => bot, enabled: () => true });
  assert.equal((await curation.tick(10 * day)).state, "unavailable");
  assert.deepEqual(await curation.tick(10 * day + 11 * 60_000), { state: "sent", chat: "curate1", count: 1 });
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});
