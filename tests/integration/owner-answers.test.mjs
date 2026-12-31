// 소유자 답을 Item 기록에서 찾아 모으고 비슷한 질문을 찾는 흐름을 가짜 Orca로 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { likeness, openOwnerAnswers } from "../../packages/runtime/owner-answers.mjs";

const minute = 60_000, start = Date.UTC(2026, 11, 26);
function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE runtime_item_question(scope TEXT NOT NULL,item TEXT NOT NULL,question TEXT NOT NULL,review TEXT,asked_at INTEGER NOT NULL) STRICT");
  const events = [], calls = [];
  const call = async (args) => {
    calls.push(args);
    const after = args.includes("--after") ? Number(args[args.indexOf("--after") + 1].slice(1)) : 0;
    const rest = events.filter((event) => Number(event.id.slice(1)) > after), page = rest.slice(0, 2);
    return { ok: true, result: { item: { uid: args[3], number: 41 }, events: page, ...(rest.length > 2 ? { nextCursor: page.at(-1).id } : {}) } };
  };
  const answers = openOwnerAnswers({ db, scope: "s", call, kinds: { scope: "목표·범위 변경", owner_action: "소유자만 할 수 있는 조치" } });
  const ask = (...prompts) => prompts.forEach((prompt) => db.prepare("INSERT INTO runtime_item_question VALUES('s','item_a',?,NULL,?)").run(prompt, start + prompts.indexOf(prompt)));
  const event = (kind, actor, data) => events.push({ id: "e" + (events.length + 1), kind, actor: { kind: actor }, data, at: start + events.length });
  return { db, calls, answers, ask, event };
}
const asked = (...prompts) => ({ text: "질문", ask: { context: "확인한 시도\n질문 종류 — 목표·범위 변경\n승인 범위", questions: prompts.map((prompt) => ({ prompt })) } });

test("an answer is found after the question, and an earlier owner comment is not taken for it", async () => {
  const f = setup();
  f.ask("앨범 공유까지 이번에 넣을까요?");
  f.event("commented", "owner", { text: "빨리 해 줘" });
  f.event("status", "bot", {});
  f.event("commented", "bot", asked("앨범 공유까지 이번에 넣을까요?"));
  await f.answers.collect(start);
  assert.deepEqual(f.answers.find("앨범 공유를 넣을까요?").answers, []);
  f.event("commented", "owner", { text: "다음에 하자", answers: "e3" });
  const before = f.calls.length;
  await f.answers.collect(start + minute);
  assert.equal(f.calls.length, before, "an open question is not read again within five minutes");
  await f.answers.collect(start + 6 * minute);
  assert.equal(f.calls.at(-1)[f.calls.at(-1).indexOf("--after") + 1], "e2", "the next read starts just before the question");
  const [found] = f.answers.find("앨범 공유를 넣을까요?").answers;
  assert.deepEqual([found.itemNumber, found.answer, found.kind], [41, "다음에 하자", "scope"]);
  assert.equal(f.answers.sameAsked("앨범 공유까지 이번에 넣을까요?", "scope", "item_a").length, 0, "the same Item keeps its own check");
  assert.equal(f.answers.sameAsked("앨범 공유까지 이번에 넣을까요?", "owner_action", "item_b").length, 0);
  assert.equal(f.answers.sameAsked("앨범 공유도 이번에 넣을까요?", "scope", "item_b").length, 1);
  const done = f.calls.length;
  await f.answers.collect(start + 60 * minute);
  assert.equal(f.calls.length, done, "an answered question is final");
});

test("one card with several questions gives each question its own answer", async () => {
  const f = setup();
  f.ask("지도를 바꿀까요?", "알림을 끌까요?");
  f.event("commented", "bot", asked("지도를 바꿀까요?", "알림을 끌까요?"));
  f.event("commented", "owner", { text: "지도를 바꿀까요? → 승인\n알림을 끌까요? → 보류", answers: "e1" });
  await f.answers.collect(start);
  assert.equal(f.answers.find("지도를 바꿀까요?").answers[0].answer, "승인");
  assert.equal(f.answers.find("알림을 끌까요?").answers[0].answer, "보류");
});

test("an unreadable Item leaves the question open", async () => {
  const f = setup();
  f.ask("앨범을 지울까요?");
  const broken = openOwnerAnswers({ db: f.db, scope: "s", call: async () => { throw Error("timeout"); }, kinds: {} });
  await broken.collect(start);
  assert.deepEqual(broken.find("앨범을 지울까요?").answers, []);
});

test("likeness ignores spacing, numbers and particles", () => {
  assert.ok(likeness("휴대폰에서 알림이 왔나요?", "휴대폰 알림이 왔나요") > 0.6);
  assert.ok(likeness("운영에 배포할까요?", "휴대폰에서 알림이 왔나요?") < 0.2);
});

// 비서는 짧은 말로 찾는데 질문은 길어, 겹친 비율로 견주면 있는 답도 놓친다(2026-12-28).
test("a few words find a long question or its answer, and unrelated words do not", async () => {
  const f = setup();
  const long = "여행 앱 새 버전을 스토어에 올리기 전에 카드 결제 알림 읽기 권한을 그대로 유지한 채로 게시해도 될까요?";
  f.ask(long);
  f.event("commented", "bot", asked(long));
  f.event("commented", "owner", { text: "캡처 공유까지 담아서 한 번에 배포해", answers: "e1" });
  await f.answers.collect(start);
  assert.equal(f.answers.find("카드 알림 권한").answers.length, 1);
  assert.equal(f.answers.find("캡처 공유").answers.length, 1);
  assert.equal(f.answers.find("카드 알림 권한").recent, undefined);
  for (const query of ["데이터베이스 백업 주기", undefined]) {
    const missed = f.answers.find(query);
    assert.deepEqual(missed.answers, []);
    assert.deepEqual(missed.recent.map(({ itemNumber }) => itemNumber), [41]);
  }
});
