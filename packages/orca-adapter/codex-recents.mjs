// 현재 사용자 Codex의 확인된 Orca 기록을 공식 로컬 앱 서버로 정리한다.
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";

const sectionName = "Orca 실행 기록";
const identity = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const systemChat = /^(?:Home|Look Around)$/iu;
const idle = new Set(["notLoaded", "idle"]);

function inside(root, path) {
  if (!isAbsolute(path ?? "") || !existsSync(path)) return false;
  const relativePath = relative(root, realpathSync(path));
  return !!relativePath && !isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(".." + sep)
    && statSync(path).isFile();
}

export async function arrangeCodexRecents(call, { botHomes, codexHome }) {
  async function* pages(method, params) {
    let cursor;
    const seen = new Set();
    do {
      const page = await call(method, { ...params, limit: 100, cursor });
      if (!Array.isArray(page?.data) || !(page.nextCursor === null || typeof page.nextCursor === "string")) {
        throw new Error("Unsupported Codex history response");
      }
      yield page;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("Codex returned a repeated history cursor");
      seen.add(cursor);
    } while (cursor);
  }

  const sections = [];
  for await (const page of pages("threadSection/list", {})) sections.push(...page.data.filter(s => s.name === sectionName));
  if (sections.length > 1 || (sections.length === 1 && !identity.test(sections[0].id))) {
    return { state: "ambiguous_section" };
  }
  let section = sections[0];
  const listParams = { currentAccountOnly: true, useStateDbOnly: true, sortKey: "created_at" };
  const matching = (thread, archived) => identity.test(thread.id) && thread.originator === "orca_desktop"
    && thread.projectId === null && thread.attachedToThreadId === null && thread.ephemeral === false
    && idle.has(thread.status?.type) && (thread.section === null || (section && thread.section?.id === section.id))
    && inside(codexHome, thread.path)
    && (archived || (systemChat.test(thread.name ?? "") && botHomes.has(thread.cwd)));
  const candidates = new Map();
  for (const archived of [true, false]) {
    for await (const page of pages("thread/list", { ...listParams, archived })) {
      for (const thread of page.data) {
        if (matching(thread, archived)) candidates.set(thread.id, archived);
      }
    }
  }
  const result = { state: "verified", moved: 0, markedRead: 0, skipped: 0, unconfirmed: 0, readStateUnavailable: 0 };
  if (candidates.size === 0) return result;
  const lookup = (id, archived) => call("thread/list", { ...listParams, archived, includedThreadIds: [id], limit: 1 });
  for (const [id, archived] of candidates) {
    try {
      const before = await lookup(id, archived);
      const current = before.data.find(t => t.id === id);
      if (!current || !matching(current, archived)) { result.skipped++; continue; }
      if (current.section === null) {
        if (!section) {
          const created = (await call("threadSection/create", { name: sectionName })).section;
          if (created?.name !== sectionName || !identity.test(created.id)) throw new Error("Codex section creation is unconfirmed");
          section = created;
        }
        await call("thread/section/move", { threadId: id, sectionId: section.id });
      }
      const after = await lookup(id, archived);
      if (!after.data.some(t => t.id === id && t.originator === "orca_desktop" && t.section?.id === section.id)) {
        result.unconfirmed++;
        continue;
      }
      if (current.section === null) result.moved++;
      if (!archived) continue;
      const receipt = after.readStates?.[id];
      if (!receipt) { result.readStateUnavailable++; continue; }
      if (receipt.firstUnread === null) continue;
      if (!receipt.firstUnread || typeof receipt.revision !== "string" || !receipt.revision) {
        result.readStateUnavailable++;
        continue;
      }
      const read = await call("thread/readState/update", { threadId: id, operation: { type: "read" }, expectedRevision: receipt.revision });
      if (read?.readState?.firstUnread !== null) { result.unconfirmed++; continue; }
      result.markedRead++;
    } catch {
      result.unconfirmed++;
      // 처리 결과를 알 수 없으면 같은 실행에서 새 구역이나 쓰기를 재시도하지 않는다.
      break;
    }
  }
  if (result.unconfirmed || result.readStateUnavailable) result.state = "partial";
  return result;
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
    return await arrangeCodexRecents(call, { botHomes, codexHome: realpathSync(codexHome) });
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
