import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

test("default launch recovers a pre-options SQLite reservation without launching again", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "agent-one-worker-legacy-")), "legacy.sqlite");
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(readFileSync(new URL("./fixtures/worker-launch-legacy.sql", import.meta.url), "utf8"));
  } finally {
    legacy.close();
  }
  const startCalls: string[][] = [];
  const store = new WorkerLaunchStore(path, { ...binding, workspacePath: "//fixture/share" }, async (args) => {
    if (args[1] === "worker-start") startCalls.push([...args]);
    return { ok: true, result: args[1] === "dispatch-show" ? { dispatch: observed } : native };
  });
  try {
    const recovered = await store.lookup(caller, executionRequest);
    const replay = await store.start(caller, executionRequest);
    assert.deepEqual(startCalls, []);
    assert.equal(recovered.kind, "ok");
    assert.equal(recovered.value.dispatchId, native.dispatchId);
    assert.deepEqual(replay, recovered);
  } finally {
    store.close();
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

test("async start and recovery keep each project's originally authorized Dispatch", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "agent-one-worker-projects-")), "projects.sqlite");
  const firstCaller = { ...caller };
  const otherCaller = { ...caller, projectId: "other" };
  const otherBinding = { ...binding, caller: otherCaller, runId: "run_2", taskId: "task_2" };
  const otherNative = { ...native, runId: otherBinding.runId, taskId: otherBinding.taskId, dispatchId: "ctx2" };
  let offline = true;
  const right = new WorkerLaunchStore(path, otherBinding, async (args) => {
    if (offline) return { ok: false };
    if (args[1] === "dispatch-show") {
      otherCaller.projectId = caller.projectId;
      return { ok: true, result: { dispatch: { ...observed, id: otherNative.dispatchId,
        run_id: otherNative.runId, task_id: otherNative.taskId } } };
    }
    return { ok: true, result: otherNative };
  });
  const left = new WorkerLaunchStore(path, binding, async (args) => {
    if (args[1] === "worker-start") firstCaller.projectId = otherBinding.caller.projectId;
    return { ok: true, result: native };
  });
  try {
    assert.equal((await right.start(otherCaller, executionRequest)).kind, "unknown");
    const first = await left.start(firstCaller, executionRequest);
    assert.ok(first.kind === "ok" && first.value.dispatchId === native.dispatchId);
    offline = false;
    const second = await right.lookup(otherCaller, executionRequest);
    assert.ok(second.kind === "ok" && second.value.dispatchId === otherNative.dispatchId);
    const replay = await left.lookup(caller, executionRequest);
    assert.ok(replay.kind === "ok" && replay.value.dispatchId === native.dispatchId);
  } finally {
    left.close();
    right.close();
  }
});

test("worker-start carries bound model and effort flags and omits them when unbound", async () => {
  const launches: string[][] = [];
  const cli: CallOrca = async (args) => {
    if (args[1] === "worker-start") launches.push([...args]);
    return { ok: true, result: native };
  };
  const bound = new WorkerLaunchStore(":memory:", { ...binding, model: "gpt-6.2-sol", effort: "high" }, cli);
  try {
    assert.equal((await bound.start(caller, executionRequest)).kind, "ok");
  } finally {
    bound.close();
  }
  assert.deepEqual(launches[0], ["orchestration", "worker-start", "--environment", "local",
    "--from", binding.senderHandle, "--run", binding.runId, "--task", binding.taskId,
    "--worktree", `path:${binding.workspacePath}`, "--agent", binding.agent,
    "--model", "gpt-6.2-sol", "--effort", "high", "--timeout-ms", "35000", "--json"]);
  const plain = new WorkerLaunchStore(":memory:", binding, cli);
  try {
    assert.equal((await plain.start(caller, executionRequest)).kind, "ok");
  } finally {
    plain.close();
  }
  assert.deepEqual(launches[1], ["orchestration", "worker-start", "--environment", "local",
    "--from", binding.senderHandle, "--run", binding.runId, "--task", binding.taskId,
    "--worktree", `path:${binding.workspacePath}`, "--agent", binding.agent,
    "--timeout-ms", "35000", "--json"]);
});

test("effort without model is rejected before opening the launch database", () => {
  const path = join(mkdtempSync(join(tmpdir(), "agent-one-worker-effort-")), "effort.sqlite");
  const cli: CallOrca = async () => assert.fail("invalid launch binding called Orca");
  assert.throws(() => {
    const store = new WorkerLaunchStore(path, { ...binding, effort: "low" }, cli);
    store.close();
  }, { name: "TypeError", message: /--effort requires --model/ });
  assert.equal(existsSync(path), false);
});

test("unsafe model or effort values are rejected and bound options join the fingerprint", async () => {
  const cli: CallOrca = async () => ({ ok: true, result: native });
  for (const options of [{ model: "gpt 6.2" }, { effort: "" }, { model: "--json" }, { effort: "high\n" }]) {
    assert.throws(() => new WorkerLaunchStore(":memory:", { ...binding, ...options }, cli), TypeError);
  }
  const path = join(mkdtempSync(join(tmpdir(), "agent-one-worker-options-")), "options.sqlite");
  let launches = 0;
  const counted: CallOrca = async (args) => {
    if (args[1] === "worker-start") launches++;
    return { ok: true, result: native };
  };
  const first = new WorkerLaunchStore(path, { ...binding, model: "gpt-6.2-sol", effort: "high" }, counted);
  try {
    assert.equal((await first.start(caller, executionRequest)).kind, "ok");
  } finally {
    first.close();
  }
  const changed = new WorkerLaunchStore(path, { ...binding, model: "gpt-6.2-sol", effort: "low" }, counted);
  try {
    assert.equal((await changed.start(caller, executionRequest)).kind, "conflict");
    assert.equal(launches, 1);
  } finally {
    changed.close();
  }
});
