// 배정을 보낸 때부터 회신할 때까지 쓴 토큰과 일한 시간을 Claude·Codex 대화 기록에서 모델 호출 없이 읽어 배정 단위로 남긴다.
import { createReadStream, readFileSync, readdirSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const hour = 3600_000;
// 첫 측정 뒤 이 시간 동안은 이어진 대화를 반영해 다시 잰다. 그 뒤에는 고정한다.
const refreshFor = 48 * hour;
// 이보다 오래 바뀌지 않은 기록 파일과 이보다 큰 파일은 읽지 않는다.
const recentFiles = 14 * 24 * hour, maxFileBytes = 512 * 1024 * 1024;
// 한 번에 재는 배정 수.
const perPass = 40;
const chatId = /^[a-f0-9-]{36}$/;
// 기록이 이보다 오래 비면 일하지 않은 시간으로 본다.
const restAfter = 10 * 60_000;
const amounts = ["input", "output", "cacheRead", "cacheWrite"];
const none = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const add = (sum, value) => { for (const key of amounts) sum[key] += value[key]; return sum; };

function walk(directory, depth, keep, out = []) {
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && depth > 0) walk(path, depth - 1, keep, out);
    else if (entry.isFile() && keep(path, entry.name)) out.push(path);
  }
  return out;
}

function subdirectories(directory) {
  try { return readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(directory, entry.name)); } catch { return []; }
}

// Orca 봇 대화로 실행된 Claude Code와 Codex의 최근 기록 파일만 고른다.
export function transcriptFiles(home = homedir(), now = Date.now()) {
  const fresh = (path) => {
    try { const info = statSync(path); return now - info.mtimeMs <= recentFiles && info.size <= maxFileBytes; } catch { return false; }
  };
  // Claude는 orca-bots 프로젝트 폴더의 세션 기록과, 그 세션이 부른 하위 에이전트(<세션>/subagents) 기록을 읽는다.
  const claude = [];
  const root = join(home, ".claude", "projects");
  for (const project of subdirectories(root)) {
    if (!/orca-bots/i.test(basename(project))) continue;
    for (const path of walk(project, 0, (file, name) => name.endsWith(".jsonl") && fresh(file))) claude.push({ provider: "claude", path });
    for (const session of subdirectories(project)) {
      const parent = join(project, basename(session) + ".jsonl");
      const children = walk(join(session, "subagents"), 0, (file, name) => /^agent-.+\.jsonl$/u.test(name) && fresh(file));
      for (const path of children) claude.push({ provider: "claude", path, parent });
      // 오래된 부모 기록도 최근 하위 기록이 어느 대화 것인지 알려 주므로 크기만 보고 함께 읽는다.
      if (children.length && !claude.some((file) => file.path === parent)) {
        try { if (statSync(parent).size <= maxFileBytes) claude.push({ provider: "claude", path: parent }); } catch { /* 부모 기록 없음 */ }
      }
    }
  }
  const codex = walk(join(home, ".codex", "sessions"), 3, (path, name) =>
    name.startsWith("rollout-") && name.endsWith(".jsonl") && fresh(path)).map((path) => ({ provider: "codex", path }));
  return [...claude, ...codex];
}

// 봇이 직접 실행한 명령에 적힌 자기 주소다. 배정문이나 다른 대화의 기록을 읽은 결과에 나온 주소는 세지 않는다.
function ownChats(entry) {
  const calls = entry.type === "assistant" && Array.isArray(entry.message?.content) ? entry.message.content.filter((block) => block?.type === "tool_use").map((block) => block.input)
    : entry.type === "response_item" && /_call$/u.test(entry.payload?.type ?? "") ? [entry.payload] : [];
  return calls.flatMap((call) => [...JSON.stringify(call).matchAll(/--from orca_session_id:([a-f0-9-]{36})/g)].map((match) => match[1]));
}

// 하위 에이전트 기록 옆의 meta.json에 팀원 종류가 있다. 없으면 기록 줄에 적힌 값을 쓴다.
function memberOf(path, attributed) {
  try {
    const { agentType } = JSON.parse(readFileSync(path.replace(/\.jsonl$/u, ".meta.json"), "utf8"));
    if (typeof agentType === "string" && agentType) return agentType;
  } catch { /* 옛 기록에는 meta 파일이 없다. */ }
  return attributed ?? "unknown";
}

// 한 기록 파일을 한 번 읽어 자기 대화 ID, 시각이 붙은 사용량, 줄마다의 시각을 모은다. 필요한 줄만 JSON으로 푼다.
export async function readTranscript({ provider, path, parent }) {
  const chats = new Set(), messages = new Map(), totals = [], times = [];
  let opening, attributed;
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    const stamp = /"timestamp":"([^"]+)"/.exec(line);
    const at = stamp ? Date.parse(stamp[1]) : NaN;
    if (Number.isFinite(at)) times.push(at);
    // 대화를 여는 첫 user 줄의 회신 주소는 자기 대화다(2026-12-26 PC 기록 95개 모두). 아직 명령을 실행하지 않은 대화만 이것으로 정한다.
    if (opening === undefined && line.includes("\"type\":\"user\"")) opening = /--from orca_session_id:([a-f0-9-]{36})/.exec(line)?.[1] ?? "";
    if (parent) attributed ??= /"attributionAgent":"([^"]+)"/.exec(line)?.[1];
    const addressed = line.includes("--from orca_session_id:");
    const counted = provider === "claude" ? line.includes("\"usage\"") && line.includes("\"assistant\"") : line.includes("\"token_count\"");
    if (!addressed && !counted) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (addressed) for (const chat of ownChats(entry)) chats.add(chat);
    if (!Number.isFinite(at)) continue;
    if (provider === "claude" && entry.type === "assistant" && entry.message?.id && entry.message.usage) {
      const value = entry.message.usage;
      messages.set(entry.message.id, { at, input: value.input_tokens ?? 0, output: value.output_tokens ?? 0,
        cacheRead: value.cache_read_input_tokens ?? 0, cacheWrite: value.cache_creation_input_tokens ?? 0 });
    } else if (provider === "codex" && entry.payload?.type === "token_count" && entry.payload.info?.total_token_usage) {
      const value = entry.payload.info.total_token_usage, cacheRead = value.cached_input_tokens ?? 0;
      // Codex의 input_tokens는 캐시에서 읽은 양을 포함한다. 캐시 밖 입력만 input으로 둔다.
      totals.push({ at, input: Math.max(0, (value.input_tokens ?? 0) - cacheRead), output: value.output_tokens ?? 0,
        cacheRead, cacheWrite: value.cache_write_input_tokens ?? 0 });
    }
  }
  if (!chats.size && opening) chats.add(opening);
  return { provider, chats, messages, totals, times, ...(parent && { member: memberOf(path, attributed) }) };
}

// 보낸 때부터 회신한 때까지만 센다. 같은 메시지가 여러 기록에 겹쳐도 ID마다 한 번만 센다.
function usageBetween(reads, from, to) {
  const inside = (value) => value.at >= from && value.at <= to;
  const sum = none(), seen = new Set();
  for (const read of reads) {
    for (const [id, value] of read.messages) if (inside(value) && !seen.has(id)) { seen.add(id); add(sum, value); }
  }
  // Codex는 누적 합계를 적으므로 구간 앞의 마지막 값을 뺀다. 이어받은 기록은 앞 기록을 되풀이하므로 가장 많이 읽은 기록 하나만 쓴다.
  const codex = reads.map((read) => {
    const last = read.totals.findLast(inside), before = read.totals.findLast((value) => value.at < from) ?? none();
    return last ? Object.fromEntries(amounts.map((key) => [key, Math.max(0, last[key] - before[key])])) : none();
  }).reduce((best, value) => value.input + value.cacheRead > best.input + best.cacheRead ? value : best, none());
  return add(sum, codex);
}

function workedBetween(reads, from, to) {
  const times = reads.flatMap((read) => read.times.filter((at) => at >= from && at <= to)).sort((a, b) => a - b);
  let worked = 0;
  for (let index = 1; index < times.length; index++) {
    const gap = times[index] - times[index - 1];
    if (gap <= restAfter) worked += gap;
  }
  return { count: times.length, worked };
}

export function openUsageMeter({ db, scope, files = () => transcriptFiles(), interval = hour }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_assignment_usage(
    scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, assignment TEXT NOT NULL, role TEXT NOT NULL,
    provider TEXT, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, started_at INTEGER, ended_at INTEGER,
    first_measured_at INTEGER NOT NULL, measured_at INTEGER NOT NULL,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT;`);
  // 일한 시간과 팀원 몫은 별도 표에 둔다. 이전 판은 위 표에 열 이름 없이 14개를 넣으므로 열을 늘리면 복귀한 판이 시작하지 못한다.
  // worked_ms가 없는 행은 대화 전체를 배정마다 적던 예전 측정이거나 재지 못한 배정이다. 합계에 넣지 않는다.
  // measured_at이 다르면 복귀한 이전 판이 그 행을 다시 적은 것이므로 함께 쓰지 않는다.
  // 열을 늘렸던 dev 판의 DB는 값을 옮기고 14열로 되돌린다. 비서와 호스트가 동시에 열어도 한 번만 하도록 쓰기 잠금을 잡고 확인한다.
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS runtime_assignment_worked(
      scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, assignment TEXT NOT NULL,
      measured_at INTEGER NOT NULL, worked_ms INTEGER, members TEXT,
      PRIMARY KEY(scope,goal,revision,assignment)) STRICT;`);
    if (db.prepare("SELECT 1 FROM pragma_table_info('runtime_assignment_usage') WHERE name='worked_ms'").get())
      db.exec(`INSERT OR REPLACE INTO runtime_assignment_worked(scope,goal,revision,assignment,measured_at,worked_ms,members)
          SELECT scope,goal,revision,assignment,measured_at,worked_ms,members FROM runtime_assignment_usage WHERE worked_ms IS NOT NULL;
        ALTER TABLE runtime_assignment_usage DROP COLUMN worked_ms; ALTER TABLE runtime_assignment_usage DROP COLUMN members`);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  // 아직 한 번도 재지 않은 배정을 먼저 고른다. 최근 배정을 다시 재느라 오래된 배정이 48시간 밀리지 않게 한다.
  const due = db.prepare(`SELECT a.goal,a.revision,a.assignment,a.role,a.chat,a.sending_at,a.replied_at,u.first_measured_at
    FROM runtime_assignment a LEFT JOIN runtime_assignment_usage u USING(scope,goal,revision,assignment)
    WHERE a.scope=? AND a.chat IS NOT NULL AND a.sending_at IS NOT NULL AND a.replied_at IS NOT NULL AND (u.first_measured_at IS NULL OR ?-u.first_measured_at<?)
    ORDER BY u.first_measured_at IS NOT NULL, a.rowid DESC LIMIT ?`);
  const save = db.prepare(`INSERT INTO runtime_assignment_usage(scope,goal,revision,assignment,role,provider,input,output,cache_read,cache_write,
      started_at,ended_at,first_measured_at,measured_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(scope,goal,revision,assignment) DO UPDATE SET provider=excluded.provider,input=excluded.input,output=excluded.output,
      cache_read=excluded.cache_read,cache_write=excluded.cache_write,started_at=excluded.started_at,ended_at=excluded.ended_at,
      measured_at=excluded.measured_at`);
  const saveWorked = db.prepare(`INSERT OR REPLACE INTO runtime_assignment_worked(scope,goal,revision,assignment,measured_at,worked_ms,members)
    VALUES(?,?,?,?,?,?,?)`);
  let nextPass = 0;
  // 바뀌지 않은 파일은 다시 읽지 않는다.
  const cache = new Map();
  async function cached(file) {
    let info;
    try { info = statSync(file.path); } catch { return null; }
    const key = info.mtimeMs + ":" + info.size;
    const hit = cache.get(file.path);
    if (hit?.key === key) return hit.read;
    const read = await readTranscript(file).catch(() => null);
    cache.set(file.path, { key, read });
    return read;
  }

  // 한 배정의 토큰과 일한 시간. 기록이 없거나 공급자가 섞이면 재지 못한 것으로 둔다.
  function measureOne(reads, from, to) {
    if (new Set(reads.map((read) => read.provider)).size !== 1) return null;
    const { count, worked } = workedBetween(reads, from, to);
    if (!count) return null;
    const members = {};
    for (const read of reads) {
      if (!read.member) continue;
      const one = workedBetween([read], from, to);
      if (!one.count) continue;
      const member = members[read.member] ??= { runs: 0, workedMs: 0, ...none() };
      member.runs++; member.workedMs += one.worked;
      add(member, usageBetween([read], from, to));
    }
    return { provider: reads[0].provider, usage: usageBetween(reads, from, to), worked, members };
  }

  // 유휴 감시용 모델 호출은 없다. 한 시간에 한 번 파일만 읽는다.
  async function measure(now = Date.now()) {
    if (now < nextPass) return { state: "idle" };
    nextPass = now + interval;
    const rows = due.all(scope, now, refreshFor, perPass).filter((row) => chatId.test(row.chat));
    if (!rows.length) return { state: "idle" };
    const wanted = new Set(rows.map((row) => row.chat));
    const byChat = new Map();
    const listed = files();
    for (const path of cache.keys()) if (!listed.some((file) => file.path === path)) cache.delete(path);
    const reads = new Map();
    for (const file of listed) {
      const read = await cached(file);
      if (read) reads.set(file.path, { file, read });
    }
    for (const { file, read } of reads.values()) {
      // 하위 에이전트 기록에는 회신 주소가 없으므로 부모 세션 기록이 알려 주는 대화에 붙인다.
      const chats = file.parent ? reads.get(file.parent)?.read.chats ?? [] : read.chats;
      for (const chat of chats) if (wanted.has(chat)) (byChat.get(chat) ?? byChat.set(chat, []).get(chat)).push(read);
    }
    let measured = 0;
    for (const row of rows) {
      const found = measureOne(byChat.get(row.chat) ?? [], row.sending_at, row.replied_at);
      if (found) measured++;
      // 두 표는 함께 남거나 함께 버려진다.
      db.exec("SAVEPOINT usage_row");
      try {
        save.run(scope, row.goal, row.revision, row.assignment, row.role, found?.provider ?? null, found?.usage.input ?? null, found?.usage.output ?? null,
          found?.usage.cacheRead ?? null, found?.usage.cacheWrite ?? null, row.sending_at, row.replied_at,
          row.first_measured_at ?? now, now);
        saveWorked.run(scope, row.goal, row.revision, row.assignment, now, found?.worked ?? null, found ? JSON.stringify(found.members) : null);
        db.exec("RELEASE usage_row");
      } catch (error) { db.exec("ROLLBACK TO usage_row; RELEASE usage_row"); throw error; }
    }
    return { state: "measured", measured, unmeasured: rows.length - measured };
  }

  // 목표 판본별 합계. 측정하지 못한 배정은 0이 아니라 따로 센다.
  function summary(goal, revision) {
    const rows = db.prepare(`SELECT a.role, u.input, u.output, u.cache_read, u.cache_write, w.worked_ms, w.members
      FROM runtime_assignment a LEFT JOIN runtime_assignment_usage u USING(scope,goal,revision,assignment)
      LEFT JOIN runtime_assignment_worked w ON w.scope=u.scope AND w.goal=u.goal AND w.revision=u.revision AND w.assignment=u.assignment
        AND w.measured_at=u.measured_at
      WHERE a.scope=? AND a.goal=? AND a.revision=? AND a.chat IS NOT NULL`).all(scope, goal, revision);
    const minutes = (ms) => Math.round(ms / 60_000);
    const total = { measured: 0, unmeasured: 0, ...none(), workedMs: 0 }, byRole = {}, byMember = {};
    for (const row of rows) {
      const role = byRole[row.role] ??= { measured: 0, unmeasured: 0, ...none(), workedMs: 0 };
      for (const bucket of [total, role]) {
        if (row.worked_ms === null) { bucket.unmeasured++; continue; }
        bucket.measured++; bucket.workedMs += row.worked_ms;
        add(bucket, { input: row.input, output: row.output, cacheRead: row.cache_read, cacheWrite: row.cache_write });
      }
      if (row.worked_ms === null) continue;
      for (const [name, value] of Object.entries(JSON.parse(row.members))) {
        const member = byMember[name] ??= { runs: 0, ...none(), workedMs: 0 };
        member.runs += value.runs; member.workedMs += value.workedMs;
        add(member, value);
      }
    }
    const shown = ({ workedMs, ...rest }) => ({ ...rest, minutes: minutes(workedMs) });
    const shownAll = (buckets) => Object.fromEntries(Object.entries(buckets).map(([name, bucket]) => [name, shown(bucket)]));
    return { unit: "assignment", assignments: rows.length, ...shown(total), byRole: shownAll(byRole), byMember: shownAll(byMember),
      note: "배정을 보낸 때부터 회신할 때까지만 센다. minutes는 일한 시간이고 기록이 10분 넘게 빈 구간은 뺀다. byRole에는 팀원의 양이 들어 있고 byMember는 그중 팀원 종류별 몫이다. unmeasured는 회신 전이거나, 보낸 시각·회신 시각을 적기 전의 배정이거나, Gemini·Antigravity 대화이거나, 기록 파일을 찾지 못한 배정이다." };
  }
  return { measure, summary };
}
