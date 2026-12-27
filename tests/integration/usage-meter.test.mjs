// 배정 대화의 토큰·시간을 Claude·Codex 기록 파일에서 읽어 배정별로 재고 목표별로 합치는지 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openUsageMeter, transcriptFiles } from "../../packages/runtime/usage-meter.mjs";

const chat = (n) => `0000000${n}-0000-4000-8000-000000000000`;
const line = (value) => JSON.stringify(value) + "\n";
const command = (id) => `orca orchestration reply --id msg_1 --from orca_session_id:${id} --body '...'`;
// 봇이 자기 대화 주소로 직접 실행한 회신 명령.
const reply = (id, at = "2026-12-12T10:00:00.000Z") => line({ type: "assistant", timestamp: at,
  message: { id: "reply-" + at, content: [{ type: "tool_use", name: "Bash", input: { command: command(id) } }] } });
// 다른 대화의 주소가 배정문이나 읽은 결과로 들어온 줄.
const mention = (id, at = "2026-12-12T10:00:00.000Z") => line({ type: "user", timestamp: at, message: { content: `[Reply: ${command(id)}]` } });
const codexReply = (id) => line({ timestamp: "2026-12-12T11:00:00.000Z", type: "response_item",
  payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: command(id) }) } });
const time = (value) => Date.parse(`2026-12-12T${value}:00.000Z`);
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
  db.exec(`CREATE TABLE runtime_assignment(scope TEXT, goal TEXT, revision INTEGER, assignment TEXT, role TEXT, chat TEXT, reply TEXT, sending_at INTEGER, replied_at INTEGER)`);
  const assign = (assignment, role, id, from = "10:00", to = "11:30") => db.prepare("INSERT INTO runtime_assignment VALUES(?,?,?,?,?,?,?,?,?)")
    .run("s", "g1", 1, assignment, role, id, to ? "done" : null, from && time(from), to && time(to));
  return { home, claudeDir, codexDir, db, assign };
}

test("Claude and Codex assignments are measured between send and reply, Gemini stays unmeasured, and goal totals add up", async () => {
  const { home, claudeDir, codexDir, db, assign } = fixture();
  const now = Date.parse("2026-12-12T12:00:00Z");
  const claudeFile = join(claudeDir, "a.jsonl");
  // 스트리밍으로 같은 메시지가 두 줄 나와도 한 번만 센다.
  writeFileSync(claudeFile, reply(chat(1))
    + claudeTurn("m1", "2026-12-12T10:00:00.000Z", { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 })
    + claudeTurn("m1", "2026-12-12T10:00:01.000Z", { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 })
    + claudeTurn("m2", "2026-12-12T10:08:00.000Z", { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 }));
  writeFileSync(join(codexDir, "rollout-x.jsonl"), codexReply(chat(2))
    + codexCount("2026-12-12T11:00:00.000Z", 500, 400, 30) + codexCount("2026-12-12T11:09:00.000Z", 900, 700, 60));
  for (const file of transcriptFiles(home, now)) utimesSync(file.path, now / 1000, now / 1000);
  assign("pm", "software_pm", chat(1));
  assign("ot", "ot", chat(2));
  assign("research", "technical_research", chat(3));
  assign("running", "ot", chat(4), "10:00", null);
  const meter = openUsageMeter({ db, scope: "s", files: () => transcriptFiles(home, now) });
  assert.deepEqual(await meter.measure(now), { state: "measured", measured: 2, unmeasured: 1 });
  const summary = meter.summary("g1", 1);
  assert.equal(summary.unit, "assignment");
  assert.equal(summary.measured, 2);
  assert.equal(summary.unmeasured, 2);
  assert.deepEqual(summary.byRole.software_pm, { measured: 1, unmeasured: 0, input: 15, output: 120, cacheRead: 3000, cacheWrite: 50, minutes: 8 });
  assert.deepEqual(summary.byRole.ot, { measured: 1, unmeasured: 1, input: 200, output: 60, cacheRead: 700, cacheWrite: 0, minutes: 9 });
  assert.equal(summary.input, 215);
  // 한 시간 안에는 다시 읽지 않는다. 늦게 적힌 기록은 다음 측정에 반영한다.
  appendFileSync(claudeFile, claudeTurn("m3", "2026-12-12T10:09:00.000Z", { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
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

test("assignments that reuse one chat each get only their own part of it", async () => {
  const { home, claudeDir, codexDir, db, assign } = fixture();
  const now = Date.parse("2026-12-12T12:00:00Z");
  const usage = (output) => ({ input_tokens: 1, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  writeFileSync(join(claudeDir, "a.jsonl"), reply(chat(1))
    + claudeTurn("m1", "2026-12-12T10:05:00.000Z", usage(100))
    + claudeTurn("between", "2026-12-12T10:40:00.000Z", usage(5000))
    + claudeTurn("m2", "2026-12-12T11:00:00.000Z", usage(7)) + claudeTurn("m3", "2026-12-12T11:04:00.000Z", usage(3))
    // 10분 넘게 빈 구간은 일한 시간이 아니다.
    + claudeTurn("m4", "2026-12-12T11:20:00.000Z", usage(1)) + claudeTurn("m5", "2026-12-12T11:22:00.000Z", usage(1)));
  writeFileSync(join(codexDir, "rollout-x.jsonl"), codexReply(chat(2)) + codexCount("2026-12-12T10:10:00.000Z", 500, 400, 30)
    + codexCount("2026-12-12T11:12:00.000Z", 900, 700, 60));
  for (const file of transcriptFiles(home, now)) utimesSync(file.path, now / 1000, now / 1000);
  assign("original", "software_pm", chat(1), "10:00", "10:30");
  assign("rework", "software_pm", chat(1), "11:00", "11:30");
  assign("check", "ot", chat(2), "11:00", "11:30");
  // 회신 전인 배정과, 회신 시각을 적기 전의 배정은 0이 아니라 재지 못한 것이다.
  assign("running", "software_pm", chat(1), "11:40", null);
  assign("old", "software_pm", chat(1), null, "09:00");
  const meter = openUsageMeter({ db, scope: "s", files: () => transcriptFiles(home, now) });
  await meter.measure(now);
  const rows = Object.fromEntries(db.prepare("SELECT assignment,output,worked_ms FROM runtime_assignment_usage JOIN runtime_assignment_worked USING(scope,goal,revision,assignment)").all()
    .map((row) => [row.assignment, [row.output, row.worked_ms / 60_000]]));
  assert.deepEqual(rows, { original: [100, 5], rework: [12, 6], check: [30, 0] });
  const summary = meter.summary("g1", 1);
  assert.equal(summary.assignments, 5);
  assert.deepEqual([summary.measured, summary.unmeasured, summary.output], [3, 2, 142]);
  assert.equal(summary.byRole.software_pm.minutes, 11);
});

test("a transcript that only shows another chat's address is not counted for that chat", async () => {
  const { home, claudeDir, db, assign } = fixture();
  const now = Date.parse("2026-12-12T12:00:00Z");
  const usage = (output) => ({ input_tokens: 1, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  writeFileSync(join(claudeDir, "pm.jsonl"), mention(chat(1)) + reply(chat(1)) + claudeTurn("m1", "2026-12-12T10:05:00.000Z", usage(10)));
  // 비서는 PM 대화의 주소가 적힌 기록을 읽는다.
  writeFileSync(join(claudeDir, "secretary.jsonl"), mention(chat(9)) + mention(chat(1)) + claudeTurn("s1", "2026-12-12T10:05:00.000Z", usage(9000)));
  for (const file of transcriptFiles(home, now)) utimesSync(file.path, now / 1000, now / 1000);
  // 회신 명령을 실행하지 않은 대화는 대화를 연 첫 줄의 주소로 안다.
  writeFileSync(join(claudeDir, "silent.jsonl"), mention(chat(2)) + mention(chat(1)) + claudeTurn("q1", "2026-12-12T10:05:00.000Z", usage(300)));
  utimesSync(join(claudeDir, "silent.jsonl"), now / 1000, now / 1000);
  assign("pm", "software_pm", chat(1));
  assign("silent", "ot", chat(2));
  const meter = openUsageMeter({ db, scope: "s", files: () => transcriptFiles(home, now) });
  await meter.measure(now);
  assert.equal(meter.summary("g1", 1).byRole.software_pm.output, 10);
  assert.equal(meter.summary("g1", 1).byRole.ot.output, 300);
});

test("conversation totals stored by the earlier meter are left out until they are measured again", async () => {
  const { db, assign } = fixture();
  db.exec(`CREATE TABLE runtime_assignment_usage(scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, assignment TEXT NOT NULL, role TEXT NOT NULL,
    provider TEXT, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, started_at INTEGER, ended_at INTEGER,
    first_measured_at INTEGER NOT NULL, measured_at INTEGER NOT NULL, PRIMARY KEY(scope,goal,revision,assignment)) STRICT;
    INSERT INTO runtime_assignment_usage VALUES('s','g1',1,'old','software_pm','claude',1,2,3,4,0,9000000,1,1)`);
  assign("old", "software_pm", chat(1), null, null);
  const meter = openUsageMeter({ db, scope: "s", files: () => [] });
  openUsageMeter({ db, scope: "s", files: () => [] });
  const summary = meter.summary("g1", 1);
  assert.deepEqual([summary.measured, summary.unmeasured, summary.output, summary.minutes], [0, 1, 0, 0]);
});

test("subagent transcripts of an Orca bot session are added to that session's usage", async () => {
  const { home, claudeDir, db, assign } = fixture();
  const now = Date.parse("2026-12-12T12:00:00Z");
  const session = "920a1674-0384-48eb-a4e8-7793458eea6b";
  writeFileSync(join(claudeDir, `${session}.jsonl`), reply(chat(1))
    + claudeTurn("m1", "2026-12-12T10:00:00.000Z", { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
  const subagents = join(claudeDir, session, "subagents");
  mkdirSync(subagents, { recursive: true });
  // 하위 에이전트 기록에는 회신 주소가 없다. 부모 세션 기록으로 대화를 알아낸다.
  writeFileSync(join(subagents, "agent-a1.jsonl"),
    claudeTurn("s1", "2026-12-12T10:10:00.000Z", { input_tokens: 20, output_tokens: 5000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
  writeFileSync(join(subagents, "agent-a1.meta.json"), JSON.stringify({ agentType: "dev-builder" }));
  // 같은 메시지가 부모 기록에도 나오면 한 번만 센다.
  appendFileSync(join(claudeDir, `${session}.jsonl`),
    claudeTurn("s1", "2026-12-12T10:10:00.000Z", { input_tokens: 20, output_tokens: 5000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
  writeFileSync(join(subagents, "journal.jsonl"), "");
  // 다른 프로젝트 폴더의 하위 에이전트와 부모 없는 기록은 읽지 않는다.
  const other = join(home, ".claude", "projects", "C--Users-x-Desktop-project", session, "subagents");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "agent-b.jsonl"), "");
  for (const file of transcriptFiles(home, now)) utimesSync(file.path, now / 1000, now / 1000);
  assert.deepEqual(transcriptFiles(home, now).map((file) => file.path).sort(),
    [join(claudeDir, `${session}.jsonl`), join(subagents, "agent-a1.jsonl")].sort());
  assign("pm", "software_pm", chat(1));
  const meter = openUsageMeter({ db, scope: "s", files: () => transcriptFiles(home, now) });
  await meter.measure(now);
  assert.equal(meter.summary("g1", 1).output, 5100);
  assert.equal(meter.summary("g1", 1).input, 30);
  assert.deepEqual(meter.summary("g1", 1).byMember, { "dev-builder": { runs: 1, input: 20, output: 5000, cacheRead: 0, cacheWrite: 0, minutes: 0 } });
});

test("a stale parent session is still read for a fresh subagent, and partly overlapping messages count once", async () => {
  const { home, claudeDir, db, assign } = fixture();
  const now = Date.parse("2026-12-12T12:00:00Z");
  const session = "920a1674-0384-48eb-a4e8-7793458eea6b";
  const usage = (output) => ({ input_tokens: 1, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  const parent = join(claudeDir, `${session}.jsonl`);
  writeFileSync(parent, reply(chat(1)) + claudeTurn("m1", "2026-12-12T10:00:00.000Z", usage(100)) + claudeTurn("s1", "2026-12-12T10:05:00.000Z", usage(10)));
  const old = (now - 30 * 86400_000) / 1000;
  utimesSync(parent, old, old);
  const subagents = join(claudeDir, session, "subagents");
  mkdirSync(subagents, { recursive: true });
  writeFileSync(join(subagents, "agent-a1.jsonl"), claudeTurn("s1", "2026-12-12T10:05:00.000Z", usage(10)) + claudeTurn("s2", "2026-12-12T10:06:00.000Z", usage(1000)));
  utimesSync(join(subagents, "agent-a1.jsonl"), now / 1000, now / 1000);
  assign("pm", "software_pm", chat(1));
  const meter = openUsageMeter({ db, scope: "s", files: () => transcriptFiles(home, now) });
  await meter.measure(now);
  assert.equal(meter.summary("g1", 1).output, 1110);
});

test("only the project folder name decides whether a Claude folder belongs to an Orca bot", () => {
  const home = mkdtempSync(join(tmpdir(), "agent-one-orca-bots-home-"));
  const now = Date.now();
  const other = join(home, ".claude", "projects", "C--Users-x-Desktop-project");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "b.jsonl"), "");
  assert.deepEqual(transcriptFiles(home, now), []);
});

const usageColumns = (db) => db.prepare("SELECT name FROM pragma_table_info('runtime_assignment_usage')").all().map((column) => column.name);

test("after this version opens the database, the previous release can still open and write it", async () => {
  const { home, claudeDir, db, assign } = fixture();
  const now = Date.parse("2026-12-12T12:00:00Z");
  writeFileSync(join(claudeDir, "a.jsonl"), reply(chat(1)) + claudeTurn("m1", "2026-12-12T10:05:00.000Z", { input_tokens: 1, output_tokens: 7 }));
  for (const file of transcriptFiles(home, now)) utimesSync(file.path, now / 1000, now / 1000);
  assign("pm", "software_pm", chat(1));
  const meter = openUsageMeter({ db, scope: "s", files: () => transcriptFiles(home, now) });
  await meter.measure(now);
  assert.equal(usageColumns(db).length, 14);
  // 이전 출시(v1.1.46)의 openUsageMeter가 쓰는 저장문. 열 이름 없이 14개를 넣는다.
  const save = db.prepare(`INSERT INTO runtime_assignment_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(scope,goal,revision,assignment) DO UPDATE SET provider=excluded.provider,input=excluded.input,output=excluded.output,
      cache_read=excluded.cache_read,cache_write=excluded.cache_write,started_at=excluded.started_at,ended_at=excluded.ended_at,
      measured_at=excluded.measured_at`);
  save.run("s", "g1", 1, "pm", "software_pm", "claude", 100, 200, 0, 0, time("10:00"), time("11:30"), now, now + 1);
  // 이전 판이 대화 전체로 다시 적은 행은 일한 시간을 잰 값으로 치지 않는다.
  const again = openUsageMeter({ db, scope: "s", files: () => [] }).summary("g1", 1);
  assert.deepEqual([again.measured, again.unmeasured, again.output], [0, 1, 0]);
});

test("a database that already has 16 columns returns to 14 and keeps the measured time and members", () => {
  const { db, assign } = fixture();
  assign("pm", "software_pm", chat(1));
  openUsageMeter({ db, scope: "s", files: () => [] });
  if (!usageColumns(db).includes("worked_ms")) db.exec("ALTER TABLE runtime_assignment_usage ADD COLUMN worked_ms INTEGER; ALTER TABLE runtime_assignment_usage ADD COLUMN members TEXT");
  const members = JSON.stringify({ "dev-builder": { runs: 1, workedMs: 60_000, input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } });
  db.prepare("INSERT INTO runtime_assignment_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("s", "g1", 1, "pm", "software_pm", "claude", 10, 20, 30, 40, time("10:00"), time("11:30"), 1, 2, 120_000, members);
  for (let opened = 0; opened < 2; opened++) {
    const summary = openUsageMeter({ db, scope: "s", files: () => [] }).summary("g1", 1);
    assert.equal(usageColumns(db).length, 14);
    assert.deepEqual([summary.measured, summary.output, summary.minutes], [1, 20, 2]);
    assert.deepEqual(summary.byMember, { "dev-builder": { runs: 1, input: 1, output: 2, cacheRead: 3, cacheWrite: 4, minutes: 1 } });
  }
});
