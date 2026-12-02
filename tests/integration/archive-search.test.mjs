// 운영 원장에서 기존 판본의 검색과 권한 철회를 검증한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

test("operational search uses the persisted, authorized archive across launches", async () => {
  const scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-search-"));
  const config = {
    ownerId: "owner", projectId: "project", libraryId: "library", producerId: "secretary", evaluatorId: "ot",
    origin: "https://example.invalid", report: { runId: "run_test", senderHandle: "term_test" },
  };
  const archive = createFilesystemArchivePort({
    ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path,
  }, "owner");
  const dependencies = { archive, environment: "windows-native", callOrca: async () => assert.fail("Search does not call Orca") };
  const search = { libraryId: "library", text: "보관한 본문" };
  let runtime = openRuntime(config, scratch.path, dependencies);
  try {
    const { links } = await runtime.execute("producer", "submit", {
      goalId: "goal", revision: 1, objective: "Verify search", requiredTestIds: ["bytes"],
      files: [
        { path: "보고서.txt", base64: Buffer.from("이것은 보관한 본문입니다.").toString("base64") },
        { path: "별첨.dat", base64: Buffer.from([0, 1, 2]).toString("base64") },
      ],
    });
    runtime.close();
    runtime = openRuntime(config, scratch.path, dependencies);
    const result = await runtime.execute("producer", "search", search);
    assert.equal(result.complete, true);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].title, "보고서.txt");
    assert.equal(result.results[0].url, links.find((link) => new URL(link).searchParams.get("file") === "보고서.txt"));
    assert.equal((await runtime.execute("producer", "search", { ...search, text: "별첨" })).results[0].title, "별첨.dat");
    assert.deepEqual(await runtime.execute("producer", "search", { ...search, libraryId: "other" }), { complete: false, results: [] });
    await assert.rejects(runtime.execute("evaluator", "search", search));

    const anotherProject = openRuntime({ ...config, projectId: "other" }, scratch.path, dependencies);
    try {
      assert.deepEqual(await anotherProject.execute("producer", "search", search), { complete: true, results: [] });
    } finally {
      anotherProject.close();
    }
    const legacy = new DatabaseSync(join(scratch.path, "runtime.sqlite"));
    try {
      legacy.exec("DELETE FROM runtime_search_text");
    } finally {
      legacy.close();
    }
    const legacyResult = await runtime.execute("producer", "search", { ...search, text: "보고서" });
    assert.equal(legacyResult.complete, false);
    assert.equal(legacyResult.results[0].url, result.results[0].url);
    assert.deepEqual(await runtime.execute("producer", "search", search), { complete: false, results: [] });

    assert.equal(runtime.revoke("goal", 1), 1);
    assert.deepEqual(await runtime.execute("producer", "search", search), { complete: true, results: [] });
  } finally {
    runtime.close();
    scratch.remove();
  }
});
