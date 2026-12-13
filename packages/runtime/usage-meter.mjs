// 배정 대화의 실제 토큰 사용량과 걸린 시간을 Claude·Codex 대화 기록에서 모델 호출 없이 읽어 대화 단위로 남긴다.
import { createReadStream, readdirSync, statSync } from "node:fs";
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
      const children = walk(join(session, "subagents"), 0, (file, name) => name.endsWith(".jsonl") && fresh(file));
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

// 한 기록 파일을 한 번 읽어, 자기 회신 주소로 나오는 Orca 대화 ID와 사용량을 모은다. 필요한 줄만 JSON으로 푼다.
export async function readTranscript({ provider, path }) {
  const chats = new Set();
  const messages = new Map();
  let codexTotal, first, last;
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.includes("--from orca_session_id:")) {
      for (const match of line.matchAll(/--from orca_session_id:([a-f0-9-]{36})/g)) chats.add(match[1]);
    }
    const stamp = /"timestamp":"([^"]+)"/.exec(line);
    const at = stamp ? Date.parse(stamp[1]) : NaN;
    if (Number.isFinite(at)) { first ??= at; last = at; }
    const wanted = provider === "claude" ? line.includes("\"usage\"") && line.includes("\"assistant\"") : line.includes("\"token_count\"");
    if (!wanted) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (provider === "claude" && entry.type === "assistant" && entry.message?.id && entry.message.usage) {
      const value = entry.message.usage;
      messages.set(entry.message.id, { input: value.input_tokens ?? 0, output: value.output_tokens ?? 0,
        cacheRead: value.cache_read_input_tokens ?? 0, cacheWrite: value.cache_creation_input_tokens ?? 0 });
    } else if (provider === "codex" && entry.payload?.type === "token_count" && entry.payload.info?.total_token_usage) {
      codexTotal = entry.payload.info.total_token_usage;
    }
  }
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  if (provider === "claude") {
    for (const value of messages.values()) for (const key of Object.keys(usage)) usage[key] += value[key];
  } else if (codexTotal) {
    // Codex의 input_tokens는 캐시에서 읽은 양을 포함한다. 캐시 밖 입력만 input으로 둔다.
    usage.cacheRead = codexTotal.cached_input_tokens ?? 0;
    usage.input = Math.max(0, (codexTotal.input_tokens ?? 0) - usage.cacheRead);
    usage.cacheWrite = codexTotal.cache_write_input_tokens ?? 0;
    usage.output = codexTotal.output_tokens ?? 0;
  }
  return { chats, provider, usage, messages, first, last };
}

export function openUsageMeter({ db, scope, files = () => transcriptFiles(), interval = hour }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_assignment_usage(
    scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, assignment TEXT NOT NULL, role TEXT NOT NULL,
    provider TEXT, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, started_at INTEGER, ended_at INTEGER,
    first_measured_at INTEGER NOT NULL, measured_at INTEGER NOT NULL,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT;`);
  // 아직 한 번도 재지 않은 배정을 먼저 고른다. 최근 배정을 다시 재느라 오래된 배정이 48시간 밀리지 않게 한다.
  const due = db.prepare(`SELECT a.goal,a.revision,a.assignment,a.role,a.chat,u.first_measured_at
    FROM runtime_assignment a LEFT JOIN runtime_assignment_usage u USING(scope,goal,revision,assignment)
    WHERE a.scope=? AND a.chat IS NOT NULL AND a.reply IS NOT NULL AND (u.first_measured_at IS NULL OR ?-u.first_measured_at<?)
    ORDER BY u.first_measured_at IS NOT NULL, a.rowid DESC LIMIT ?`);
  const save = db.prepare(`INSERT INTO runtime_assignment_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(scope,goal,revision,assignment) DO UPDATE SET provider=excluded.provider,input=excluded.input,output=excluded.output,
      cache_read=excluded.cache_read,cache_write=excluded.cache_write,started_at=excluded.started_at,ended_at=excluded.ended_at,
      measured_at=excluded.measured_at`);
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
      const reads = byChat.get(row.chat) ?? [];
      // 한 대화가 여러 기록 파일에 나오면 같은 공급자일 때만 합친다. Claude는 메시지 ID로 중복을 없앤다.
      const providers = new Set(reads.map((read) => read.provider));
      const usage = { input: null, output: null, cacheRead: null, cacheWrite: null };
      let provider = null, started = null, ended = null;
      if (providers.size === 1) {
        provider = [...providers][0];
        started = Math.min(...reads.map((read) => read.first ?? Infinity));
        ended = Math.max(...reads.map((read) => read.last ?? -Infinity));
        if (provider === "codex") Object.assign(usage, reads.reduce((best, read) =>
          read.usage.input + read.usage.cacheRead >= best.input + best.cacheRead ? read.usage : best, reads[0].usage));
        else {
          // 세션 기록과 하위 에이전트 기록에 같은 메시지가 일부만 겹쳐도 메시지 ID마다 한 번만 센다.
          const merged = new Map();
          for (const read of reads) for (const [id, value] of read.messages) merged.set(id, value);
          Object.assign(usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
          for (const value of merged.values()) for (const key of Object.keys(usage)) usage[key] += value[key];
        }
        measured++;
      }
      save.run(scope, row.goal, row.revision, row.assignment, row.role, provider, usage.input, usage.output,
        usage.cacheRead, usage.cacheWrite, Number.isFinite(started) ? started : null, Number.isFinite(ended) ? ended : null,
        row.first_measured_at ?? now, now);
    }
    return { state: "measured", measured, unmeasured: rows.length - measured };
  }

  // 목표 판본별 합계. 측정은 대화 단위다. 한 대화를 여러 배정이 다시 쓰면 그 대화를 한 번만 센다.
  // 측정하지 못한 대화는 0이 아니라 따로 센다.
  function summary(goal, revision) {
    const rows = db.prepare(`SELECT a.role, a.chat, u.provider, u.input, u.output, u.cache_read, u.cache_write, u.started_at, u.ended_at
      FROM runtime_assignment a LEFT JOIN runtime_assignment_usage u USING(scope,goal,revision,assignment)
      WHERE a.scope=? AND a.goal=? AND a.revision=? AND a.chat IS NOT NULL`).all(scope, goal, revision);
    const size = (row) => (row.input ?? 0) + (row.output ?? 0) + (row.cache_read ?? 0) + (row.cache_write ?? 0);
    const measuredRow = (row) => row.input !== null && row.provider !== null;
    // 대화마다 측정된 행 중 가장 많이 읽은 행 하나만 쓴다. 측정된 행이 없으면 측정 못 함이다.
    const byChat = new Map();
    for (const row of rows) {
      const best = byChat.get(row.chat);
      if (!best || (measuredRow(row) && (!measuredRow(best) || size(row) > size(best)))) byChat.set(row.chat, row);
    }
    const blank = () => ({ measured: 0, unmeasured: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, minutes: 0 });
    const total = blank();
    const byRole = {};
    for (const row of byChat.values()) {
      const role = byRole[row.role] ??= blank();
      for (const bucket of [total, role]) {
        if (!measuredRow(row)) { bucket.unmeasured++; continue; }
        bucket.measured++;
        bucket.input += row.input; bucket.output += row.output;
        bucket.cacheRead += row.cache_read; bucket.cacheWrite += row.cache_write;
        if (row.started_at !== null && row.ended_at !== null) bucket.minutes += Math.round((row.ended_at - row.started_at) / 60_000);
      }
    }
    return { unit: "conversation", assignments: rows.length, ...total, byRole,
      note: "측정은 배정이 아니라 대화 단위다. 같은 대화를 쓴 배정은 한 번만 세고, 대화 안의 다른 일의 토큰도 포함한다. Claude 하위 에이전트(팀원) 기록은 같은 대화에 더한다. unmeasured는 Gemini·Antigravity 대화이거나 기록 파일을 찾지 못한 대화다." };
  }
  return { measure, summary };
}
