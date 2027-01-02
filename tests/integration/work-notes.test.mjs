// 기능 기록장이 관련 배정에만 실리고 고쳐 쓰기로 유지되는지, 결과표가 실제 커밋과 대조되는지 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openWorkNotes } from "../../packages/runtime/work-notes.mjs";
import { curationMessage } from "../../packages/runtime/library-curation.mjs";
import { mergeProjectBrief, readProjectBrief, updateProjectProgress } from "../../packages/runtime/project-session.mjs";
import { createFormalWorkflowFixture } from "./formal-workflow-fixture.mjs";

const now = Date.now(), day = 24 * 3600_000;
function repository(dir) {
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "next");
  const commit = (file, text) => { mkdirSync(join(dir, "src"), { recursive: true }); writeFileSync(join(dir, file), text); git("add", "."); git("commit", "-qm", file); return git("rev-parse", "HEAD"); };
  return { git, commit };
}
function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE runtime_assignment(scope TEXT,assignment TEXT,reply TEXT,replied_at INTEGER,body TEXT) STRICT");
  const notes = openWorkNotes({ db, scope: "s" });
  notes.manage({ project: { name: "앱", enabled: true, aliases: ["app"] } });
  const reply = (assignment, body, { project = "앱", at = now, noted = true } = {}) => { db.prepare("INSERT INTO runtime_assignment VALUES('s',?,?,?,?)")
    .run(assignment, JSON.stringify(body), at, JSON.stringify({ projectRef: project, ...(noted && { teamNote: "handoff/x.md" }) })); return JSON.stringify(body); };
  const card = (body, extra = {}) => ({ name: "사진 올리기", version: 0, words: ["앨범"], files: ["src/upload.ts"], body, ...extra });
  return { db, notes, reply, card, assign: (text, projectRef = "앱") => notes.forAssignment({ projectRef, text, now }) };
}

test("a project gets cards under any of its names until it is turned off", async () => {
  const f = setup();
  f.reply("a1", { cards: [f.card("올리기는 src/upload.ts에 있다")] });
  f.reply("a2", { cards: [f.card("꺼진 방식의 회신", { name: "달력" })] }, { noted: false });
  const got = await f.assign("앨범에서 사진이 안 올라간다", "APP");
  assert.deepEqual(got.featureCards, [{ name: "사진 올리기", version: 1, files: ["src/upload.ts"], body: "올리기는 src/upload.ts에 있다", checkAgain: ["src/upload.ts"] }]);
  assert.deepEqual(got.cardNames, ["사진 올리기"]);
  assert.equal((await f.assign("로그인 문구를 바꾼다")).featureCards, undefined);
  const other = await f.assign("앨범", "다른 일");
  assert.ok(other.cardRule);
  assert.equal(other.featureCards, undefined);
  assert.equal(await f.notes.forAssignment({ text: "앨범" }), undefined);
  f.notes.manage({ project: { name: "app", enabled: false } });
  assert.equal(await f.assign("앨범"), undefined);
  assert.equal(f.notes.manage().projects[0].cards.length, 1);
});

test("a card is rewritten in place, and a long or outdated rewrite waits to be merged", async () => {
  const f = setup();
  f.reply("a1", { cards: [f.card("첫 내용")] }, { at: now - 5 });
  await f.assign("앨범");
  f.reply("a2", { cards: [f.card("고친 내용", { version: 1 })] }, { at: now - 4 });
  f.reply("a3", { cards: [f.card("늦게 온 내용", { version: 1 })] }, { at: now - 3 });
  let [card] = (await f.assign("앨범")).featureCards;
  assert.deepEqual([card.version, card.body, card.notMerged], [2, "고친 내용", "늦게 온 내용"]);
  f.reply("a4", { cards: [f.card("둘을 합친 내용", { version: 2 })] }, { at: now - 2 });
  [card] = (await f.assign("앨범")).featureCards;
  assert.deepEqual([card.version, card.body, card.notMerged], [3, "둘을 합친 내용", undefined]);
  f.reply("a5", { cards: [f.card("가".repeat(2001), { version: 3 })] }, { at: now - 1 });
  [card] = (await f.assign("앨범")).featureCards;
  assert.deepEqual([card.version, card.body, card.notMerged.length], [3, "둘을 합친 내용", 2001]);
});

test("at most three cards go along, and a card unused for 60 days is put away without being deleted", async () => {
  const f = setup();
  f.reply("a1", { cards: [1, 2, 3, 4].map((n) => f.card("내용", { name: "사진 " + n })) });
  assert.equal((await f.assign("앨범")).featureCards.length, 3);
  assert.equal((await f.notes.forAssignment({ projectRef: "앱", text: "앨범", now: now + 61 * day })).featureCards, undefined);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM runtime_feature_card WHERE archived IS NOT NULL").get().n, 4);
});

test("a card names the files that changed after it was written, and the result table is checked against the repository", async () => {
  using dir = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-notes-"));
  const f = setup(), repo = repository(dir.path), first = repo.commit("src/upload.ts", "1");
  const release = { repository: dir.path, branch: "next", commit: first, testsPassed: true, fixes: [{ what: "고침", commit: first, tests: "3개 통과" }], sensitive: [] };
  const good = f.reply("a1", { requiredOutputs: { release }, cards: [f.card("내용")] });
  const checked = await f.notes.check("a1", good);
  assert.deepEqual(checked.resultCheck, { state: "ok", sensitive: [] });
  assert.match(checked.resultNext, /독립 검수와 전체 시험 없이 바로 배포/u);
  let got = await f.assign("앨범");
  assert.equal(got.featureCards[0].checkAgain, undefined);
  assert.deepEqual([got.repositoryState.commit, got.repositoryState.branch], [first, "next"]);
  const second = repo.commit("src/upload.ts", "2");
  got = await f.assign("앨범");
  assert.deepEqual(got.featureCards[0].checkAgain, ["src/upload.ts"]);

  const bad = f.reply("a2", { requiredOutputs: { release: { ...release, fixes: [{ commit: second, tests: "" }], sensitive: ["money", "secret"] } } });
  const { resultCheck } = await f.notes.check("a2", bad);
  assert.equal(resultCheck.state, "incomplete");
  assert.deepEqual(resultCheck.sensitive, ["돈", "키·비밀값"]);
  assert.match(resultCheck.problems.join("\n"), /묶음 커밋 .*에 없음\n1번째 수정의 시험 결과가 없음/u);
  assert.deepEqual(await f.notes.check("none", good), {});
  f.reply("a3", { requiredOutputs: { release } }, { noted: false });
  assert.deepEqual(await f.notes.check("a3", good), {});
});

test("a repository that cannot be read does not hold the assignment", async () => {
  const f = setup();
  f.reply("a1", { requiredOutputs: { release: { repository: join(tmpdir(), "agent-one-no-such-repository"), branch: "next", commit: "a".repeat(40) } }, cards: [f.card("내용")] });
  const got = await f.assign("앨범");
  assert.equal(got.repositoryState, undefined);
  assert.deepEqual(got.featureCards[0].checkAgain, ["src/upload.ts"]);
});

test("changed cards go to the library once per version, as whole notes", async () => {
  const f = setup();
  f.reply("a1", { cards: [f.card("첫 내용")] }, { at: now - 5 });
  await f.assign("앨범");
  const [first] = f.notes.forCuration(() => false);
  assert.match(curationMessage([], "2026-12-31", [], [first]), /본문을 통째로 바꾼다[\s\S]*기능 기록장 · 앱 · 사진 올리기\n첫 내용/u);
  assert.deepEqual(f.notes.forCuration((source) => source === first.source), []);
  f.reply("a2", { cards: [f.card("고친 내용", { version: 1 })] });
  await f.assign("앨범");
  assert.equal(f.notes.forCuration((source) => source === first.source).length, 1);
});

test("two names of one project end up in one progress record, and the older file stays", () => {
  using dir = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-notes-"));
  const write = (projectRef, goalId, summary) => updateProjectProgress(dir.path, "o", "p", { goalId, revision: 1, summary, next: "다음", evidence: "e", projectRef });
  write("app", "g1", "영문 이름의 일"); write("app", "g2", "옛 내용"); write("앱", "g2", "새 내용");
  const before = readProjectBrief(dir.path, "o", "p", "app");
  mergeProjectBrief(dir.path, "o", "p", "app", "앱");
  mergeProjectBrief(dir.path, "o", "p", "app", "앱");
  const merged = readProjectBrief(dir.path, "o", "p", "앱");
  assert.equal(merged.match(/영문 이름의 일/gu).length, 1);
  assert.match(merged, /새 내용/u);
  assert.doesNotMatch(merged, /옛 내용/u);
  assert.equal(readProjectBrief(dir.path, "o", "p", "app"), before);
});

test("an alias cannot belong to two projects", () => {
  assert.throws(() => setup().notes.manage({ project: { name: "둘째", aliases: ["app"] } }), /already belongs/u);
});

test("the secretary's switch reaches a real assignment, and the reply comes back with its check", async () => {
  using directory = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-notes-"));
  const fixture = createFormalWorkflowFixture(directory.path, "synthetic notes"), runtime = fixture.open(fixture.origin);
  const execute = (name, input) => runtime.execute("producer", name, input);
  const goal = (goalId) => ({ goalId, revision: 1, objective: "Check a synthetic marker", requiredTestIds: ["marker"] });
  const register = (goalId, projectRef) => execute("register_chat_goal", { ...goal(goalId), chatId: fixture.origin, projectRef });
  try {
    await execute("work_notes", { project: { name: "꺼 둔 일", enabled: false } });
    await register("n0", "꺼 둔 일");
    await execute("assign_role", fixture.job(goal("n0"), "software_pm", "off"));
    assert.equal(fixture.handoff("off").spec.teamNote, undefined);
    assert.match(fixture.handoff("off").spec.teamRule, /review your change before you reply/u);
    await register("n1", "app");
    await execute("record_project_progress", { goalId: "n1", revision: 1, summary: "영문 이름의 일", next: "다음", evidence: "e" });

    assert.equal((await execute("work_notes", { project: { name: "앱", aliases: ["app"] } })).projects.find(({ name }) => name === "앱").enabled, true);
    assert.equal((await register("n2", "app")).projectRef, "앱");
    const second = fixture.job(goal("n2"), "software_pm", "on");
    await execute("assign_role", second);
    const { spec } = fixture.handoff("on");
    assert.equal(spec.teamNote, spec.handoffFile);
    assert.match(spec.teamRule, /dev-runner merge the finished fixes/u);
    assert.match(spec.cardRule, /Rewrite the body/u);
    assert.match(spec.projectBrief, /영문 이름의 일/u);
    fixture.reply("on", { release: { commit: "a".repeat(40), testsPassed: true } }, undefined, "ready", now, { cards: [{ name: "표시", version: 0, words: ["marker"], files: [], body: "표시는 한 곳에 있다" }] });
    assert.equal((await execute("collect_role", second)).resultCheck.state, "incomplete");
    await register("n3", "앱");
    await execute("assign_role", fixture.job(goal("n3"), "software_pm", "third"));
    assert.equal(fixture.handoff("third").spec.featureCards[0].body, "표시는 한 곳에 있다");
    await register("n4", "앱");
    await execute("assign_role", fixture.job(goal("n4"), "audit_pm", "audit"));
    assert.equal(fixture.handoff("audit").spec.featureCards, undefined);
  } finally { runtime.close(); }
});
