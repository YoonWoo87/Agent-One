// 자료실 잠시 멈춤 동안 도서관에 연결하지 않고 PC에 쌓았다가, 풀면 자동으로 올리는지 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

const profile = (directory, roleId, botId, skill) => {
  const path = join(directory, skill + ".md");
  writeFileSync(path, "Synthetic workflow");
  return { ownerId: "owner", roleId, botId, provider: "codex", model: "fixture", effort: "fixture", displayName: roleId,
    memoryRef: "fixture", permissionRef: "fixture", projectRevision: "fixture",
    skills: { [skill]: { path, sha256: sha256(Buffer.from("Synthetic workflow")) } } };
};
const owner = { botId: "bot-secretary", name: "비서" };
const item = { uid: "item-uid-5", number: 5, version: 3, status: "done", owner, assignee: { kind: "bot", ...owner },
  title: "할 일 5", description: "멈춘 동안 닫힌 일", chat: { id: "chat-1", title: "여행" }, links: [],
  createdAt: 1797000000000, closedAt: 1797000600000 };

test("a paused library is never contacted, and what waited is archived after the pause ends", async () => {
  const scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-library-pause-"));
  const storage = createFilesystemArchivePort({ ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path }, "owner");
  let paused = false, offline = false, contacts = 0;
  const reach = (use) => (request, ...rest) => {
    contacts++;
    return paused || offline ? { state: "unknown", requestRef: request.requestRef } : use(request, ...rest);
  };
  const archive = { ...storage, lookup: reach(storage.lookup), capture: reach(storage.capture) };
  const calls = [];
  const callOrca = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "bot" && args[2] === "list" && args[6] === "done")
      return { ok: true, result: { botId: owner.botId, items: [item], nextCursor: null } };
    if (args[0] === "bot" && args[2] === "show")
      return { ok: true, result: { item, events: [{ id: "e1", kind: "status", data: { status: "done" }, at: 1797000600000 }], nextCursor: null } };
    return { ok: false };
  };
  let now = 1797001000000;
  const realNow = Date.now;
  Date.now = () => now;
  const config = { ownerId: "owner", projectId: "project", libraryId: "library", producerId: "secretary", evaluatorId: "ot",
    librarianId: "wiki", origin: "https://example.invalid", report: { runId: "run_test", senderHandle: "term_test" },
    roleProfiles: [profile(scratch.path, "secretary", owner.botId, "orchestration"), profile(scratch.path, "wiki", "bot-librarian", "library-wiki")] };
  const runtime = openRuntime(config, scratch.path,
    { archive, environment: "windows-native", callOrca, updatePending: () => false, libraryPaused: () => paused });
  const ledger = new DatabaseSync(join(scratch.path, "runtime.sqlite"));
  const waiting = () => ledger.prepare("SELECT checkpoint_id AS id FROM runtime_checkpoints WHERE receipt IS NULL ORDER BY rowid").all().map(({ id }) => id);
  const checkpoint = (id) => runtime.execute("producer", "checkpoint", { goalId: "goal", revision: 1, kind: "test_finished", checkpointId: id,
    files: [{ path: id + ".json", base64: Buffer.from(id).toString("base64") }] });
  const wikiAsked = () => calls.some((call) => call.startsWith("bot chats --bot bot-librarian"));
  try {
    assert.equal((await checkpoint("before")).state, "archived");
    paused = true;
    for (const id of ["during-1", "during-2"]) assert.equal((await checkpoint(id)).state, "held");
    contacts = 0;
    await runtime.reconcileWakes();
    now += 11 * 60_000;
    await runtime.reconcileWakes();
    assert.equal(contacts, 0, "the background checks leave the library alone");
    assert.equal(wikiAsked(), false, "wiki curation waits instead of being handed over");
    assert.deepEqual(waiting(), ["during-1", "during-2"]);

    // 멈춤을 풀어도 자료실이 아직 닫혀 있으면 한 건만 확인하고 다음으로 미룬다.
    paused = false; offline = true;
    await runtime.reconcileWakes();
    assert.ok(waiting().includes("during-1") && waiting().includes("during-2"));
    offline = false; now += 11 * 60_000;
    for (let round = 0; round < 3; round++) { await runtime.reconcileWakes(); now += 11 * 60_000; }
    assert.deepEqual(waiting(), []);
    assert.equal(ledger.prepare("SELECT count(*) AS n FROM runtime_item_archive WHERE item_number=5").get().n, 1);
    assert.equal(wikiAsked(), true);
  } finally {
    Date.now = realNow;
    ledger.close();
    runtime.close();
    scratch.remove();
  }
});
