import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { caller, executionRequest } from "../../contracts/fixtures/i01.mts";
import type { CallOrca } from "../../packages/orca-adapter/cli.mts";
import { WorkerLaunchStore, type WorkerLaunchBinding } from "../../packages/orca-adapter/worker-launch.mts";

const binding: WorkerLaunchBinding = { caller, profile: executionRequest.profile,
  runId: "run_1", taskId: "task_1", senderHandle: "term_1", workspacePath: resolve("fixture"),
  agent: "codex" };
const native = { dispatchId: "ctx1", taskId: binding.taskId, runId: binding.runId, stage: "settled", state: "succeeded" };
const observed = { id: native.dispatchId, task_id: native.taskId, run_id: native.runId,
  creator_handle: binding.senderHandle, retry_of_dispatch_id: null };

test("a lost start response survives reopening and resolves only the same native dispatch", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "agent-one-worker-launch-")), "worker.sqlite");
  let launches = 0;
  const before = new WorkerLaunchStore(path, binding, async (args) => {
    if (args[1] === "worker-start") {
      launches++;
      assert.equal(args[args.indexOf("--task") + 1], binding.taskId);
    }
    throw new Error("lost response");
  });
  try {
    assert.equal((await before.start(caller, executionRequest)).kind, "unknown");
  } finally {
    before.close();
  }
  const after = new WorkerLaunchStore(path, binding, async (args) => {
    assert.notEqual(args[1], "worker-start");
    return { ok: true, result: args[1] === "dispatch-show" ? { dispatch: observed } : native };
  });
  try {
    const recovered = await after.start(caller, executionRequest);
    assert.ok(recovered.kind === "ok");
    assert.equal(recovered.value.dispatchId, native.dispatchId);
    assert.deepEqual(recovered.value.worker, { state: "settled", outcome: "succeeded" });
    assert.deepEqual(recovered.value.effective, { kind: "unproven" });
    assert.equal(launches, 1);
    assert.equal((await after.start(caller, { ...executionRequest, operationRef: "second" })).kind, "conflict");
    assert.equal((await after.lookup(caller, { ...executionRequest, candidate: { ...executionRequest.candidate, revision: 2 } })).kind, "conflict");
  } finally {
    after.close();
  }
});

test("concurrent calls launch once and inconsistent native evidence stays unresolved", async () => {
  let launches = 0;
  let mode: "foreign" | "retry" | "known" = "foreign";
  const cli: CallOrca = async (args) => {
    if (args[1] === "worker-start") {
      launches++;
      return { ok: false };
    }
    if (args[1] === "worker-show") return { ok: true, result: native };
    return { ok: true, result: { dispatch: { ...observed,
      ...(mode === "foreign" ? { creator_handle: "term_other" } : mode === "retry" ? { retry_of_dispatch_id: "ctx_other" } : {}),
    } } };
  };
  const store = new WorkerLaunchStore(":memory:", binding, cli);
  try {
    assert.equal((await store.start({ ...caller, projectId: "other" }, executionRequest)).kind, "denied");
    const decisions = await Promise.all([store.start(caller, executionRequest), store.start(caller, executionRequest)]);
    assert.deepEqual(decisions.map(({ kind }) => kind), ["unknown", "unknown"]);
    mode = "retry";
    assert.equal((await store.lookup(caller, executionRequest)).kind, "unknown");
    mode = "known";
    assert.equal((await store.lookup(caller, executionRequest)).kind, "ok");
    assert.equal(launches, 1);
  } finally {
    store.close();
  }
});
