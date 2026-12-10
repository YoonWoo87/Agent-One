// Codex 최근 목록 정리의 대상과 반복 적용 경계를 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { arrangeCodexRecents } from "../../packages/orca-adapter/codex-recents.mjs";

test("routes verified Orca archives and idle Home while preserving user work and unread Home", async () => {
  using scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-codex-recents-"));
  const codexHome = scratch.path, cwd = join(codexHome, "bot"), path = join(codexHome, "fixture.jsonl");
  writeFileSync(path, "synthetic");
  const section = { id: "aaaaaaaa-0000-7000-8000-000000000000", name: "Orca 실행 기록" };
  const thread = (n, options = {}) => ({ id: `bbbbbbbb-0000-7000-8000-00000000000${n}`, name: "Review",
    originator: "orca_desktop", archived: false, projectId: null, attachedToThreadId: null, ephemeral: false,
    cwd, path, status: { type: "notLoaded" }, section: null, ...options });
  const archive = thread(1, { archived: true }), home = thread(2, { name: "Home" });
  const preserved = [thread(3, { archived: true, originator: "codex_cli_rs" }), thread(4, { name: "Home", status: { type: "active" } }),
    thread(5, { archived: true, section: { id: "personal" } }), thread(6, { name: "Home", projectId: "travel" }), thread(7),
    thread(8, { name: "Home", cwd: "/unbound" }), thread(9, { archived: true, path: join(codexHome, "missing") })];
  const originals = structuredClone(preserved), rows = [archive, home, ...preserved], sections = [], writes = [];
  const readStates = Object.fromEntries(rows.map(row => [row.id, { firstUnread: { turnId: "t" }, revision: "r1" }]));
  async function call(method, params) {
    if (method === "threadSection/list") return { data: sections, nextCursor: null };
    if (method === "thread/list") {
      assert.equal(params.currentAccountOnly, true);
      return { data: structuredClone(rows.filter(t => t.archived === params.archived && (!params.includedThreadIds || params.includedThreadIds.includes(t.id)))),
        nextCursor: null, readStates: structuredClone(readStates) };
    }
    writes.push(method);
    if (method === "threadSection/create") { sections.push(section); return { section }; }
    if (method === "thread/section/move") { rows.find(t => t.id === params.threadId).section = section; return {}; }
    assert.equal(method, "thread/readState/update");
    assert.deepEqual(params, { threadId: archive.id, operation: { type: "read" }, expectedRevision: "r1" });
    return { readState: readStates[archive.id] = { firstUnread: null, revision: "r2" } };
  }
  const input = { codexHome, botHomes: new Set([cwd]) };
  assert.deepEqual(await arrangeCodexRecents(call, input), { state: "verified", moved: 2, markedRead: 1, skipped: 0, unconfirmed: 0, readStateUnavailable: 0 });
  assert.equal((await arrangeCodexRecents(call, input)).moved, 0);
  assert.equal(writes.length, 4);
  assert.deepEqual(preserved, originals);
  assert.notEqual(readStates[home.id].firstUnread, null);
  readStates[archive.id].firstUnread = { turnId: "new" };
  assert.equal((await arrangeCodexRecents((method, params) => {
    if (method === "thread/readState/update") throw new Error("revision conflict");
    return call(method, params);
  }, input)).state, "partial");
  assert.equal(readStates[archive.id].firstUnread.turnId, "new");
});
