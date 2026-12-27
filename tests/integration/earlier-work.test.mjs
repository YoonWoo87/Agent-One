// 봇이 앞 단계 결과를 만든 봇에게 바로 물을 수 있게 배정에 앞선 일과 그 대화가 실리는지 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createFormalWorkflowFixture } from "./formal-workflow-fixture.mjs";
import { earlierWork } from "../../packages/core/assignment-continuity.mts";

test("earlier work lists one entry per chat, this goal first, without reviews or other projects", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE runtime_assignment(scope TEXT,goal TEXT,assignment TEXT,role TEXT,bot TEXT,chat TEXT,reply TEXT,body TEXT) STRICT");
  const add = (goal, assignment, role, chat, projectRef, reply = "{}") => db.prepare("INSERT INTO runtime_assignment VALUES('s',?,?,?,'bot',?,?,?)")
    .run(goal, assignment, role, chat, reply, JSON.stringify({ projectRef, instructions: `지시\n${assignment}` }));
  add("g1", "design", "ui_ux_pm", "chat-1", "app");
  add("g1", "review", "ot", "chat-2", "app");
  add("g2", "older", "software_pm", "chat-3", "app");
  add("g2", "newer", "software_pm", "chat-3", "app");
  add("g3", "elsewhere", "software_pm", "chat-4", "other");
  add("g1", "unanswered", "software_pm", "chat-5", "app", null);
  const found = earlierWork(db, "s", "g1", "app", "software_pm");
  assert.deepEqual(found.map(({ assignmentId, to }) => [assignmentId, to]), [["design", "orca_session_id:chat-1"], ["newer", "orca_session_id:chat-3"]]);
  assert.equal(found[1].about, "지시 newer");
  assert.deepEqual(earlierWork(db, "s", "g1", undefined, "software_pm").map(({ assignmentId }) => assignmentId), ["design"]);
  assert.deepEqual(earlierWork(db, "s", "g1", undefined, "ui_ux_pm"), []);
});

test("the next stage is told whom to ask, and the first stage is not", async () => {
  using directory = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-ask-"));
  const fixture = createFormalWorkflowFixture(directory.path, "synthetic question");
  const runtime = fixture.open(fixture.origin);
  const execute = (name, input) => runtime.execute("producer", name, input);
  const goal = { goalId: "fixture-ask", revision: 1, objective: "Check a synthetic marker", requiredTestIds: ["marker"] };
  try {
    await execute("bind_formal_item", { itemNumber: fixture.item.number, expectedVersion: fixture.item.version,
      goals: [{ goalId: goal.goalId, projectRef: "Synthetic QA", pmRole: "ui_ux_pm" }] });
    await execute("register_chat_goal", { ...goal, chatId: fixture.origin });
    const design = fixture.job(goal, "ui_ux_pm", "design");
    await execute("assign_role", design);
    assert.equal(fixture.handoff("design").spec.askRule, undefined);
    fixture.reply("design", {}, undefined, "ready", Date.now() - 60_000);
    await execute("collect_role", design);
    await execute("assign_role", fixture.job(goal, "software_pm", "build"));
    const { spec } = fixture.handoff("build");
    assert.deepEqual(spec.earlierWork.map(({ assignmentId, role }) => [assignmentId, role]), [["design", "ui_ux_pm"]]);
    assert.match(spec.askRule, /orca orchestration send --to <to> --type question/);
  } finally {
    runtime.close();
  }
});

test("a goal registered without a formal Item still gets its project, in the spelling used before", async () => {
  using directory = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-project-"));
  const fixture = createFormalWorkflowFixture(directory.path, "synthetic project");
  const runtime = fixture.open(fixture.origin);
  const execute = (name, input) => runtime.execute("producer", name, input);
  const goal = (goalId) => ({ goalId, revision: 1, objective: "Check a synthetic marker", requiredTestIds: ["marker"], chatId: fixture.origin });
  try {
    const first = await execute("register_chat_goal", goal("no-project"));
    assert.match(first.projectNext, /projectRef/);
    const early = fixture.job(goal("no-project"), "software_pm", "early");
    await execute("assign_role", early);
    assert.equal((await execute("register_chat_goal", { ...goal("no-project"), projectRef: "Travel App" })).projectRef, "Travel App");
    // 프로젝트를 나중에 적어도 먼저 보낸 배정은 그대로 이어진다.
    fixture.reply("early", {}, undefined, "ready", Date.now() - 60_000);
    assert.equal((await execute("collect_role", early)).outputReview.state, "present");
    assert.equal((await execute("register_chat_goal", { ...goal("second"), projectRef: "travelapp" })).projectRef, "Travel App");
    await execute("assign_role", fixture.job(goal("second"), "software_pm", "later"));
    assert.equal(fixture.handoff("later").spec.projectRef, "Travel App");
  } finally {
    runtime.close();
  }
});
