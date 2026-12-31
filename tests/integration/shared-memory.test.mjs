// 소유자의 작업 방식, 교훈, 도서관 노트가 관련 있는 배정에만 실리고 자료실이 꺼져도 배정이 나가는지 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { closest, foreign, openSharedMemory } from "../../packages/runtime/shared-memory.mjs";
import { createFormalWorkflowFixture } from "./formal-workflow-fixture.mjs";

const now = Date.now();
function setup(files = {}) {
  const db = new DatabaseSync(":memory:"), library = { on: true, reads: 0 };
  db.exec("CREATE TABLE runtime_assignment(scope TEXT,goal TEXT,assignment TEXT,role TEXT,reply TEXT,replied_at INTEGER,body TEXT) STRICT");
  const reply = (assignment, lessons, { role = "software_pm", goal = "g1", at = now } = {}) =>
    db.prepare("INSERT INTO runtime_assignment VALUES('s',?,?,?,?,?,?)").run(goal, assignment, role, JSON.stringify({ disposition: "ready", lessons }), at, JSON.stringify({ projectRef: "Travel App", instructions: "일을 한다" }));
  const memory = openSharedMemory({ db, scope: "s", wiki: () => library.on ? { list: async () => Object.keys(files), read: async (path) => { library.reads++; return { text: files[path] }; } } : undefined,
    projectNames: (name) => name === "travel" ? ["Travel App", "travel"] : [name] });
  const assign = (text, extra = {}) => memory.forAssignment({ role: "software_pm", goalId: "g2", projectRef: "Travel App", text, ...extra });
  return { db, library, reply, memory, assign };
}
const upload = { what: "사진 올리기 시험은 임시 폴더를 먼저 비워야 통과한다", evidence: "tests/upload.test.mjs" };

test("a lesson reaches only a related assignment of the same role", () => {
  const f = setup();
  f.reply("a1", [upload, { what: "근거 없는 말" }]);
  f.reply("a2", [{ ...upload, what: upload.what + "." }]);
  f.reply("a3", [{ what: "달력 화면 색은 밤 화면에서도 확인한다", evidence: "기록 3" }]);
  assert.deepEqual(f.assign("앨범에 사진 올리기 시험을 고친다. 임시 폴더 정리도 본다").lessons, [{ ...upload, from: "a1" }]);
  assert.equal(f.assign("로그인 문구를 바꾼다").lessons, undefined);
  assert.equal(f.assign("사진 올리기 시험과 임시 폴더를 확인한다", { role: "ui_ux_pm" }).lessons, undefined);
  const [{ id }] = f.memory.profile().lessons;
  f.memory.profile({ withdrawLesson: { id, reason: "틀림" } });
  assert.equal(f.assign("사진 올리기 시험과 임시 폴더를 확인한다").lessons, undefined);
  assert.equal(f.memory.profile().lessons.length, 1);
});

test("a lesson of the same project is found by a file or tool name it shares", () => {
  const f = setup(), what = "design-tokens 원본을 바꾸면 PC에서 만들어 바로 올리는 길이 막히므로 따로 나누어 먼저 올린다";
  f.reply("a1", [{ what, evidence: "기록 1" }]);
  for (let index = 0; index < 20; index++) f.reply("b" + index, []);
  assert.deepEqual(f.assign("앨범 단추 색을 design-tokens에서 고친다").lessons?.map(({ from }) => from), ["a1"]);
  assert.equal(f.assign("앨범 단추 색을 design-tokens에서 고친다", { projectRef: "travel" }).lessons.length, 1);
  assert.equal(f.assign("앨범 단추 색을 고친다").lessons, undefined);
  assert.equal(f.assign("앨범 단추 색을 design-tokens에서 고친다", { projectRef: "V3" }).lessons, undefined);
});

test("among equally related records the newest comes first", () => {
  const rows = [{ id: "old", at: 1, text: "배포 순서 확인" }, { id: "new", at: 2, text: "배포 순서 확인" }];
  assert.deepEqual(closest(rows, (row) => row.text, "배포 순서 확인", { limit: 1 }).map(({ id }) => id), ["new"]);
});

// 도서관에 여러 프로젝트의 노트가 섞여 V3 배정에 여행 노트가 붙었다(2026-12-31 측정).
test("a note that names only another project is left out", () => {
  const projects = ["여행", "V3", "Leverage_v3_Claude"];
  assert.equal(foreign("여행 배포 묶음 시험", "V3", projects), true);
  assert.equal(foreign("V3 배포와 여행 배포", "V3", projects), false);
  assert.equal(foreign("앱 배포 순서", "V3", projects), false);
  assert.equal(foreign("Claude 한도 뒤 다시 시작", "여행", projects), false);
  assert.equal(foreign("여행 배포", undefined, projects), false);
  // 같은 프로젝트를 다른 말로 적거나 비워 둔 배정은 글에 나온 이름으로 가린다.
  assert.equal(foreign("여행 배포", "travel", [...projects, "travel"], "여행 첫 화면을 고친다"), false);
  assert.equal(foreign("여행 PC 서버", undefined, projects, "V3 실현손익을 고친다"), true);
  assert.equal(foreign("여행 PC 서버", undefined, projects, "V3 실현손익을 고친다. V3 화면은 여행과 같은 방식으로 확인한다"), true);
  // 배정 번호와 폴더에 travel이 더 많아도 여행 노트는 남는다.
  const namesOf = (name) => ["여행", "travel"].includes(name) ? ["여행", "travel"] : [name], text = "AO-TRAVEL-319 C:/travel/web 여행 첫 화면을 고친다";
  for (const ref of ["travel", "여행", undefined]) assert.equal(foreign("여행 배포", ref, [...projects, "travel"], text, namesOf), false);
  assert.equal(foreign("V3 배포", undefined, projects, text, namesOf), true);
});

test("library notes are copied ahead, so a paused library never holds an assignment", async () => {
  const f = setup({
    "projects/a/index.md": "# 지도",
    "projects/a/errors/upload.md": "---\ntype: error\nstatus: active\n---\n\n# 사진 올리기 실패 원인\n\n임시 폴더가 가득 찼다.\n\n## Links\n- x\n",
    "projects/a/errors/old.md": "---\nstatus: superseded\n---\n# 사진 올리기 실패 옛 원인\n",
  });
  await f.memory.refresh(now);
  f.library.on = false;
  assert.deepEqual(f.assign("사진 올리기 실패를 고친다").libraryNotes, [{ path: "projects/a/errors/upload.md", title: "사진 올리기 실패 원인", excerpt: "임시 폴더가 가득 찼다." }]);
  assert.equal(f.assign("로그인 문구").libraryNotes, undefined);
  const { reads } = f.library;
  await f.memory.refresh(now + 1000);
  assert.equal(f.library.reads, reads);
  await f.memory.refresh(now + 7 * 3600_000);
  assert.equal(f.assign("사진 올리기 실패를 고친다").libraryNotes.length, 1);
});

test("an independent review gets no library notes and no lesson of its own goal", async () => {
  const f = setup({ "projects/a/errors/upload.md": "# 사진 올리기 시험" });
  await f.memory.refresh(now);
  f.reply("review", [upload], { role: "ot", goal: "g2" });
  const given = f.assign("사진 올리기 시험은 임시 폴더를 먼저 비워야 통과한다", { role: "ot" });
  assert.equal(given.libraryNotes, undefined);
  assert.equal(given.lessons, undefined);
  assert.equal(f.assign("사진 올리기 시험은 임시 폴더를 먼저 비워야 통과한다", { role: "ot", goalId: "g3" }).lessons.length, 1);
});

test("only what the owner said or agreed to goes into assignments", () => {
  const f = setup();
  f.memory.profile({ add: { rule: "결론부터 쓴다", ownerWords: "결론부터 말해" } });
  f.memory.profile({ add: { rule: "표를 쓴다", ownerWords: "표로 줘", project: "Travel App" } });
  const { candidates: [{ id }] } = f.memory.profile({ add: { rule: "승인 질문에 달라지는 점을 적는다" } });
  assert.deepEqual(f.assign("아무 일").ownerProfile.sort(), ["결론부터 쓴다", "표를 쓴다"]);
  assert.deepEqual(f.assign("아무 일", { projectRef: "V3" }).ownerProfile, ["결론부터 쓴다"]);
  assert.match(f.memory.report(0).at(-1), /^확인 필요/u);
  assert.equal(f.memory.profile({ confirm: { id, ownerWords: "그래" } }).candidates.length, 0);
  assert.equal(f.assign("아무 일").ownerProfile.length, 3);
  f.memory.profile({ withdraw: { id, reason: "소유자가 바꿈" } });
  assert.equal(f.assign("아무 일").ownerProfile.length, 2);
  assert.equal(f.memory.profile({ withdraw: { id, reason: "다시" } }).state, "not_found");
});

test("lessons go to the library once", () => {
  const f = setup();
  f.reply("a1", [upload]);
  const [lesson] = f.memory.forCuration(() => false);
  assert.match(lesson.text, /사진 올리기.*근거: tests\/upload/u);
  assert.deepEqual(f.memory.forCuration((source) => source === lesson.source), []);
});

test("a real assignment carries the memory, and the secretary sees the owner's way", async () => {
  using directory = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-memory-"));
  const fixture = createFormalWorkflowFixture(directory.path, "synthetic memory");
  const runtime = fixture.open(fixture.origin);
  const execute = (name, input) => runtime.execute("producer", name, input);
  const goal = (goalId) => ({ goalId, revision: 1, objective: "Check a synthetic marker", requiredTestIds: ["marker"] });
  try {
    await execute("owner_profile", { add: { rule: "결론부터 쓴다", ownerWords: "결론부터 말해" } });
    assert.deepEqual((await execute("register_chat_goal", { ...goal("m1"), chatId: fixture.origin })).ownerProfile, ["결론부터 쓴다"]);
    const first = fixture.job(goal("m1"), "software_pm", "first");
    await execute("assign_role", first);
    assert.match(fixture.handoff("first").spec.memoryRule, /lessons:\[\{what,evidence\}\]/);
    assert.equal(fixture.handoff("first").spec.libraryChat, undefined);
    fixture.reply("first", {}, undefined, "ready", now - 60_000, { lessons: [{ what: "Check the synthetic marker", evidence: "marker" }] });
    await execute("collect_role", first);
    await execute("register_chat_goal", { ...goal("m2"), chatId: fixture.origin });
    await execute("assign_role", fixture.job(goal("m2"), "software_pm", "second"));
    const { spec } = fixture.handoff("second");
    assert.deepEqual(spec.ownerProfile, ["결론부터 쓴다"]);
    assert.equal(spec.lessons[0].from, "first");
    // 매주 개선은 같은 원장의 실제 표에서 센다.
    assert.equal((await execute("improvement_cycle", {})).replies, 1);
  } finally {
    runtime.close();
  }
});
