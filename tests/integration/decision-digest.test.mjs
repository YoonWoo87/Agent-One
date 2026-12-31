// 비서가 묻지 않고 정한 것을 하루 한 번 소식 대화로 요약하는 흐름을 가짜 Orca로 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { digestMessage, openDecisionDigest } from "../../packages/runtime/decision-digest.mjs";
import { SUBJECT } from "../../packages/runtime/update-briefing.mjs";

const day = 24 * 3600_000;
const viaCall = (call) => async (input) => input.begin() ? call(["agent", "send", input.target, input.text, "--retry-request", input.requestId]) : null;

function setup() {
  const db = new DatabaseSync(":memory:");
  const calls = [];
  const orca = { chats: [{ id: "home1", home: true, closed: false, title: "Home" }], fail: false };
  const call = async (args) => {
    calls.push(args);
    if (orca.fail) return { ok: false };
    if (args[0] === "bot" && args[1] === "chats") return { ok: true, result: { chats: orca.chats } };
    if (args[0] === "agent" && args[1] === "send") return { ok: true, result: {} };
    throw Error("unexpected " + args.join(" "));
  };
  const digest = openDecisionDigest({ db, scope: "s", call, send: viaCall(call), secretaryBot: () => "bot_biseo" });
  const sent = () => calls.filter((args) => args[0] === "agent");
  return { db, calls, orca, digest, sent };
}

test("nothing is sent without a decision, and a decision waits for the news chat", async () => {
  const f = setup();
  assert.equal((await f.digest.tick(day)).state, "idle");
  assert.equal(f.calls.length, 0);
  f.digest.record({ item: 12, kind: "close", text: "PR 병합과 배포 성공을 확인함" });
  assert.equal((await f.digest.tick(day)).state, "waiting_for_chat");
  assert.equal(f.sent().length, 0, "the digest never asks the Home Chat to open a chat");
});

test("decisions go to the news chat once a day, each only once", async () => {
  const f = setup();
  f.orca.chats.push({ id: "news1", closed: false, title: SUBJECT });
  f.digest.record({ item: 12, kind: "close", text: "PR 병합과 배포 성공을 확인함" });
  f.digest.record({ item: 13, kind: "decision", text: "재시도는 같은 담당에게 맡김 (이유: 원인이 일시적)" });
  const first = await f.digest.tick(day);
  assert.equal(first.state, "sent");
  assert.equal(f.sent().length, 1);
  const text = f.sent()[0][3];
  assert.equal(f.sent()[0][2], "orca_session_id:news1");
  assert.match(text, /비서 자율 결정 요약/u);
  assert.match(text, /Item 12 · 닫음 · PR 병합과 배포 성공을 확인함/u);
  assert.match(text, /Item 13 · 결정 · 재시도는 같은 담당에게 맡김/u);
  f.digest.record({ item: 14, kind: "decision", text: "배포는 내일 오전으로 정함 (이유: 검수 대기)" });
  assert.equal((await f.digest.tick(day + 3600_000)).state, "idle", "a second digest waits a day");
  const second = await f.digest.tick(2 * day + 1);
  assert.equal(second.state, "sent");
  const again = f.sent()[1][3];
  assert.match(again, /Item 14/u);
  assert.doesNotMatch(again, /Item 12|Item 13/u);
});

test("a lost send is retried with the same request and list", async () => {
  const f = setup();
  f.orca.chats.push({ id: "news1", closed: false, title: SUBJECT });
  f.digest.record({ item: 12, kind: "close", text: "완료 확인" });
  f.orca.fail = false;
  const failing = openDecisionDigest({ db: f.db, scope: "s", call: async (args) => args[1] === "chats" ? { ok: true, result: { chats: f.orca.chats } } : { ok: false },
    send: async (input) => { input.begin(); return { ok: false }; }, secretaryBot: () => "bot_biseo" });
  assert.equal((await failing.tick(day)).state, "unavailable");
  const pending = f.db.prepare("SELECT pending_request,pending_message FROM runtime_decision_digest").get();
  assert.ok(pending.pending_request);
  f.digest.record({ item: 99, kind: "decision", text: "다음 요약으로" });
  assert.equal((await f.digest.tick(day)).state, "sent");
  const retried = f.sent()[0];
  assert.equal(retried[retried.indexOf("--retry-request") + 1], pending.pending_request);
  assert.equal(retried[3], pending.pending_message);
  assert.doesNotMatch(retried[3], /Item 99/u);
});

test("a check only the owner can do is shown for a week and never needs an answer", async () => {
  const f = setup();
  f.orca.chats.push({ id: "news1", closed: false, title: SUBJECT });
  const now = Date.now();
  const { open } = f.digest.ownerChecks({ itemNumber: 12, add: "휴대폰에서 알림이 오는지" });
  assert.equal(f.digest.ownerChecks({ itemNumber: 12, add: "휴대폰에서 알림이 오는지" }).open.length, 1, "the same check is not listed twice");
  assert.equal((await f.digest.tick(now + 1)).state, "sent");
  assert.match(f.sent()[0][3], /확인 1 · Item 12 · 휴대폰에서 알림이 오는지/u);
  assert.equal((await f.digest.tick(now + 8 * day)).state, "idle", "an unanswered check is dropped after a week");
  assert.equal(f.digest.ownerChecks({ settle: { id: open[0].id, result: "됨" } }).open.length, 0);
  assert.equal(f.digest.ownerChecks({ settle: { id: open[0].id, result: "됨" } }).state, "check_not_found");
});

test("where the time went is sent even on a day without a decision", async () => {
  const f = setup();
  f.orca.chats.push({ id: "news1", closed: false, title: SUBJECT });
  const asked = [];
  const digest = openDecisionDigest({ db: f.db, scope: "s", call: async (args) => ({ ok: true, result: { chats: f.orca.chats } }),
    send: async (input) => { input.begin(); asked.push(input.text); return { ok: true }; }, secretaryBot: () => "bot_biseo",
    timeReport: (since, now) => { asked.push(now - since); return ["아직 풀리지 않은 대기 · Item 12 · 앞 Item 차례(Item 9) · 6시간째"]; } });
  assert.equal((await digest.tick(100 * day)).state, "sent");
  assert.equal(asked[0], 2 * day, "a long silence reports the last two days only");
  assert.match(asked[1], /새로 정한 것이 없습니다[\s\S]*Item 12 · 앞 Item 차례\(Item 9\) · 6시간째/u);
});

test("objections and proposals are shown with the secretary's answer", async () => {
  const f = setup();
  f.orca.chats.push({ id: "news1", closed: false, title: SUBJECT });
  const digest = openDecisionDigest({ db: f.db, scope: "s", call: async () => ({ ok: true, result: { chats: f.orca.chats } }), secretaryBot: () => "bot_biseo",
    issueReport: () => ["이의 1 · ui_ux_pm · 달력이 먼저여야 합니다 (근거: 사용 기록 3건) · 비서: 받아들이지 않음, 이번 범위가 아님"],
    send: async (input) => { f.text = input.text; input.begin(); return { ok: true }; } });
  assert.equal((await digest.tick(day)).state, "sent");
  assert.match(f.text, /이의 1 · ui_ux_pm · 달력이 먼저여야 합니다/u);
  assert.match(f.text, /ownerSaid/u);
});

test("repeated decisions become one line with a count", () => {
  const row = { item: 7, kind: "decision", text: "진행 확인" };
  const text = digestMessage([row, { ...row, item: 8 }, row, row], "2026-12-27");
  assert.equal(text.match(/Item 7 /gu).length, 1);
  assert.match(text, /진행 확인 \(같은 결정 3번\)/u);
});

test("a busy day fits in one digest, and unanswered words are answered before they are shown", () => {
  const long = "가".repeat(300), rows = [{ item: 1, kind: "screen", text: long }, ...Array.from({ length: 30 }, (_, index) => ({ item: index + 2, kind: "decision", text: long }))];
  const text = digestMessage(rows, "2026-12-28", [], [], ["소유자의 말 3 · 왜 이렇게 오래 걸려 · 비서가 아직 답하지 않음"]);
  assert.match(text, /스무 줄 안으로/u);
  assert.ok(text.includes(`Item 1 · 화면(먼저 만듦) · ${long}`), "a screen keeps where to see it");
  assert.ok(text.includes(`Item 2 · 결정 · ${"가".repeat(140)}…`));
  assert.match(text, /answer로 먼저 답하고/u);
  assert.doesNotMatch(digestMessage(rows.slice(0, 3), "2026-12-28", [], [], ["제안 1 · 고침"]), /스무 줄|먼저 답하고/u);
});

test("a hundred decisions go out in one day", async () => {
  const f = setup();
  f.orca.chats.push({ id: "news1", closed: false, title: SUBJECT });
  for (let item = 1; item <= 101; item++) f.digest.record({ item, kind: "decision", text: "결정 " + item });
  await f.digest.tick(day);
  assert.match(f.sent()[0][3], /결정 100(?!\d)/u);
  assert.doesNotMatch(f.sent()[0][3], /결정 101/u);
});

test("the weekly fix and changed ways of working reach the digest only when there are any", () => {
  const text = digestMessage([], "2027-01-04", [], [], [], ["확인 필요 3 · 결론부터 쓴다"], ["이번 주 고칠 원인 하나를 고를 차례입니다(1회)."]);
  assert.match(text, /매주 개선입니다[\s\S]*1회[\s\S]*작업 방식[\s\S]*확인 필요 3/u);
  assert.doesNotMatch(digestMessage([], "2027-01-04"), /매주 개선|작업 방식/u);
});
