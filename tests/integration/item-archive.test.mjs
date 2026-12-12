// 비서가 닫은 Item의 도서관 보관과 중간 보관 기본 켜짐을 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { renderClosedItem } from "../../packages/runtime/item-archive.mjs";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

const secretary = "bot-secretary";
const config = {
  ownerId: "owner", projectId: "project", libraryId: "library", producerId: "secretary", evaluatorId: "ot",
  librarianId: "wiki", origin: "https://example.invalid", report: { runId: "run_test", senderHandle: "term_test" },
};
const profiled = (directory, extra = {}) => {
  const skill = join(directory, "skill.md");
  writeFileSync(skill, "Synthetic secretary workflow");
  return { ...config, ...extra, roleProfiles: [{ ownerId: "owner", roleId: "secretary", botId: secretary, provider: "codex", model: "fixture",
    effort: "fixture", displayName: "비서", memoryRef: "fixture", permissionRef: "fixture", projectRevision: "fixture",
    skills: { orchestration: { path: skill, sha256: sha256(Buffer.from("Synthetic secretary workflow")) } } }] };
};
const owner = { botId: secretary, name: "비서" };
const closed = (number, version, extra = {}) => ({
  uid: `item-uid-${number}`, number, version, status: "done", owner, assignee: { kind: "bot", ...owner },
  title: `할 일 ${number}`, description: "여행 일정 저장 오류를 고친다.", doneMeans: "다시 열어도 일정이 남는다",
  chat: { id: "chat-1", title: "여행" }, links: [{ kind: "pr", ref: "owner/repo#7" }], closeNote: null,
  createdAt: 1797000000000, closedAt: 1797000600000, ...extra,
});
const events = (number) => [
  { id: "e1", kind: "made", actor: { kind: "bot", botId: secretary }, data: { title: `할 일 ${number}` }, at: 1797000000000 },
  { id: "e2", kind: "commented", actor: { kind: "bot", botId: secretary }, data: { text: "원인은 저장 전에 화면을 닫은 것이다." }, at: 1797000300000 },
  { id: "e3", kind: "status", actor: { kind: "user" }, data: { status: "done" }, at: 1797000600000 },
];

function fakeOrca(items) {
  const calls = [];
  const call = async (args) => {
    calls.push(args.join(" "));
    // 막힌 Item 확인처럼 다른 상태를 읽는 호출은 이 시험의 대상이 아니다.
    if (args[0] === "bot" && args[2] === "list" && args[6] !== "done") return { ok: false };
    if (args[0] === "bot" && args[2] === "list") {
      assert.deepEqual(args.slice(3, 7), ["--bot", secretary, "--status", "done"]);
      return { ok: true, result: { botId: secretary, items: items.map(({ item }) => item), nextCursor: null } };
    }
    if (args[0] === "bot" && args[2] === "show") {
      const found = items.find(({ item }) => String(item.number) === args[3]);
      // 기록은 두 쪽으로 나눠 돌려준다.
      const after = args.includes("--after");
      return { ok: true, result: { item: found.item, events: after ? found.events.slice(2) : found.events.slice(0, 2),
        nextCursor: after ? null : "e2" } };
    }
    return { ok: false };
  };
  return { call, calls };
}

test("closed secretary Items are archived once per version and found by library search", async () => {
  const scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-item-archive-"));
  const storage = createFilesystemArchivePort({ ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path }, "owner");
  let offline = true;
  const archive = { ...storage, capture: (request, files) => offline ? { state: "unknown", requestRef: request.requestRef } : storage.capture(request, files) };
  const items = [{ item: closed(5, 3), events: events(5) }];
  const orca = fakeOrca(items);
  let now = 1797001000000;
  const realNow = Date.now;
  Date.now = () => now;
  const runtime = openRuntime(profiled(scratch.path), scratch.path, { archive, environment: "windows-native", callOrca: orca.call, updatePending: () => false });
  try {
    assert.equal(runtime.checkpointCapture, true);
    await runtime.reconcileWakes();
    const query = { libraryId: "library", text: "저장 전에 화면" };
    assert.deepEqual((await runtime.execute("producer", "search", query)).results, []);
    // NAS가 돌아오면 같은 바이트로 이어서 보관한다.
    offline = false;
    now += 11 * 60_000;
    await runtime.reconcileWakes();
    const found = (await runtime.execute("producer", "search", query)).results;
    assert.equal(found.length, 1);
    assert.equal(found[0].checkpoint.kind, "item_closed");
    assert.equal(found[0].source.file, "item-5.md");
    const original = await runtime.execute("librarian", "read_original", { libraryId: "library", ...found[0].source });
    assert.match(original.text, /^# Item 5 · 할 일 5/u);
    assert.match(original.text, /완료 기준: 다시 열어도 일정이 남는다/u);
    assert.match(original.text, /소유자 · status\n\n상태: done/u);
    // 이미 보관한 판본은 다시 읽지 않는다.
    const shows = orca.calls.filter((entry) => entry.includes(" show ")).length;
    now += 11 * 60_000;
    await runtime.reconcileWakes();
    assert.equal(orca.calls.filter((entry) => entry.includes(" show ")).length, shows);
    // 닫힌 뒤 메모가 더해져 판본이 오르면 새 판본을 보관한다.
    items[0].item = closed(5, 4, { closeNote: "운영 확인 완료" });
    now += 11 * 60_000;
    await runtime.reconcileWakes();
    const again = (await runtime.execute("producer", "search", { libraryId: "library", text: "운영 확인 완료" })).results;
    assert.equal(again.length, 1);
  } finally {
    Date.now = realNow;
    runtime.close();
  }
});

test("owners can turn library checkpoints off and Items stay unarchived", async () => {
  const scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-item-archive-off-"));
  const archive = createFilesystemArchivePort({ ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path }, "owner");
  const orca = fakeOrca([{ item: closed(6, 2), events: events(6) }]);
  const runtime = openRuntime(profiled(scratch.path, { checkpointCapture: false }), scratch.path,
    { archive, environment: "windows-native", callOrca: orca.call, updatePending: () => false });
  try {
    assert.equal(runtime.checkpointCapture, false);
    await runtime.reconcileWakes();
    assert.equal(orca.calls.filter((entry) => entry.includes("--status done")).length, 0);
    await assert.rejects(runtime.execute("producer", "checkpoint",
      { goalId: "goal", revision: 1, kind: "decision", checkpointId: "d1", files: [{ path: "a.md", base64: "YQ==" }] }));
  } finally { runtime.close(); }
});

test("closed Item records keep recent history within the size limit and are byte-stable", () => {
  const long = Array.from({ length: 300 }, (_, index) => ({
    id: "e" + index, kind: "commented", actor: { kind: "bot", botId: secretary }, data: { text: "기록 ".repeat(1000) + index }, at: 1797000000000 + index,
  }));
  const text = renderClosedItem(closed(7, 9), long);
  assert.ok(Buffer.byteLength(text) <= 900 * 1024);
  assert.match(text, /앞선 기록 \d+건은 크기 제한으로 생략/u);
  assert.match(text, /299$/mu);
  assert.equal(renderClosedItem(closed(7, 9), long), text);
});

test("closed Item header fields are bounded so the whole file stays within the size limit", () => {
  const huge = "가".repeat(400_000);
  const item = closed(8, 2, { title: huge, description: huge, doneMeans: huge, closeNote: huge, chat: { id: "c", title: huge },
    links: Array.from({ length: 500 }, (_, index) => ({ kind: "pr", ref: huge + index })) });
  const text = renderClosedItem(item, events(8));
  assert.ok(Buffer.byteLength(text) <= 900 * 1024);
  assert.match(text, /외 480건/u);
  assert.match(text, /소유자 · status/u);
});

test("one unarchivable Item is skipped and recorded while later Items keep being archived", async () => {
  const scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-item-archive-poison-"));
  const storage = createFilesystemArchivePort({ ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path }, "owner");
  const attempts = { poison: 0 };
  const archive = { ...storage, capture: (request, files) => {
    // 한 Item의 파일만 계속 예외를 낸다. NAS 중단(held 반환)과 다른 Item 고유의 실패다.
    if (request.manifest.files.some(({ path }) => path === "item-1.md")) { attempts.poison++; throw new Error("Invalid checkpoint file"); }
    return storage.capture(request, files);
  } };
  const items = [1, 2, 3, 4, 5].map((number) => ({ item: closed(number, 1), events: events(number) }));
  // Item 9는 기록이 끝없이 이어져 끝까지 읽을 수 없다.
  const endless = { item: closed(9, 1), events: events(9) };
  items.splice(1, 0, endless);
  const orca = fakeOrca(items);
  const base = orca.call;
  const call = async (args) => {
    if (args[2] === "show" && args[3] === "9") {
      orca.calls.push(args.join(" "));
      return { ok: true, result: { item: endless.item, events: events(9), nextCursor: "c" + orca.calls.length } };
    }
    return base(args);
  };
  let now = 1797001000000;
  const realNow = Date.now;
  Date.now = () => now;
  const runtime = openRuntime(profiled(scratch.path), scratch.path, { archive, environment: "windows-native", callOrca: call, updatePending: () => false });
  try {
    const found = async (number) => (await runtime.execute("producer", "search", { libraryId: "library", text: `할 일 ${number}` })).results
      .some((result) => result.source.file === `item-${number}.md`);
    // 첫 확인: Item 1은 예외, Item 9는 영구 실패로 기록하고 다음 Item(2)까지 보관한다.
    await runtime.reconcileWakes();
    assert.equal(await found(2), true);
    assert.equal(await found(1), false);
    for (let round = 0; round < 5; round++) { now += 11 * 60_000; await runtime.reconcileWakes(); }
    for (const number of [2, 3, 4, 5]) assert.equal(await found(number), true, `Item ${number} archived`);
    assert.equal(await found(1), false);
    assert.equal(await found(9), false);
    // 반복 실패한 Item은 판본이 바뀔 때까지 더 읽지도 시도하지도 않는다.
    assert.equal(attempts.poison, 3);
    const shows = orca.calls.filter((entry) => entry.includes(" show 9")).length;
    now += 11 * 60_000;
    await runtime.reconcileWakes();
    assert.equal(orca.calls.filter((entry) => entry.includes(" show 9")).length, shows);
  } finally {
    Date.now = realNow;
    runtime.close();
  }
});
