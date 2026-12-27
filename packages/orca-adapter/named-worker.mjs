// Orca 시작 영수증을 유지하고 확인된 워커 채팅에 표시 제목을 설정한다.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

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

// --separate는 Agent-One 전용이라 Orca에 넘기지 않는다.
function takeSeparate(args) {
  const rest = [];
  let reason;
  for (let at = 0; at < args.length; at++) {
    if (args[at] === "--separate") reason = args[at + 1]?.startsWith("--") === false ? args[++at] : "";
    else if (args[at].startsWith("--separate=")) reason = args[at].slice("--separate=".length);
    else rest.push(args[at]);
  }
  return { rest, reason: reason?.trim() };
}

function without(args, name) {
  return args.filter((value, at) => value !== name && args[at - 1] !== name && !value.startsWith(name + "="));
}

function refusal(title, code, message, workspaces = []) {
  const stdout = JSON.stringify({ ok: false, error: { code, message, data: { workspaces } } }) + "\n";
  return { launched: { status: 1, stdout }, title, naming: "not_started" };
}

function lockWorkspace(dir, title) {
  const path = join(dir, "agent-one-workspace-" + createHash("sha256").update(title).digest("hex") + ".lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return () => rmSync(path, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const age = Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
      if (age < 15 * 60 * 1000) return;
      rmSync(path, { force: true });
    }
  }
}

function refuseExisting(title, args, destination, run) {
  const repo = option(args, "--repo");
  const listed = receipt(run(["worktree", "list", ...(repo ? ["--repo", repo] : []), "--limit", "500", "--json", ...destination]));
  const found = listed?.worktrees?.filter(item => !item.isMainWorktree && item.displayName === title) ?? [];
  if (found.length) return refusal(title, "existing_workspace",
    "같은 업무의 작업 공간이 이미 있습니다. 같은 업무면 --worktree path:<경로>로 시작하거나 원래 dispatch에 orca orchestration send로 이어 보내세요. 독립 검수·다른 후보·동시 편집이면 --separate <이유>를 주세요.",
    found.map(({ path, branch }) => ({ path, branch })));
  if (!listed?.worktrees || listed.truncated || listed.hostScope?.omittedHostIds?.length) return refusal(title, "workspace_unverified",
    "기존 작업 공간 목록을 끝까지 확인하지 못해 새 공간을 만들지 않았습니다. 목록 조회를 확인한 뒤 다시 시작하고, 확인할 수 없는데 별도 공간이 필요하면 --separate <이유>를 주세요.");
}

export function startNamedWorker({ project, work, role, args: given, run, lockDir = tmpdir() }) {
  const title = workerTitle(project, work, role);
  const args = takeSeparate(given).rest;
  const home = ["--environment", "--pairing-code"].flatMap(flag => option(args, flag) ? [flag, option(args, flag)] : []);
  const workerHost = option(args, "--on");
  const destination = workerHost ? ["--environment", workerHost] : home;
  const { reason } = takeSeparate(given);
  const newSpace = ["new-child", "new-top-level"].includes(option(args, "--worktree"));
  // 재시도는 조회와 잠금만 건너뛴다. Orca는 인자가 달라진 재시도를 거절하므로 넣는 값은 처음과 같아야 한다.
  const creates = newSpace && !option(args, "--retry-request");
  if (creates && reason === "") throw Error("Specify why with --separate <reason>");
  let start = [...args];
  if (newSpace) {
    start = [...without(start, "--display-name"), "--display-name", title];
    if (reason) {
      const note = "Agent-One separate workspace: " + reason;
      const comment = option(start, "--comment");
      if (!comment?.includes(note)) start = [...without(start, "--comment"), "--comment", comment ? comment + " · " + note : note];
    }
  }
  if (!start.includes("--json")) start.push("--json");
  if (!option(start, "--task") && !option(start, "--task-title"))
    start.push("--task-title", title);
  const unlock = creates ? lockWorkspace(lockDir, title) : undefined;
  if (creates && !unlock) return refusal(title, "workspace_start_in_progress",
    "같은 업무의 작업 공간을 만드는 시작이 진행 중입니다. 그 결과를 확인한 뒤 다시 시작하세요.");
  let launched;
  try {
    const refused = creates && !reason && refuseExisting(title, args, destination, run);
    if (refused) return refused;
    launched = run(["orchestration", "worker-start", ...start], true);
  } finally {
    unlock?.();
  }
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

// 다시 설치할 수 있는 실제 node_modules만 무시 파일에서 뺀다. 링크면 제거가 공유 원본까지 건드릴 수 있다.
function isInstalledModules(root, entry) {
  const path = entry.replace(/\/$/u, "");
  return /(?:^|\/)node_modules$/u.test(path) && lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink() === false;
}

function keepReasons(item, git) {
  if (item.hostId !== "local") return { keep: ["other_host"], onRemote: null };
  const keep = [];
  let onRemote = null;
  if (item.childWorktreeIds?.length) keep.push("has_child_workspaces");
  if (item.liveTerminalCount > 0 || item.unverifiableTerminalCount > 0 || item.agents?.some(agent => agent.state !== "done"))
    keep.push("agent_running");
  if (!item.path || !existsSync(item.path)) return { keep: [...keep, "folder_missing"], onRemote };
  if (existsSync(join(item.path, ".agent-one"))) keep.push("handoff_files");
  const read = (...argv) => git(["-C", item.path, "--no-optional-locks", ...argv]);
  const status = read("status", "--porcelain", "--untracked-files=normal", "--ignored");
  const head = status.status === 0 ? read("symbolic-ref", "-q", "HEAD") : status;
  if (status.status !== 0 || ![0, 1].includes(head.status)) return { keep: [...keep, "unverified"], onRemote };
  const entries = status.stdout.split(/\r?\n/u).filter(Boolean);
  if (entries.some(line => !line.startsWith("!! "))) keep.push("uncommitted_changes");
  if (entries.some(line => line.startsWith("!! ") && !isInstalledModules(item.path, line.slice(3)))) keep.push("ignored_files");
  if (head.status === 1) {
    const holding = read("for-each-ref", "--contains=HEAD", "--count=1", "refs/heads");
    if (holding.status !== 0) keep.push("unverified");
    else if (!holding.stdout.trim()) keep.push("detached_commit");
  }
  const remote = read("branch", "-r", "--contains", "HEAD");
  if (remote.status === 0) onRemote = Boolean(remote.stdout.trim());
  else if (!keep.includes("unverified")) keep.push("unverified");
  return { keep, onRemote };
}

export function previewWorkspaces({ run, git, repo }) {
  const listed = receipt(run(["worktree", "ps", "--limit", "500", "--json"]));
  if (!listed?.worktrees) throw Error("Could not read orca worktree ps");
  const selected = repo?.replace(/^(?:name|id):/u, "");
  const inRepo = item => !selected || item.repo === selected || item.repoId === selected;
  if (selected && !listed.worktrees.some(inRepo)) throw Error("No workspace of --repo " + repo + " is listed (use name:<name> or id:<id>)");
  const workspaces = listed.worktrees.filter(item => item.workspaceKind !== "folder-workspace" &&
    !item.isMainWorktree && !item.botHome && inRepo(item)).map(item => {
    const { keep, onRemote } = keepReasons(item, git);
    if (listed.truncated && !keep.includes("unverified")) keep.push("unverified");
    const { path, displayName, branch, repo, hostId, parentWorktreeId } = item;
    return { path, displayName, branch, repo, hostId, parentWorktreeId, candidate: !keep.length, keep, onRemote };
  });
  return { workspaces, omittedHostIds: listed.hostScope?.omittedHostIds ?? [], notChecked: ["open_assignments", "follow_up_requests", "reservations"],
    note: "후보라도 열린 배정·후속 요청·예약은 확인하지 않았으니 확인한 뒤 git worktree remove로 하나씩 지우고 강제 삭제나 브랜치 일괄 삭제는 하지 마세요." };
}

// 모르는 인자를 무시하면 다른 대상의 목록을 보여줄 수 있어 거절한다.
export function previewRepo(args) {
  const rest = args.filter(value => value !== "--json");
  if (!rest.length) return;
  if (rest.length === 2 && rest[0] === "--repo") return rest[1];
  if (rest.length === 1 && rest[0].startsWith("--repo=")) return rest[0].slice("--repo=".length);
  throw Error("Usage: named-worker --workspaces [--repo <name:...|id:...>]");
}

function main() {
  const argv = process.argv.slice(2);
  const exe = process.env.AGENT_ONE_ORCA_EXECUTABLE || process.env.ORCA_CLI_COMMAND || (process.platform === "win32" ? "orca.exe" : "orca");
  const spawn = (command, args, start) => spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    windowsHide: true, stdio: [start ? "inherit" : "ignore", "pipe", "pipe"] });
  const run = (args, start) => spawn(exe, args, start);
  if (argv[0] === "--workspaces") {
    const preview = previewWorkspaces({ run, git: args => spawn("git", args), repo: previewRepo(argv.slice(1)) });
    process.stdout.write(JSON.stringify(preview) + "\n");
    return;
  }
  const [project, work, role, separator, ...args] = argv;
  if (separator !== "--" || !args.length) throw Error("Usage: named-worker <project> <work> <role> -- <worker-start arguments>");
  const { launched, naming, session } = startNamedWorker({ project, work, role, args, run });
  if (launched.error) throw launched.error;
  if (launched.stdout) process.stdout.write(launched.stdout);
  if (launched.stderr) process.stderr.write(launched.stderr);
  process.stderr.write(JSON.stringify({workerTitle: naming, ...(session ? {session} : {})}) + "\n");
  process.exitCode = launched.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
