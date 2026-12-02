import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acceptanceInput, caller } from "../../contracts/fixtures/i01.mts";
import { CoreConflict, CoreDenied, GoalLedger, type CoreActor } from "../../packages/core/goal-ledger.mts";
import { lookupOrcaRequest, type CallOrca } from "../../packages/orca-adapter/cli.mts";
import { recoverReportMail, type ReportRoute } from "../../packages/orca-adapter/report-mail.mts";
import { lookupKnownWorker } from "../../packages/orca-adapter/worker-status.mts";

const { candidate, goal, evidence, ot } = acceptanceInput;
const actor: CoreActor = { ...caller, permissions: ["manage", "produce", "accept", "read"] };
const evaluator: CoreActor = { ...caller, principalId: ot.evaluatorId, permissions: ["evaluate"] };
const route: ReportRoute = { ownerId: caller.ownerId, projectId: caller.projectId,
  runId: "run_synthetic", senderHandle: "term_synthetic" };

async function prepare(ledger: GoalLedger) {
  ledger.recordGoal(actor, { ...goal, archiveRequired: false }, 0);
  ledger.recordCandidate(actor, candidate, evidence[0].environment);
  ledger.recordEvidence(actor, evidence[0]);
  ledger.recordEvidence(evaluator, evidence[1]);
  ledger.recordOt(evaluator, ot);
  ledger.recordDefectReview(actor, candidate, 0);
  assert.equal((await ledger.evaluate(actor, candidate)).state, "accepted");
}

test("lost response and process restart only look up the original mailbox delivery", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "agent-one-orca-mail-")), "outbox.sqlite");
  const before = new GoalLedger(path);
  let delivered: { subject: string; body: string } | undefined;
  let sends = 0;
  let online = false;
  const cli: CallOrca = async (args, bytes) => {
    if (args[1] === "send") {
      sends++;
      assert.equal(args[args.indexOf("--to") + 1], "run:run_synthetic");
      assert.ok(bytes);
      delivered = { subject: args[args.indexOf("--subject") + 1], body: new TextDecoder().decode(bytes) };
      throw new Error("response lost after write");
    }
    assert.equal(args[1], "inbox");
    const messages = online && delivered
      ? [{ ...delivered, id: "msg_real1", type: "status", to_handle: "run:run_synthetic",
        from_handle: "term_synthetic", run_id: "run_synthetic" }]
      : [];
    return { ok: true, result: { messages } };
  };

  try {
    await prepare(before);
    const first = await recoverReportMail(before, actor, candidate, route, cli);
    assert.equal(first.delivery, "unknown");
    assert.equal(sends, 1);
  } finally {
    before.close();
  }

  const after = new GoalLedger(path);
  try {
    await assert.rejects(recoverReportMail(after, actor, candidate, { ...route, runId: "run_other" }, cli), CoreConflict);
    online = true;
    const verified = await recoverReportMail(after, actor, candidate, route, cli);
    assert.equal(verified.delivery, "verified");
    assert.equal(sends, 1);
    assert.deepEqual(await recoverReportMail(after, actor, candidate, route, async () => {
      assert.fail("A verified report should not access Orca");
    }), verified);
  } finally {
    after.close();
  }
});

test("concurrent attempts send once and changed or ambiguous history cannot verify delivery", async () => {
  const ledger = new GoalLedger(":memory:");
  try {
    await prepare(ledger);
    await assert.rejects(recoverReportMail(ledger, actor, candidate, { ...route, projectId: "other" }, async () => {
      assert.fail("Unauthorized route must not access Orca");
    }), CoreDenied);
    let sends = 0;
    let mail = { subject: "", body: "" };
    let mode: "wrong-body" | "duplicate" | "valid" = "wrong-body";
    const cli: CallOrca = async (args, bytes) => {
      if (args[1] === "send") {
        assert.ok(bytes);
        sends++;
        mail = { subject: args[args.indexOf("--subject") + 1], body: new TextDecoder().decode(bytes) };
        return { ok: true, result: { messageId: "msg_fake" } };
      }
      const entry = { ...mail, id: "msg_accepted", type: "status", to_handle: "run:run_synthetic",
        from_handle: "term_synthetic", run_id: "run_synthetic" };
      const messages = mode === "wrong-body" ? [{ ...entry, body: "different" }]
        : mode === "duplicate" ? [entry, { ...entry, id: "msg_duplicate" }] : [entry];
      return { ok: true, result: { messages } };
    };
    const states = await Promise.all([recoverReportMail(ledger, actor, candidate, route, cli),
      recoverReportMail(ledger, actor, candidate, route, cli)]);
    assert.deepEqual(states.map(({ delivery }) => delivery), ["unknown", "unknown"]);
    mode = "duplicate";
    assert.equal((await recoverReportMail(ledger, actor, candidate, route, cli)).delivery, "unknown");
    mode = "valid";
    assert.equal((await recoverReportMail(ledger, actor, candidate, route, cli)).delivery, "verified");
    assert.equal(sends, 1);
  } finally {
    ledger.close();
  }
});

test("an absent or malformed Orca request is unknown and never authorizes a resend", async () => {
  for (const native of ["completed", "pending", "absent", "undocumented"]) {
    const state = await lookupOrcaRequest(async (args) => {
      assert.deepEqual(args, ["orchestration", "request-show", "--environment", "local", "--request", "req_original", "--json"]);
      return { ok: true, result: { state: native } };
    }, "req_original");
    assert.equal(state, native === "completed" || native === "pending" ? native : "unknown");
  }
});

test("worker lookup requires the same Run, Task and Dispatch and leaves quality outside worker status", async () => {
  const receipt = { runId: "run_1", taskId: "task_1", dispatchId: "ctx_1", operationRef: "operation_1",
    effective: { kind: "unproven" }, worker: { state: "active" } } as const;
  const native = { dispatchId: receipt.dispatchId, taskId: receipt.taskId, runId: receipt.runId,
    state: "succeeded", stage: "settled" };
  const found = await lookupKnownWorker(async (args) => {
    assert.equal(args[1], "worker-show");
    return { ok: true, result: native };
  }, receipt);
  assert.ok(found.kind === "ok");
  assert.deepEqual(found.value.worker, { state: "settled", outcome: "succeeded" });
  const differentTask = await lookupKnownWorker(async () => ({ ok: true, result: { ...native, taskId: "task_other" } }), receipt);
  assert.ok(differentTask.kind === "unknown");
  assert.equal(differentTask.operationRef, receipt.operationRef);
});
