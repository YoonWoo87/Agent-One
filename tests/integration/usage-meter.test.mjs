// 배정 대화의 토큰·시간을 Claude·Codex 기록 파일에서 읽어 목표별로 합치는지 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openUsageMeter, transcriptFiles } from "../../packages/runtime/usage-meter.mjs";

const chat = (n) => `0000000${n}-0000-4000-8000-000000000000`;
const line = (value) => JSON.stringify(value) + "\n";
const reply = (id) => line({ type: "user", timestamp: "2026-12-12T10:00:00.000Z",
  message: { content: `[Reply: orca orchestration reply --id msg_1 --from orca_session_id:${id} --body '...']` } });
const claudeTurn = (id, at, usage) => line({ type: "assistant", timestamp: at, message: { id, usage } });
const codexCount = (at, input, cached, output) => line({ timestamp: at, type: "event_msg",
  payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "agent-one-usage-"));
  const claudeDir = join(home, ".claude", "projects", "C--Users-x--orca-bots-software-pm");
  const codexDir = join(home, ".codex", "sessions", "2026", "12", "12");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE runtime_assignment(scope TEXT, goal TEXT, revision INTEGER, assignment TEXT, role TEXT, chat TEXT, reply TEXT)`);
  const assign = (assignment, role, id, replied = true) => db.prepare("INSERT INTO runtime_assignment VALUES(?,?,?,?,?,?,?)")
    .run("s", "g1", 1, assignment, role, id, replied ? "done" : null);
  return { home, claudeDir, codexDir, db, assign };
}

test("Claude and Codex chats are measured per assignment, Gemini stays unmeasured, and goal totals add up", async () => {
  const { home, claudeDir, codexDir, db, assign } = fixture();
  const now = Date.parse("2026-12-12T12:00:00Z");
  const claudeFile = join(claudeDir, "a.jsonl");
  // 스트리밍으로 같은 메시지가 두 줄 나와도 한 번만 센다.
  writeFileSync(claudeFile, reply(chat(1))
    + claudeTurn("m1", "2026-12-12T10:00:00.000Z", { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 })
    + claudeTurn("m1", "2026-12-12T10:00:01.000Z", { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 })
    + claudeTurn("m2", "2026-12-12T10:30:00.000Z", { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 }));
  writeFileSync(join(codexDir, "rollout-x.jsonl"), reply(chat(2))
    + codexCount("2026-12-12T11:00:00.000Z", 500, 400, 30) + codexCount("2026-12-12T11:20:00.000Z", 900, 700, 60));
  for (const file of transcriptFiles(home, now)) utimesSync(file.path, now / 1000, now / 1000);
  assign("pm", "software_pm", chat(1));
  assign("ot", "ot", chat(2));
  assign("research", "technical_research", chat(3));
  assign("running", "ot", chat(4), false);
  const meter = openUsageMeter({ db, scope: "s", files: () => transcriptFiles(home, now) });
  assert.deepEqual(await meter.measure(now), { state: "measured", measured: 2, unmeasured: 1 });
  const summary = meter.summary("g1", 1);
  assert.equal(summary.measured, 2);
  assert.equal(summary.unmeasured, 2);
  assert.deepEqual({ ...summary.byRole.software_pm }, { measured: 1, unmeasured: 0, input: 15, output: 120, cacheRead: 3000, cacheWrite: 50, minutes: 30 });
  assert.deepEqual({ ...summary.byRole.ot }, { measured: 1, unmeasured: 1, input: 200, output: 60, cacheRead: 700, cacheWrite: 0, minutes: 80 });
  assert.equal(summary.input, 215);
  // 한 시간 안에는 다시 읽지 않는다. 이어진 대화는 다음 측정에 반영한다.
  appendFileSync(claudeFile, claudeTurn("m3", "2026-12-12T12:30:00.000Z", { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
  assert.deepEqual(await meter.measure(now + 60_000), { state: "idle" });
  await meter.measure(now + 3600_000);
  assert.equal(meter.summary("g1", 1).byRole.software_pm.output, 121);
});

test("old or unrelated transcript folders are not read", () => {
  const { home, claudeDir } = fixture();
  const now = Date.parse("2026-12-12T12:00:00Z");
  const other = join(home, ".claude", "projects", "C--Users-x-Desktop-project");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "b.jsonl"), "");
  writeFileSync(join(claudeDir, "old.jsonl"), "");
  utimesSync(join(claudeDir, "old.jsonl"), (now - 30 * 86400_000) / 1000, (now - 30 * 86400_000) / 1000);
  writeFileSync(join(claudeDir, "new.jsonl"), "");
  utimesSync(join(claudeDir, "new.jsonl"), now / 1000, now / 1000);
  assert.deepEqual(transcriptFiles(home, now).map((file) => file.path), [join(claudeDir, "new.jsonl")]);
});
