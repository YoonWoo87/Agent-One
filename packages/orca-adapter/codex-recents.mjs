// 현재 사용자 Codex의 Orca 기록 후보를 공식 로컬 앱 서버에서 읽는다.
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";

const identity = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const systemChat = /^(?:Home|Look Around)$/iu;
const idle = new Set(["notLoaded", "idle"]);

function inside(root, path) {
  if (!isAbsolute(path ?? "") || !existsSync(path)) return false;
  const relativePath = relative(root, realpathSync(path));
  return !!relativePath && !isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(".." + sep)
    && statSync(path).isFile();
}

// 현재 사용자에게 확인되지 않은 Orca 최근 기록 후보를 읽기 전용으로 표시한다.
export async function previewCodexRecents(call, { botHomes, codexHome }) {
  const candidates = new Map();
  const listParams = { currentAccountOnly: true, useStateDbOnly: true, sortKey: "created_at" };
  for (const archived of [true, false]) {
    let cursor;
    const seen = new Set();
    do {
      const page = await call("thread/list", { ...listParams, archived, limit: 100, cursor });
      if (!Array.isArray(page?.data) || !(page.nextCursor === null || typeof page.nextCursor === "string")) {
        throw new Error("Unsupported Codex history response");
      }
      for (const thread of page.data) {
        if (!identity.test(thread.id) || thread.originator !== "orca_desktop" || thread.projectId !== null ||
          thread.attachedToThreadId !== null || thread.ephemeral !== false || thread.section !== null ||
          !idle.has(thread.status?.type) || !botHomes.has(thread.cwd) || !inside(codexHome, thread.path)) continue;
        if (archived || systemChat.test(thread.name ?? "")) {
          candidates.set(thread.id, { threadId: thread.id, reason: archived ? "orca_archive" : "orca_home" });
        }
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("Codex returned a repeated history cursor");
      seen.add(cursor);
    } while (cursor);
  }
  return { state: "preview", unconfirmed: candidates.size, candidates: [...candidates.values()].slice(0, 50) };
}

export async function setupCodexRecents({ executable = "codex", botHomes, codexHome = join(homedir(), ".codex") }) {
  if (!existsSync(codexHome)) return { state: "codex_unavailable" };
  const child = spawn(executable, ["app-server", "--listen", "stdio://"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  let sequence = 0;
  let pending;
  let closed = false;
  const fail = error => { closed = true; pending?.reject(error); };
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.on("exit", () => fail(new Error("Codex app-server exited")));
  lines.on("line", line => {
    if (!pending) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== pending.id) return;
    if (message.error) pending.reject(new Error("Codex operation failed"));
    else pending.resolve(message.result);
  });
  const write = message => child.stdin.write(JSON.stringify(message) + "\n");
  const call = (method, params) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error("Codex app-server is unavailable")); return; }
    const timeout = setTimeout(() => fail(new Error("Codex operation timed out")), 6000);
    pending = {
      id: ++sequence,
      resolve: value => { clearTimeout(timeout); pending = undefined; resolve(value); },
      reject: error => { clearTimeout(timeout); pending = undefined; reject(error); },
    };
    write({ method, params, id: sequence });
  });
  try {
    const ready = await call("initialize", { clientInfo: { name: "agent-one", version: "1" },
      capabilities: { experimentalApi: true, requestAttestation: false } });
    if (!isAbsolute(ready?.codexHome ?? "") || realpathSync(ready.codexHome) !== realpathSync(codexHome)) {
      return { state: "different_codex_home" };
    }
    write({ method: "initialized" });
    return await previewCodexRecents(call, { botHomes, codexHome: realpathSync(codexHome) });
  } catch {
    return { state: "codex_unavailable" };
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

if (import.meta.main) {
  const [executable, ...homes] = process.argv.slice(2);
  console.log(JSON.stringify(await setupCodexRecents({ executable, botHomes: new Set(homes) })));
}
