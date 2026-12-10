// Codex 최근 목록 미리보기의 대상과 쓰기 금지를 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewCodexRecents } from "../../packages/orca-adapter/codex-recents.mjs";

test("previews only local candidates and never writes sections or unread state", async () => {
  using scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-codex-recents-"));
  const codexHome = scratch.path, cwd = join(codexHome, "bot"), path = join(codexHome, "fixture.jsonl");
  writeFileSync(path, "synthetic");
  const thread = (n, options = {}) => ({ id: `bbbbbbbb-0000-7000-8000-00000000000${n}`, name: "Review",
    originator: "orca_desktop", archived: false, projectId: null, attachedToThreadId: null, ephemeral: false,
    cwd, path, status: { type: "notLoaded" }, section: null, ...options });
  const archive = thread(1, { archived: true }), home = thread(2, { name: "Home" });
  const preserved = [thread(3, { archived: true, originator: "codex_cli_rs" }), thread(4, { name: "Home", status: { type: "active" } }),
    thread(5, { archived: true, section: { id: "personal" } }), thread(6, { name: "Home", projectId: "travel" }), thread(7),
    thread(8, { name: "Home", cwd: "/unbound" }), thread(9, { archived: true, path: join(codexHome, "missing") })];
  const rows = [archive, home, ...preserved, thread("a", { archived: true, cwd: "/unbound" })];
  const originals = structuredClone(rows), calls = [];
  const readStates = Object.fromEntries(rows.map(row => [row.id, { firstUnread: { turnId: "t" }, revision: "r1" }]));
  const unreadBefore = structuredClone(readStates);
  async function call(method, params) {
    calls.push(method);
    assert.equal(method, "thread/list", "The preview must never send a write or section mutation");
    assert.equal(params.currentAccountOnly, true);
    const page = rows.filter(thread => thread.archived === params.archived)
      .map(({ archived, ...thread }) => thread);
    return { data: structuredClone(page), nextCursor: null, readStates };
  }
  const input = { codexHome, botHomes: new Set([cwd]) };
  const preview = { state: "preview", idleSystemCandidates: 1, unclassifiedArchives: 1 };
  assert.deepEqual(await previewCodexRecents(call, input), preview);
  assert.deepEqual(await previewCodexRecents(call, input), preview);
  assert.deepEqual(calls, Array(4).fill("thread/list"));
  assert.deepEqual(rows, originals);
  assert.deepEqual(readStates, unreadBefore);
});
