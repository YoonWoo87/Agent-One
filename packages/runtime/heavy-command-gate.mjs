// 전체 시험·빌드·큰 계산을 PC 전체에서 차례로 시작하게 하고, 봇 대화가 띄우는 명령의 우선순위를 낮추는 도구 훅.
// 봇 폴더에 이 파일 하나만 복사해 실행하므로 Node 기본 모듈만 쓴다.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statfsSync } from "node:fs";
import os from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const windows = process.platform === "win32";
export const gateLimits = Object.freeze({
  // 하나는 언제나, 두 번째는 PC에 여유가 있을 때만 시작한다.
  roomyCpu:0.6, roomyMemory:4 * 1024 ** 3,
  // 컨테이너 이미지 빌드는 층과 저장 파일로 디스크를 많이 쓴다. 이만큼 비어 있을 때만 시작한다.
  imageDisk:15 * 1024 ** 3,
  // 팀원 대화의 저장된 문맥이 5분이면 사라진다. 차례가 온 명령이 이어서 3분까지 돌 수 있으므로 여기서는 2분 안쪽으로만 기다린다.
  waitMs:110_000, pollMs:10_000,
  // 허용한 명령이 프로세스 목록에 보이기까지 자리를 잡아 두는 시간이다.
  holdMs:45_000,
  togetherMs:5_000,
  // 다시 실행하지 않는 대기자는 이 시간이 지나면 줄에서 빠진 것으로 본다.
  seenMs:90_000,
  // 이만큼 기다린 명령은 앞의 일이 끝나지 않아도 두 번째 자리로 시작한다.
  // 바쁜 PC에서는 여행 전체 시험이 37분 걸린 적이 있어, 정상으로 도는 앞의 일과 겹치지 않게 그보다 길게 둔다.
  patienceMs:60 * 60_000,
});
const heavyMemory = 1024 ** 3;

// 시험 파일을 열 개까지 직접 지정한 시험은 차례를 기다리지 않는다(2027-01-01 실측 4~10개 파일 9~21초). 더 많이 적은 시험은 전체 시험처럼 줄을 선다.
const targeted = args => {
  const files = args.replace(/["']/gu, "").split(/\s+/u).filter(testFile).length;
  return files > 0 && files <= 10;
};
const testFile = word => !word.startsWith("-") && !word.includes("*") && /(?:[._-](?:test|spec)\.[cm]?[jt]sx?|(?:^|[\\/])test_[^\\/]*\.py)(?::\S*)?$/iu.test(word);

// 파일 경로를 변수에 넣기만 하는 줄(f=…/gradlew.bat)은 실행이 아니다.
const lead = String.raw`^[\s({]*(?:(?:\w+=\S*|env|time|nohup|call|exec|node|npx|bunx|start|Start-Process|-FilePath|timeout(?:\s+-\S+)*\s+\d\S*|(?:pnpm|yarn|npm)\s+exec|cmd(?:\.exe)?\s+\/c|(?:\S*[\\/])?(?:ba)?sh(?:\.exe)?\s+-l?c|(?:powershell|pwsh)(?:\.exe)?(?:\s+-\w+)*|-{1,2}[\w-]+)\s+)*(?:[^\s=]*[\\/])?`;
const tool = (name, args = "") => new RegExp(lead + name + String.raw`(?:\.(?:cmd|bat|exe|ps1|[cm]?js))?(?=\s|$)` + args, "iu");
const testTools = [tool("vitest"), tool("jest"), tool("playwright", String.raw`\s+test\b`), tool("pytest"),
  tool("python3?", String.raw`(?:\s+-\w)*\s+pytest\b`), tool("(?:npm|pnpm|yarn|bun)", String.raw`(?:\s+-\S+)*\s+(?:run\s+)?(?:test|e2e)\b`),
  /^[\s({]*(?:\S+\s+)*?(?:\S*[\\/])?node(?:\.exe)?\s+(?:-\S+\s+)*--test(?=\s|$)/iu];
const buildTools = [tool("(?:npm|pnpm|yarn|bun)", String.raw`(?:\s+-\S+)*\s+(?:run\s+)?(?:build|verify)\b`), tool("vite", String.raw`\s+build\b`),
  tool("next", String.raw`\s+build\b`), tool("cargo", String.raw`\s+(?:build|test)\b`), tool("mvnw?", String.raw`\s+\S`)];
// 큰 TypeScript 프로젝트의 타입 검사는 메모리를 2GB 넘게 쓴다.
const typeCheck = [tool("tsc"), tool("(?:npm|pnpm|yarn|bun)", String.raw`(?:\s+-\S+)*\s+(?:run\s+)?type-?check\b`)];
const gradle = tool("gradlew?");
const dockerBuild = String.raw`\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*(?:(?:(?:buildx|image|builder)\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*)?(?:build|bake)|compose\s(?:.*\s)?(?:build|--build))(?=\s|$)`;
const imageTool = tool("docker", dockerBuild);
const imageProcess = new RegExp(String.raw`(?:^|[\\/])docker(?:-buildx|-compose)?(?:\.exe)?` + dockerBuild, "iu");

// 명령에 붙인 # agent-one:… 표시를 찾는다. 따옴표 안의 글은 설명이나 예약 문구라 빼고, 셸에 넘기는 명령(-c, -Command)만 남긴다.
const marked = (command, names) => new RegExp(String.raw`#\s*agent-one:(?:${names})\b`, "iu").test(
  command.replace(/(\s-(?:l?c|Command)\s+)?(?:"[^"]*"|'[^']*')/giu, (text, shell) => shell ? text : ""));

// 컨테이너 이미지를 만드는 명령인지 판단한다. 스크립트가 안에서 만들면 # agent-one:image를 적는다.
export const isImageBuild = command => typeof command === "string" && (marked(command, "image") ||
  command.replace(/["']/gu, "").split(/[;&|\r\n]+/u).some(part => imageTool.test(part) && !/\s--help(?=\s|$)/u.test(part)));

// 봇이 실행하려는 셸 명령이 차례를 기다려야 하는 무거운 명령인지 판단한다.
export function isHeavyCommand(command) {
  if (typeof command !== "string") return false;
  if (marked(command, "heavy|deploy") || isImageBuild(command)) return true;
  // 봇이 스스로 10분 이상 걸릴 것으로 잡은 스크립트는 표시가 없어도 큰 계산으로 본다.
  const allowed = command.match(/\btimeout(?:\s+-\S+(?:\s+\d\S*)?)*\s+(\d+)([smh]?)\s[^;&|\r\n]*(?:python|node)/iu);
  if (allowed && Number(allowed[1]) * ({m:60, h:3600}[allowed[2].toLowerCase()] ?? 1) >= 600) return true;
  return command.replace(/["']/gu, "").split(/[;&|\r\n]+/u).some(part => {
    if (/\s(?:--help|--version|-v)(?=\s|$)/u.test(part)) return false;
    if (gradle.test(part)) return !/\s(?:--stop|--status|tasks|projects|properties)(?=\s|$)/u.test(part);
    return [...buildTools, ...typeCheck].some(pattern => pattern.test(part)) || testTools.some(pattern => pattern.test(part)) && !targeted(part);
  });
}

// 배포에 쓰는 빌드는 다른 시험과 빌드보다 먼저 시작한다.
export const isDeployCommand = command => typeof command === "string" && marked(command, "deploy");
// 줄은 요청한 시각 순서다. 배포 빌드는 이만큼 앞선 시각으로 적어, 먼저 온 다른 명령보다 앞에 선다.
const deployLead = 2 ** 42;

const previewServer = /[\\/]next(?:\.js)?\s+(?:dev|start)\b|[\\/]next[\\/]dist[\\/]server[\\/]lib[\\/]start-server\.js|[\\/]vite(?:\.js)?(?:\s+(?:dev|serve|preview)\b|\s+-|\s*$)/u;

// 이미 도는 무거운 작업을 센다. 시작 명령을 놓쳤거나 봇 밖에서 시작한 큰 계산은 메모리 크기로 알아본다.
export function heavyProcesses(processes, {bySize = true} = {}) {
  const runs = ({name, command = "", memory}) => {
    if (/^docker(?:-buildx|-compose)?(?:\.exe)?$/iu.test(name)) return imageProcess.test(command.replace(/["']/gu, ""));
    if (!/^(?:node|python[\d.]*|java|cargo|rustc|ruby)(?:\.exe)?$/iu.test(name)) return false;
    const text = command.replace(/["']/gu, "");
    // Gradle과 Kotlin의 상주 프로세스는 일하지 않아도 메모리를 잡고 있다.
    if (/GradleDaemon|KotlinCompileDaemon|kotlin-compiler-embeddable/u.test(text)) return false;
    // 켜 둔 화면 미리보기 서버도 마찬가지다. 2027-01-01에는 CPU를 쓰지 않는 미리보기 하나(2.6GB)가 다른 대화의 타입 검사를 막았다.
    if (bySize && memory >= heavyMemory && !previewServer.test(text)) return true;
    if (/gradle-wrapper\.jar|GradleWrapperMain|gradle-launcher/u.test(text)) return true;
    if (/[\\/]typescript[\\/](?:bin[\\/]tsc|lib[\\/]_?tsc\.js)(?:\s|$)/u.test(text)) return true;
    if (/[\\/]vite(?:\.js)?\s+build\b|[\\/]next(?:\.js)?\s+build\b/u.test(text)) return true;
    return /[\\/]vitest\.mjs(?:\s|$)|[\\/]jest(?:\.js)?(?:\s|$)|playwright\S*\s+test\b|\s--test(?:\s|$)|\bpytest\b/u.test(text) && !targeted(text);
  };
  const heavy = new Map(processes.filter(runs).map(item => [item.pid, item]));
  const parents = new Map(processes.map(item => [item.pid, item.parent]));
  return [...heavy.values()].filter(item => {
    const seen = new Set([item.pid]);
    for (let id = item.parent; id && !seen.has(id); id = parents.get(id)) {
      if (heavy.has(id)) return false;
      seen.add(id);
    }
    return true;
  });
}

export function parseUnixProcesses(text) {
  return text.split("\n").flatMap(line => {
    const [, pid, parent, rss, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u) ?? [];
    return pid ? [{pid:Number(pid), parent:Number(parent), memory:Number(rss) * 1024, command,
      name:command.split(/\s/u, 1)[0].split("/").at(-1)}] : [];
  });
}

export function listProcesses({timeout = 45_000} = {}) {
  const options = {encoding:"utf8", windowsHide:true, timeout, maxBuffer:32 * 1024 ** 2, stdio:["ignore", "pipe", "ignore"]};
  if (!windows) return parseUnixProcesses(execFileSync("ps", ["-axo", "pid=,ppid=,rss=,command="], options));
  const script = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ConvertTo-Json -Compress @(Get-CimInstance Win32_Process " +
    "-Filter \"Name='node.exe' OR Name LIKE 'python%' OR Name='java.exe' OR Name='cargo.exe' OR Name='rustc.exe' OR Name='ruby.exe' OR Name LIKE 'docker%' OR Name='cmd.exe' OR Name='bash.exe'\" | " +
    "ForEach-Object {@{pid=$_.ProcessId;parent=$_.ParentProcessId;name=$_.Name;command=[string]$_.CommandLine;memory=$_.PrivatePageCount}})";
  return JSON.parse(execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], options));
}

export const cpuTimes = () => os.cpus().reduce((sum, {times}) => {
  const total = Object.values(times).reduce((a, b) => a + b, 0);
  return {idle:sum.idle + times.idle, total:sum.total + total};
}, {idle:0, total:0});
// macOS의 빈 메모리 값은 바로 되돌려 쓸 수 있는 부분을 빼고 세므로 Windows에서만 본다.
const freeMemory = () => windows ? os.freemem() : Infinity;
const freeDisk = () => { const {bavail, bsize} = statfsSync(os.homedir()); return bavail * bsize; };
const pause = ms => new Promise(done => setTimeout(done, ms));

// 파일 편집 도구의 입력은 패치 본문이라 셸 명령으로 판정하지 않는다. Codex 훅에는 matcher가 없어 여기서 거른다.
export const commandOf = input => /(?:^|[._/])apply_patch$/u.test(input.tool_name ?? "") ? undefined :
  input.tool_input?.command ?? input.tool_input?.cmd ?? input.toolCall?.args?.CommandLine;

// 시작해도 되면 undefined, 이번에 기다린 시간이 다 되면 아직 줄에 있다는 상태를 돌려준다.
export async function waitForTurn({db, key, owner = key, deploy = false, image = false, limits = gateLimits, now = Date.now, sleep = pause, list = listProcesses,
  cpu = cpuTimes, memory = freeMemory, disk = freeDisk}) {
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS heavy_wait(key TEXT PRIMARY KEY, requested_at INTEGER NOT NULL, seen_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS heavy_hold(key TEXT PRIMARY KEY, owner TEXT NOT NULL, held_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS heavy_scan(id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL, running INTEGER NOT NULL) STRICT`);
  const started = now();
  const queued = deploy ? started - deployLead : started;
  db.prepare("DELETE FROM heavy_wait WHERE seen_at<?").run(started - limits.patienceMs);
  const {requested_at:first} = db.prepare(`INSERT INTO heavy_wait VALUES(?,?,?)
    ON CONFLICT DO UPDATE SET seen_at=excluded.seen_at RETURNING requested_at`).get(key, queued, started);
  // 같은 대화가 다음 명령을 청하면 앞 명령은 끝났거나 이미 프로세스 목록에 보인다. 함께 보낸 명령끼리는 자리를 지킨다.
  db.prepare("DELETE FROM heavy_hold WHERE owner=? AND held_at<?").run(owner, started - limits.togetherMs);
  let before = cpu();
  await sleep(Math.min(2_000, limits.pollMs));
  while (true) {
    // 여러 대화가 함께 기다려도 프로세스 목록은 한 번만 읽는다.
    const cached = db.prepare("SELECT running FROM heavy_scan WHERE at>?").get(now() - limits.pollMs * 0.8);
    const running = cached?.running ?? heavyProcesses(list()).length;
    if (!cached) db.prepare("INSERT INTO heavy_scan VALUES(1,?,?) ON CONFLICT DO UPDATE SET at=excluded.at, running=excluded.running").run(now(), running);
    const after = cpu();
    const used = after.total > before.total ? 1 - (after.idle - before.idle) / (after.total - before.total) : 1;
    before = after;
    const free = memory(), roomy = used < limits.roomyCpu && free >= limits.roomyMemory;
    // 이미지 빌드는 혼자 시작하고, 메모리나 디스크가 모자라면 줄을 막지 않고 기다린다.
    const space = image ? disk() : Infinity;
    const short = image && (free < limits.roomyMemory || space < limits.imageDisk) ?
      {...(free < limits.roomyMemory && {memory:free}), ...(space < limits.imageDisk && {disk:space})} : undefined;
    // 일하지 않고 메모리만 잡은 프로세스가 자리를 계속 막지 않게, 오래 기다린 명령은 PC에 여유가 있으면 크기로만 센 것을 뺀다.
    const late = roomy && running >= (image ? 1 : 2) && now() - first - (deploy ? deployLead : 0) >= limits.patienceMs;
    const working = late ? heavyProcesses(list(), {bySize:false}).length : running;
    const at = now();
    db.exec("BEGIN IMMEDIATE");
    let admitted = false, ahead, occupied;
    try {
      db.prepare("DELETE FROM heavy_hold WHERE held_at<?").run(at - limits.holdMs);
      occupied = running + db.prepare("SELECT count(*) AS n FROM heavy_hold WHERE key<>?").get(key).n;
      const {requested_at:requested} = db.prepare(`INSERT INTO heavy_wait VALUES(?,?,?)
        ON CONFLICT DO UPDATE SET seen_at=excluded.seen_at RETURNING requested_at`).get(key, queued, short ? at - limits.seenMs - 1 : at);
      ahead = db.prepare("SELECT count(*) AS n FROM heavy_wait WHERE key<>? AND seen_at>=? AND (requested_at<? OR requested_at=? AND key<?)")
        .get(key, at - limits.seenMs, requested, requested, key).n;
      admitted = !short && ahead === 0 && (occupied === 0 || !image && occupied === 1 && (roomy || at - requested - (deploy ? deployLead : 0) >= limits.patienceMs)
        || late && occupied - running + working <= (image ? 0 : 1));
      if (admitted) {
        db.prepare("DELETE FROM heavy_wait WHERE key=?").run(key);
        db.prepare("INSERT INTO heavy_hold VALUES(?,?,?) ON CONFLICT DO UPDATE SET held_at=excluded.held_at").run(key, owner, at);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    if (admitted) return undefined;
    if (at - started + limits.pollMs > limits.waitMs) return {running:occupied, ahead, ...(short && {short})};
    await sleep(limits.pollMs);
  }
}

const gigabytes = bytes => (bytes / 1024 ** 3).toFixed(1).replace(".0", "") + "GB";
export const waitingReason = ({running, ahead, short}) => short ? "아직 실행하지 않았습니다. 이미지를 만들기에 PC의 " +
  [short.memory !== undefined && `메모리(남은 ${gigabytes(short.memory)}, 필요 ${gigabytes(gateLimits.roomyMemory)})`,
    short.disk !== undefined && `디스크(남은 ${gigabytes(short.disk)}, 필요 ${gigabytes(gateLimits.imageDisk)})`].filter(Boolean).join("와 ") +
  " 여유가 모자랍니다. 다른 일을 먼저 하고, 30분쯤 뒤에 같은 명령을 그대로 다시 실행하세요. 여유를 만들려고 파일을 지우거나 다른 프로그램을 끄지 말고, NAS에서 대신 만들지 마세요." : `아직 실행하지 않았습니다. PC에서 무거운 작업 ${running}개가 돌고 있고 앞에 ${ahead}개가 기다립니다. ` +
  "뒤에서 돌도록 예약된 것도 아니라서 결과 파일은 생기지 않습니다. 이 명령의 결과가 필요 없는 일이 있으면 먼저 하고, 없으면 같은 명령을 그대로 다시 실행해 이어서 기다리세요. 기다린 순서는 유지됩니다. " +
  "차례를 피하려고 명령을 바꾸거나 시험 범위를 줄이지 말고, 실패나 막힘으로 보고하지 마세요.";

// Claude Code는 거절된 명령을 화면에 hook error로 보여 준다. 차례 대기는 오류가 아니므로 명령을 이 안내를 출력하는 것으로 바꿔 정상으로 끝낸다.
// 배경 실행으로 보낸 명령도 바로 읽게 앞에서 실행한다. Monitor에는 바꾼 출력이 결과로 오해될 수 있어 거절로 남기고, 다른 공급자도 거절로 알린다.
export const waitingReply = (input, reason, provider) => provider === ".claude" && ["Bash", "PowerShell"].includes(input.tool_name) ?
  {hookSpecificOutput:{hookEventName:"PreToolUse", permissionDecision:"allow", updatedInput:{
    command:`echo '[차례 대기] 이 글은 명령의 결과가 아닙니다. ${reason.replaceAll("'", "")}'`, description:"무거운 작업 차례 기다리기"}}} :
  input.toolCall ? {decision:"deny", reason} :
  {hookSpecificOutput:{hookEventName:"PreToolUse", permissionDecision:"deny", permissionDecisionReason:reason}};

async function gate(input) {
  // 자식 프로세스는 낮은 우선순위를 물려받는다. 이름만으로 알 수 없는 계산도 Orca보다 뒤에 처리된다.
  try {
    if (os.getPriority(process.ppid) < os.constants.priority.PRIORITY_BELOW_NORMAL)
      os.setPriority(process.ppid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch { /* 우선순위를 못 바꿔도 명령은 막지 않는다. */ }
  // 훅 자신은 바쁜 PC에서 밀리지 않게 보통 우선순위로 돌린다. 권한이 없는 운영체제에서는 그대로 둔다.
  try { os.setPriority(os.constants.priority.PRIORITY_NORMAL); } catch { /* 그대로 진행한다. */ }
  const command = commandOf(input);
  if (!isHeavyCommand(command)) return undefined;
  const owner = JSON.stringify([input.session_id ?? input.conversationId ?? process.ppid, input.agent_id ?? ""]);
  const key = createHash("sha256").update(JSON.stringify([owner, input.cwd ?? "", command])).digest("hex");
  using db = new DatabaseSync(join(os.tmpdir(), "agent-one-heavy-commands.sqlite"), {timeout:5_000});
  const waiting = await waitForTurn({db, key, owner, deploy:isDeployCommand(command), image:isImageBuild(command)});
  return waiting && waitingReason(waiting);
}

if (import.meta.main && process.argv[2] === "--install") {
  const {installAll} = await import("./orca-wait-command-hook.mjs");
  const result = installAll(process.argv[3], [], {policy:"agent-one-heavy-gate.mjs", source:readFileSync(import.meta.filename, "utf8"),
    // Monitor를 적지 않으면 Monitor 명령이 Bash로 들어오고 바꾼 입력은 무시돼, 차례를 기다리지 않고 실행된다.
    matchers:{claude:"Bash|PowerShell|Monitor", antigravity:"run_command"}, section:"agent-one-heavy-gate", timeout:300});
  console.log(JSON.stringify(result));
  if (result.state !== "installed") process.exitCode = 1;
} else if (import.meta.main) {
  // 확인하지 못하면 명령을 막지 않는다.
  try {
    const input = JSON.parse(readFileSync(0, "utf8"));
    const reason = await gate(input);
    if (reason) process.stdout.write(JSON.stringify(waitingReply(input, reason, basename(import.meta.dirname))));
  } catch (error) { process.stderr.write("Agent-One could not check the heavy command line: " + error.message + "\n"); }
}
