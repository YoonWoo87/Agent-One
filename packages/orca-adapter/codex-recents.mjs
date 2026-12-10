// 현재 사용자 Codex의 Orca 최근 기록 후보를 공식 로컬 앱 서버에서 읽어 미리보기로 표시한다.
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

export async function previewCodexRecents(call, { botHomes, codexHome }) {
  const idleSystemCandidates = new Set(), unclassifiedArchives = new Set();
  for (const archived of [true, false]) {
    const seenCursors = new Set();
    let cursor;
    do {
      const page = await call("thread/list", {
        currentAccountOnly: true, useStateDbOnly: true, sortKey: "created_at", limit: 100, archived, cursor,
      });
      if (!Array.isArray(page?.data) || !(page.nextCursor === null || typeof page.nextCursor === "string"))
        throw new Error("Unsupported Codex history response");
      for (const thread of page.data) {
        if (!identity.test(thread.id) || thread.originator !== "orca_desktop" ||
            thread.projectId !== null || thread.attachedToThreadId !== null || thread.ephemeral !== false ||
            !idle.has(thread.status?.type) || thread.section !== null || !botHomes.has(thread.cwd) ||
            !inside(codexHome, thread.path)) continue;
        if (archived) unclassifiedArchives.add(thread.id);
        else if (systemChat.test(thread.name ?? "")) idleSystemCandidates.add(thread.id);
      }
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) throw new Error("Codex returned a repeated history cursor");
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
  }
  return { state: "preview", idleSystemCandidates: idleSystemCandidates.size, unclassifiedArchives: unclassifiedArchives.size };
}

function installedCodex() {
  if (process.platform !== "win32") return "codex";
  const triple = {x64:"x86_64-pc-windows-msvc",arm64:"aarch64-pc-windows-msvc"}[process.arch];
  if (process.env.APPDATA && triple) {
    const npm = join(process.env.APPDATA,"npm","node_modules","@openai","codex");
    const relative = join("vendor",triple,"codex","codex.exe");
    for (const path of [join(npm,"node_modules","@openai","codex-win32-"+process.arch,relative),join(npm,relative)]) {
      if (existsSync(path)) return path;
    }
  }
  return "codex.exe";
}

export async function setupCodexRecents({ executable = installedCodex(), botHomes, codexHome = join(homedir(), ".codex") }) {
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

export { setupCodexRecents as runCodexRecentsPreview };

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [executable, ...homes] = args[0] === "--preview" ? args.slice(1) : args;
  console.log(JSON.stringify(await setupCodexRecents({ executable, botHomes: new Set(homes) })));
}
