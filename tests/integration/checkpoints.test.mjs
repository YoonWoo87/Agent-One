// 전문 도서관 권한과 최종 제출 전 업무 체크포인트 보관을 검증한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

const config = {
  ownerId: "owner", projectId: "project", libraryId: "library", producerId: "secretary", evaluatorId: "ot",
  librarianId: "wiki", checkpointCapture: true, origin: "https://example.invalid",
  report: { runId: "run_test", senderHandle: "term_test" },
};
const file = (path, text) => ({ path, base64: Buffer.from(text).toString("base64") });
const milestone = { goalId: "goal", revision: 1, kind: "decision", checkpointId: "decision-1" };

test("checkpoint originals survive NAS interruption before a final candidate exists", async () => {
  const scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-checkpoints-"));
  const storage = createFilesystemArchivePort({
    ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path,
  }, "owner");
  let offline = true;
  let writes = 0;
  const archive = {
    ...storage,
    capture(request, files) {
      if (offline) return { state: "unknown", requestRef: request.requestRef };
      writes++;
      return storage.capture(request, files);
    },
  };
  const deps = { archive, environment: "windows-native", callOrca: async () => assert.fail("No Orca call expected") };
  let runtime = openRuntime(config, scratch.path, deps);
  try {
    const files = [file("결정.md", "승인된 결정 원문")];
    const held = await runtime.execute("producer", "checkpoint", { ...milestone, files });
    assert.equal(held.state, "held");
    assert.deepEqual(await runtime.execute("librarian", "search", { libraryId: "library", text: "승인된 결정" }), {
      complete: true, results: [],
    });
    await assert.rejects(runtime.execute("producer", "checkpoint", { ...milestone, files: [file("결정.md", "변경")] }), /different files/);
    await assert.rejects(runtime.execute("librarian", "checkpoint", { ...milestone, files }), /read-only/);
    await assert.rejects(runtime.execute("producer", "finish", { ...milestone }), /No available edition/);
    runtime.close();
    runtime = openRuntime(config, scratch.path, deps);
    offline = false;
    const verified = await runtime.execute("producer", "replay_checkpoint", milestone);
    assert.equal(verified.state, "archived");
    assert.equal(verified.sourceId, held.sourceId);
    assert.deepEqual(await runtime.execute("producer", "replay_checkpoint", milestone), verified);
    assert.equal(writes, 1);
    const interim = await runtime.execute("producer", "checkpoint", {
      ...milestone, kind: "interim", checkpointId: "mid-1", files: [file("중간안.md", "승인된 결정에 따른 중간판")],
    });
    assert.equal(interim.state, "archived");
    const query = { libraryId: "library", text: "승인된 결정" };
    const results = await runtime.execute("librarian", "search", query);
    assert.equal(results.complete, true);
    assert.deepEqual(results.results.map((entry) => entry.checkpoint.kind).sort(), ["decision", "interim"]);
    assert.deepEqual(await runtime.execute("producer", "search", query), results);
    assert.deepEqual(await runtime.execute("librarian", "search", { ...query, libraryId: "other" }), {
      complete: false, results: [],
    });
    const expected = results.results.find((entry) => entry.checkpoint.kind === "decision");
    const locator = { libraryId: "library", ...expected.source };
    assert.deepEqual(await runtime.execute("librarian", "read_original", locator), {
      state: "available", text: "승인된 결정 원문", url: expected.url,
    });
    await assert.rejects(runtime.execute("librarian", "read_original", { ...locator, libraryId: "other" }), /No authorized/);
    await assert.rejects(runtime.execute("librarian", "read_original", { ...locator, manifestSha256: "0".repeat(64) }), /No authorized/);
    const viewer = runtime.viewer(async () => ({ ownerId: "owner", projectId: "project", principalId: "secretary" }));
    assert.equal(await (await viewer(new Request(expected.url))).text(), "승인된 결정 원문");
    const other = openRuntime({ ...config, projectId: "other" }, scratch.path, deps);
    try {
      await assert.rejects(other.execute("librarian", "read_original", locator), /No authorized/);
    } finally { other.close(); }
    assert.equal(runtime.revoke("goal", 1), 2);
    assert.deepEqual(await runtime.execute("librarian", "search", query), { complete: true, results: [] });
    await assert.rejects(runtime.execute("librarian", "read_original", locator), /No authorized/);
    await assert.rejects(runtime.execute("producer", "replay_checkpoint", milestone), /No authorized/);
    await assert.rejects(runtime.execute("producer", "checkpoint", { ...milestone, checkpointId: "new", files }), /revoked/);
    assert.equal((await viewer(new Request(expected.url))).status, 404);
  } finally {
    runtime.close();
    scratch.remove();
  }
});

test("a finished managed test creates only an approved summary and keeps the verdict separate", async () => {
  const scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-test-checkpoint-"));
  const archive = createFilesystemArchivePort({
    ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path,
  }, "owner");
  const deps = { archive, environment: "windows-native", callOrca: async () => assert.fail("No Orca call expected") };
  const runtime = openRuntime(config, scratch.path, deps);
  try {
    const submitted = await runtime.execute("producer", "submit", {
      goalId: "managed", revision: 1, objective: "Managed candidate", requiredTestIds: ["test"],
      files: [file("원본.txt", "정확한 판본")],
    });
    const evidence = {
      ...submitted.candidate, id: "ev-1", testId: "test", verdict: "FAIL",
      expected: "local-only-expected", observed: "local-only-observed", sourceRef: "local-only-ref",
    };
    const recorded = await runtime.execute("producer", "evidence", evidence);
    assert.equal(recorded.state, "recorded");
    assert.equal(recorded.checkpoint.kind, "test_finished");
    assert.equal(recorded.checkpoint.state, "archived");
    assert.deepEqual(await runtime.execute("producer", "evidence", evidence), recorded);
    const found = await runtime.execute("librarian", "search", { libraryId: "library", text: "test_finished" });
    assert.equal(found.results.length, 1);
    const summary = await runtime.execute("librarian", "read_original", { libraryId: "library", ...found.results[0].source });
    assert.deepEqual(JSON.parse(summary.text), {
      testId: "test", verdict: "FAIL", candidateSha256: submitted.candidate.candidateSha256,
    });
    assert.equal(runtime.revoke("managed", 1), 2);
  } finally {
    runtime.close();
    scratch.remove();
  }
});

test("librarian MCP advertises read-only originals and its wiki tools, never checkpoints", () => {
  const moduleUrl = new URL("../../packages/runtime/mcp.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval",
    `import { serveTools } from ${JSON.stringify(moduleUrl)}; await serveTools({ hasLibrarian: true }, "librarian");`], {
    input: '{"id":2,"method":"tools/list"}\n{"id":3,"method":"tools/call","params":{"name":"checkpoint"}}\n',
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  const [listing, refused] = child.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(listing.result.tools.map((tool) => tool.name), ["search", "read_original", "wiki_list", "wiki_read", "wiki_write"]);
  assert.equal(refused.error.code, -32601);
});
