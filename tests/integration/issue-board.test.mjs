// 봇의 이의와 제안, 소유자의 말이 안건으로 모이고 답과 함께 요약에 실리는지 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openIssueBoard } from "../../packages/runtime/issue-board.mjs";
import { screenNext } from "../../packages/runtime/release-bundle.mjs";

const day = 24 * 60 * 60_000;
function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE runtime_assignment(scope TEXT,assignment TEXT,role TEXT,reply TEXT,replied_at INTEGER) STRICT");
  const reply = (assignment, body, at = Date.now()) => db.prepare("INSERT INTO runtime_assignment VALUES('s',?,'software_pm',?,?)").run(assignment, JSON.stringify(body), at);
  return { db, reply, issues: openIssueBoard({ db, scope: "s" }) };
}

test("an objection without evidence becomes a proposal, and repeated reads add nothing", () => {
  const f = setup();
  f.reply("a1", { objection: { what: "순서가 틀렸습니다" }, proposals: ["둘째 제안", "셋째 제안", "넷째 제안", "다섯째 제안"] });
  f.reply("a2", { objection: "문자열", proposals: "문자열" });
  f.issues.scan();
  const { open, proposals } = f.issues.board({});
  assert.equal(open.length, 0);
  assert.deepEqual(proposals.map(({ text }) => text), ["순서가 틀렸습니다", "둘째 제안", "셋째 제안", "넷째 제안"]);
});

test("an unanswered objection stays in every digest and an answered one is shown once", () => {
  const f = setup(), now = Date.now();
  f.reply("a1", { objection: { what: "표보다 달력", evidence: "기록 3건" } }, now - 3 * day);
  assert.match(f.issues.report(now - day)[0], /비서가 아직 답하지 않음/u);
  const [{ id }] = f.issues.board({}).open;
  f.issues.board({ answer: { id, verdict: "reject", reason: "이번 범위가 아님" } });
  assert.match(f.issues.report(now - day)[0], /근거: 기록 3건.*비서: 받아들이지 않음, 이번 범위가 아님/u);
  assert.deepEqual(f.issues.report(Date.now() + 1), []);
});

test("the owner's decision is final", () => {
  const f = setup();
  const [{ id, kind }] = f.issues.board({ add: "왜 이렇게 오래 걸려" }).open;
  assert.equal(kind, "소유자의 말");
  f.issues.board({ answer: { id, verdict: "accept", reason: "차례 대기를 없앰", ownerSaid: "그렇게 해" } });
  assert.equal(f.issues.board({ answer: { id, verdict: "reject", reason: "번복" } }).state, "issue_not_found_or_decided_by_owner");
  assert.match(f.issues.report(0)[0], /소유자 결정: 그렇게 해/u);
  assert.throws(() => f.issues.board({ answer: { id, verdict: "hold", reason: "x" } }), /verdict/);
});

// 소유자의 말 두 건이 적히기만 하고 10시간 넘게 답이 없었다(2026-12-28).
test("the owner's words stay in front of the secretary until answered", () => {
  const f = setup();
  f.reply("a1", { disposition: "ready" });
  assert.deepEqual(f.issues.raisedBy("a1"), {});
  const added = f.issues.board({ add: "왜 이렇게 오래 걸려" });
  assert.match(added.next, /이번 차례에/u);
  const shown = f.issues.raisedBy("a1");
  assert.equal(shown.ownerWords[0].text, "왜 이렇게 오래 걸려");
  assert.equal(shown.objections, undefined);
  f.issues.board({ answer: { id: added.open[0].id, verdict: "accept", reason: "차례 대기를 없앰" } });
  assert.deepEqual(f.issues.raisedBy("a1"), {});
});

test("the owner's words are shown in the chat that heard them", () => {
  const f = setup(), travel = openIssueBoard({ db: f.db, scope: "s", chat: "travel" }), v3 = openIssueBoard({ db: f.db, scope: "s", chat: "v3" });
  travel.board({ add: "왜 이렇게 오래 걸려" });
  assert.equal(travel.raisedBy("a1").ownerWords.length, 1);
  assert.deepEqual(v3.raisedBy("a1"), {});
  assert.match(v3.report(0)[0], /비서가 아직 답하지 않음$/u);
});

// 하루에 싣는 수를 넘은 제안은 다음 날로 넘어가지 않고 사라졌다(2026-12-31: 224건 중 179건).
test("proposals beyond one digest go into the next, and an unsent digest loses none", () => {
  const f = setup(), now = Date.now(), first = now - 2 * day;
  for (let index = 0; index < 50; index++) f.reply("a" + index, { proposals: [1, 2, 3].map((each) => `제안 ${index}-${each}`) }, first - day);
  const shown = (since, at) => f.issues.report(since, at).filter((line) => line.startsWith("제안 ") && !line.includes("다음 요약에"));
  const one = shown(0, first);
  assert.equal(one.length, 100);
  assert.match(f.issues.report(0, first).at(-1), /제안 50건은 다음 요약에/u);
  assert.deepEqual(shown(0, first + 600_000), one, "not sent yet");
  const two = shown(first + 600_000, first + day);
  assert.equal(two.length, 50);
  assert.equal(new Set([...one, ...two]).size, 150);
  assert.deepEqual(shown(first + day, now), []);
});

test("a finished fix without a place to see it asks the secretary to name one", () => {
  const next = (release) => screenNext(JSON.stringify({ disposition: "ready", requiredOutputs: { release } })).screenNext;
  assert.match(next({ commit: "a" }), /까닭도 없습니다.*whereToSee/u);
  assert.match(next({ previewSkipped: "휴대폰 앱이라 PC 명령이 없음" }), /휴대폰 앱이라/u);
  assert.equal(next({ preview: { address: "http://127.0.0.1:3000" } }), undefined);
  assert.equal(next({ previewSkipped: "no screen change" }), undefined);
  assert.equal(next(undefined), undefined);
  assert.deepEqual(screenNext("free text"), {});
});
