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
    librarianId: "wiki",
    origin: "https://example.invalid", report: { runId: "run_test", senderHandle: "term_test" },
  };
  const storage = createFilesystemArchivePort({
    ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path,
  }, "owner");
  let verificationFailure;
  const archive = {
    ...storage,
    lookup: (request) => verificationFailure ?? storage.lookup(request),
  };
  const dependencies = {
    archive, environment: "windows-native",
    publicOriginal(link) {
      const url = new URL(link);
      url.pathname = "/agent-one-i02" + url.pathname;
      return url.href;
    },
    callOrca: async () => assert.fail("Search does not call Orca"),
  };
  const search = { libraryId: "library", text: "보관한 본문" };
  const source = {
    goalId: "goal", revision: 1, objective: "Verify search", requiredTestIds: ["bytes"],
    files: [
      { path: "보고서.txt", base64: Buffer.from("이것은 보관한 본문입니다.").toString("base64") },
      { path: "별첨.dat", base64: Buffer.from([0, 1, 2]).toString("base64") },
    ],
  };
  let runtime = openRuntime(config, scratch.path, dependencies);
  try {
    const { links } = await runtime.execute("producer", "submit", source);
    runtime.close();
    runtime = openRuntime(config, scratch.path, dependencies);
    const result = await runtime.execute("producer", "search", search);
    assert.equal(result.complete, true);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].title, "보고서.txt");
    assert.equal(new URL(result.results[0].url).pathname, "/agent-one-i02/original");
    assert.equal(result.results[0].url, links.find((link) => new URL(link).searchParams.get("file") === "보고서.txt"));
    assert.equal((await runtime.execute("producer", "search", { ...search, text: "별첨" })).results[0].title, "별첨.dat");
    assert.deepEqual(await runtime.execute("producer", "search", { ...search, libraryId: "other" }), { complete: false, results: [] });
    await assert.rejects(runtime.execute("evaluator", "search", search));

    const filenameSearch = { ...search, text: source.files[0].path };
    for (const state of ["unknown", "denied", "conflict", "pending"]) {
      verificationFailure = { state, reason: "private fixture details", requestRef: "private-fixture-reference" };
      assert.deepEqual(await runtime.execute("librarian", "search", filenameSearch), {
        complete: false, results: [], archiveVerificationFailures: [state],
      });
      assert.deepEqual(await runtime.execute("librarian", "search", { ...filenameSearch, libraryId: "other" }), {
        complete: false, results: [],
      });
    }
    verificationFailure = { state: "verified", receipt: { receiptRef: "different-receipt" } };
    assert.deepEqual(await runtime.execute("librarian", "search", filenameSearch), {
      complete: false, results: [], archiveVerificationFailures: ["receipt_mismatch"],
    });
    verificationFailure = undefined;
    assert.equal((await runtime.execute("librarian", "search", filenameSearch)).complete, true);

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

    const resubmitted = await runtime.execute("producer", "submit", source);
    assert.deepEqual(resubmitted.links, links);
    assert.deepEqual(await runtime.execute("producer", "search", search), result);
    assert.equal(runtime.revoke("goal", 1), 1);
    assert.deepEqual(await runtime.execute("producer", "search", search), { complete: true, results: [] });
  } finally {
    runtime.close();
    scratch.remove();
  }
});

test("the persisted archive event indexes only after verified replay", async () => {
  const scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-search-replay-"));
  const config = {
    ownerId: "owner", projectId: "project", libraryId: "library", producerId: "secretary", evaluatorId: "ot",
    origin: "https://example.invalid", report: { runId: "run_test", senderHandle: "term_test" },
  };
  const storage = createFilesystemArchivePort({
    ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path,
  }, "owner");
  let available = false;
  let captures = 0;
  const archive = {
    ...storage,
    capture(request, files) {
      if (!available) return { state: "unknown", requestRef: request.requestRef };
      captures++;
      return storage.capture(request, files);
    },
  };
  const dependencies = { archive, environment: "windows-native", callOrca: async () => assert.fail("Unexpected Orca call") };
  const candidate = { goalId: "goal:replay", revision: 1 };
  const search = { libraryId: "library", text: "재시작 뒤 색인" };
  let runtime = openRuntime(config, scratch.path, dependencies);
  try {
    const initial = await runtime.execute("producer", "submit", {
      ...candidate, objective: "Verify replay search", requiredTestIds: ["bytes"],
      files: [{ path: "원문.txt", base64: Buffer.from(search.text).toString("base64") }],
    });
    assert.equal(initial.state, "unknown");
    assert.deepEqual(await runtime.execute("producer", "search", search), { complete: true, results: [] });
    runtime.close();
    runtime = openRuntime(config, scratch.path, dependencies);
    available = true;
    const verified = await runtime.execute("producer", "replay_archive", candidate);
    assert.equal(verified.state, "archived");
    assert.equal(verified.eventId, initial.eventId);
    assert.deepEqual(await runtime.execute("producer", "replay_archive", candidate), verified);
    assert.equal(captures, 1);
    const found = await runtime.execute("producer", "search", search);
    assert.equal(found.complete, true);
    assert.deepEqual(found.results.map(({ url }) => url), verified.links);
    assert.equal(runtime.revoke(candidate.goalId, candidate.revision), 1);
    assert.deepEqual(await runtime.execute("producer", "search", search), { complete: true, results: [] });
    const db = new DatabaseSync(join(scratch.path, "runtime.sqlite"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS amount FROM runtime_search_text").get().amount, 0);
    } finally {
      db.close();
    }
  } finally {
    runtime.close();
    scratch.remove();
  }
});
