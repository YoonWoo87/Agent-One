// Orca 시작 영수증을 유지하고 확인된 워커 채팅에 표시 제목을 설정한다.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const sessionId = /^orca_session_id:([a-f0-9-]{36})$/iu;
const dispatchId = /^ctx_[a-z0-9]+$/iu;
const taskId = /^task_[a-z0-9]+$/iu;

export function workerTitle(project, work, role) {
  return [project, work, role].map((value, index) => {
    const part = value?.replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu, " ").trim();
    if (!part || Array.from(part).length > [28, 60, 24][index]) throw Error("Specify short project, work and role labels");
    return part;
  }).join(" · ");
}

function option(args, name) {
  const at = args.indexOf(name);
  return at < 0 ? args.find(value => value.startsWith(name + "="))?.slice(name.length + 1) : args[at + 1];
}

function receipt(output) {
  try {
    const value = JSON.parse(output.stdout);
    return value.ok ? value.result : undefined;
  } catch {/* Unknown receipt: the original start must not be repeated. */}
}

function exactSession(trace, dispatch, task) {
  if (trace?.dispatchId !== dispatch || trace.source !== "transcript") return;
  const ids = new Set();
  for (const entry of trace.transcript?.messages ?? []) {
    if (entry.role !== "user") continue;
    const text = JSON.stringify(entry);
    if (!text.includes("You are working inside Orca, a multi-agent IDE.") || !text.includes(task) || !text.includes(dispatch)) continue;
    const match = /Your Orca session ID is:\s*(orca_session_id:[a-f0-9-]{36})/iu.exec(text);
    if (match) ids.add(match[1]);
  }
  if (ids.size === 1) return sessionId.exec([...ids][0])?.[1];
}

export function startNamedWorker({ project, work, role, args, run }) {
  const title = workerTitle(project, work, role);
  const home = ["--environment", "--pairing-code"].flatMap(flag => option(args, flag) ? [flag, option(args, flag)] : []);
  const workerHost = option(args, "--on");
  const destination = workerHost ? ["--environment", workerHost] : home;
  const start = [...args];
  if (!start.includes("--json")) start.push("--json");
  if (!option(start, "--task") && !option(start, "--task-title") && !option(start, "--retry-request"))
    start.push("--task-title", title);
  const launched = run(["orchestration", "worker-start", ...start], true);
  const data = receipt(launched);
  const dispatch = data?.dispatchId ?? data?.dispatch?.id;
  const task = data?.taskId ?? data?.dispatch?.taskId;
  if (!dispatchId.test(dispatch ?? "") || !taskId.test(task ?? "")) return { launched, title, naming: "unproven" };
  const outcome = data.launch?.outcome;
  let id = outcome?.kind === "structured" ? sessionId.exec(outcome.handle ?? "")?.[1] : undefined;
  if (!id) for (let attempt = 0; attempt < 3 && !id; attempt++) {
    const trace = receipt(run(["orchestration", "worker-read", "--dispatch", dispatch, "--source", "transcript",
      "--limit", "30", ...home, "--json"]));
    id = exactSession(trace, dispatch, task);
  }
  if (!id) return { launched, title, naming: "unproven" };
  const renamed = receipt(run(["chat", "rename", "--session", id, "--name", title, ...destination, "--json"]));
  return { launched, title, naming: renamed ? "renamed" : "unproven", session: id };
}

function main() {
  const [project, work, role, separator, ...args] = process.argv.slice(2);
  if (separator !== "--" || !args.length) throw Error("Usage: named-worker <project> <work> <role> -- <worker-start arguments>");
  const exe = process.env.AGENT_ONE_ORCA_EXECUTABLE || process.env.ORCA_CLI_COMMAND || (process.platform === "win32" ? "orca.exe" : "orca");
  const run = (argv, start) => spawnSync(exe, argv, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
    windowsHide: true, stdio: [start ? "inherit" : "ignore", "pipe", "pipe"] });
  const { launched, naming, session } = startNamedWorker({ project, work, role, args, run });
  if (launched.error) throw launched.error;
  if (launched.stdout) process.stdout.write(launched.stdout);
  if (launched.stderr) process.stderr.write(launched.stderr);
  process.stderr.write(JSON.stringify({workerTitle: naming, ...(session ? {session} : {})}) + "\n");
  process.exitCode = launched.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
