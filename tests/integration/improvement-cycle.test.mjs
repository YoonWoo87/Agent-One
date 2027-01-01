// 매주 원인 하나를 고르고, 고친 뒤 4주 동안 같은 증상이 줄었는지 판정하는 순환을 가짜 시계로 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openImprovementCycle } from "../../packages/runtime/improvement-cycle.mjs";
import { openIssueBoard } from "../../packages/runtime/issue-board.mjs";

const day = 24 * 3600_000, start = Date.now() - 200 * day;
function setup(pausedUntil = 0) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE runtime_assignment(scope TEXT,assignment TEXT,role TEXT,reply TEXT,defect TEXT,replied_at INTEGER) STRICT;
    CREATE TABLE runtime_item_time(scope TEXT,state TEXT,started_at INTEGER,seen_at INTEGER,ended_at INTEGER) STRICT`);
  const board = openIssueBoard({ db, scope: "s" });
  let n = 0;
  // 한 주에 회신 60건, 그 가운데 slow건이 시험 때문에 늦고 waited번 앞 Item을 오래 기다린다.
  const weekOf = (at, slow, waited = 0) => {
    for (let i = 0; i < 60; i++) db.prepare("INSERT INTO runtime_assignment VALUES('s',?,'software_pm',?,NULL,?)")
      .run("a" + n++, JSON.stringify({ disposition: "ready", ...(i < slow && { timeOver: { cause: "tests", note: "느림" } }) }), at + i * 60_000);
    for (let i = 0; i < waited; i++) db.prepare("INSERT INTO runtime_item_time VALUES('s','item',?,?,NULL)").run(at + i, at + i + 3 * 3600_000);
  };
  return { db, board, weekOf, ...openImprovementCycle({ db, scope: "s", pausedUntil, wayProposals: board.wayProposals, settleProposals: board.settleProposals }) };
}
const pick = { symptom: "over_tests", cause: "전체 시험을 매번 돌린다", change: "바뀐 부분만 돌린다" };

test("a quiet week asks for nothing", () => {
  const f = setup();
  assert.deepEqual(f.report(0, start), []);
  assert.throws(() => f.cycle({ choose: pick }, start), /No cause is due/);
});

test("nothing is due while the pause lasts, and it starts again by itself", () => {
  const f = setup(start + 10 * day);
  f.weekOf(start + 3 * day, 12);
  assert.deepEqual(f.report(0, start + 6 * day), []);
  assert.match(f.report(0, start + 10 * day)[0], /고칠 원인 하나를 고를 차례/u);
});

test("one cause is chosen, applied and judged after four weeks", () => {
  const f = setup();
  f.weekOf(start, 12, 5);
  const now = start + 6 * day;
  const [line] = f.report(0, now);
  assert.match(line, /1회.*시간 초과: 시험이 느림 12건\(지난주 0건\), 앞 Item을 2시간 넘게 기다림 5건/u);
  const chosen = f.cycle({ choose: pick }, now);
  assert.match(chosen.next, /improve\/.*독립 검수/u);
  assert.equal(chosen.step, "apply");
  // 반영하지 않은 채로는 다음 원인을 고르지 않고, 매일 다시 알린다.
  assert.match(f.report(now, now + 9 * day)[0], /아직 반영되지 않았습니다\(고른 지 9일\)/u);
  f.cycle({ applied: { reference: "PR 400" } }, now + 9 * day);
  for (let i = 0; i < 4; i++) f.weekOf(now + (10 + 7 * i) * day, 3);
  const judged = now + 38 * day;
  assert.match(f.report(judged - day, judged)[0], /1회 "시간 초과: 시험이 느림" 판정: 줄어서 유지 \(100건당 20 → 5\)/u);
  assert.equal(f.cycle({}, judged).rounds[0].conclusion, "줄어서 유지");
});

// 이의는 12월 26일부터 세기 시작해, 그 전 회신까지 나누면 고치기 전 값이 낮아졌다(2027-01-01).
test("weeks before a symptom was first counted do not lower the value before the fix", () => {
  const f = setup(), now = start + 28 * day;
  for (let i = 0; i < 3; i++) f.weekOf(start + (1 + 7 * i) * day, 0);
  f.weekOf(start + 22 * day, 12);
  f.cycle({ choose: pick }, now);
  f.cycle({ applied: { reference: "PR 1" } }, now);
  // 고치기 전 판이 적어 둔 낮은 값도 판정할 때 다시 센다.
  f.db.exec("UPDATE runtime_improvement SET before_rate=5");
  f.weekOf(now + day, 15);
  assert.match(f.report(now, now + 29 * day)[0], /100건당 20 → 25, 실패해서 다시 맡김은 100건당 0 → 0/u);
});

test("a fix that did not help waits for a decision, and a third fix of one symptom needs the common cause", () => {
  const f = setup();
  let now = start;
  for (let round = 1; round <= 2; round++) {
    f.weekOf(now, 12);
    now += 6 * day;
    f.cycle({ choose: pick }, now);
    f.cycle({ applied: { reference: "PR " + round } }, now);
    f.weekOf(now + 2 * day, 20);
    now += 29 * day;
    assert.match(f.report(now - day, now).at(0), /줄지 않았습니다/u);
    f.cycle({ conclude: { round, decision: "되돌림, 효과 없음" } }, now);
    assert.ok(!f.report(now, now).some((line) => /줄지 않았습니다/u.test(line)));
  }
  f.weekOf(now, 12);
  now += 6 * day;
  assert.throws(() => f.cycle({ choose: pick }, now), /commonCause/);
  assert.equal(f.cycle({ choose: { ...pick, commonCause: "시험 환경이 하나뿐이다" } }, now).step, "apply");
});

test("after four rounds only the owner's word continues the cycle", () => {
  const f = setup();
  let now = start;
  for (const symptom of ["over_tests", "wait_item", "blocked", "rework"]) {
    f.weekOf(now, 12, 3);
    now += 6 * day + 3600_000;
    f.cycle({ choose: { ...pick, symptom } }, now);
    f.cycle({ applied: { reference: symptom } }, now);
    now += day;
  }
  f.weekOf(now, 12);
  assert.equal(f.cycle({}, now + day).step, "waiting");
  now += 30 * day;
  f.report(0, now);
  for (const { round, conclusion } of f.cycle({}, now).rounds) if (!conclusion) f.cycle({ conclude: { round, decision: "둠" } }, now);
  assert.match(f.report(now, now).at(-1), /소유자에게 계속할지/u);
  f.weekOf(now - day, 12);
  assert.equal(f.cycle({ extend: { ownerWords: "계속해" } }, now).step, "choose");
});

test("way-of-working proposals are offered apart from follow-up tasks and closed by the round", () => {
  const f = setup();
  f.db.prepare("INSERT INTO runtime_assignment VALUES('s','p1','ui_ux_pm',?,NULL,?)").run(JSON.stringify({ proposals: [
    { kind: "way", text: "배정에 시험 범위를 적는다" }, { kind: "task", text: "달력 색을 고친다" }, "종류 없는 예전 제안"] }), Date.now());
  const offered = f.cycle().proposals;
  assert.deepEqual(offered.map(({ text }) => text), ["배정에 시험 범위를 적는다", "종류 없는 예전 제안"]);
  assert.deepEqual(f.cycle({ dismiss: { proposals: [offered[1].id], reason: "이미 있음" } }).proposals.map(({ id }) => id), [offered[0].id]);
  assert.throws(() => f.cycle({ dismiss: { proposals: [offered[1].id], reason: "다시" } }), /open proposal/);
});
