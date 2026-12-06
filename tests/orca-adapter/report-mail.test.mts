import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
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

async function prepare(ledger: GoalLedger, originals?: readonly string[]) {
  ledger.recordGoal(actor, { ...goal, archiveRequired: false }, 0);
  ledger.recordCandidate(actor, candidate, evidence[0].environment);
  ledger.recordEvidence(actor, evidence[0]);
  ledger.recordEvidence(evaluator, evidence[1]);
  ledger.recordOt(evaluator, ot);
  ledger.recordDefectReview(actor, candidate, 0);
  assert.equal((await ledger.evaluate(actor, candidate, undefined, originals)).state, "accepted");
}

test("a reserved legacy fallback containing raw originals is verified without another send", async () => {
  const ledger = new GoalLedger(":memory:");
  try {
    await prepare(ledger, ["https://example.invalid/original?file=portfolio-demo.png"]);
    const target = "run:" + route.runId;
    const reservation = ledger.claimReport(actor, candidate, JSON.stringify([target, route.senderHandle]));
    assert.equal(reservation.action, "send");
    const legacy = { id: "msg_legacy", type: "status", subject: `Agent-One ${reservation.operationRef}`,
      body: new TextDecoder().decode(reservation.bytes), to_handle: target, from_handle: route.senderHandle,
      run_id: route.runId };
    let messages = [{ ...legacy, body: legacy.body.replace("portfolio-demo.png", "other.png") }];
    const cli: CallOrca = async (args) => {
      assert.equal(args[1], "inbox");
      return { ok: true, result: { messages } };
    };
    assert.equal((await recoverReportMail(ledger, actor, candidate, route, cli)).delivery, "unknown");
    messages = [legacy];
    const report = await recoverReportMail(ledger, actor, candidate, route, cli);
    assert.equal(report.delivery, "verified");
    assert.equal(report.receiptRef, legacy.id);
    assert.equal(report.reportSha256, reservation.report.reportSha256);
    assert.deepEqual(await recoverReportMail(ledger, actor, candidate, route, async () => {
      assert.fail("A verified fallback should not read or send mail");
    }), report);
  } finally {
    ledger.close();
  }
});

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

test("a killed publisher recovers its stored report without sending again on Mac", {
  skip: process.platform !== "darwin",
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-one-orca-mail-crash-"));
  const database = join(directory, "outbox.sqlite");
  const mailbox = join(directory, "mailbox.json");
  const ledger = new GoalLedger(database);
  try {
    await prepare(ledger);
  } finally {
    ledger.close();
  }

  const publisher = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { writeFileSync } from "node:fs";
    import { GoalLedger } from ${JSON.stringify(new URL("../../packages/core/goal-ledger.mts", import.meta.url).href)};
    import { recoverReportMail } from ${JSON.stringify(new URL("../../packages/orca-adapter/report-mail.mts", import.meta.url).href)};
    const [database, mailbox] = process.argv.slice(1);
    await recoverReportMail(new GoalLedger(database), ${JSON.stringify(actor)}, ${JSON.stringify(candidate)},
      ${JSON.stringify(route)}, async (args, bytes) => {
        if (args[1] !== "send" || !bytes) throw new Error("Expected the first send");
        writeFileSync(mailbox, JSON.stringify({ id: "msg_crash", type: "status",
          subject: args[args.indexOf("--subject") + 1], body: new TextDecoder().decode(bytes),
          to_handle: args[args.indexOf("--to") + 1], from_handle: args[args.indexOf("--from") + 1],
          run_id: ${JSON.stringify(route.runId)} }), { flag: "wx" });
        process.kill(process.pid, "SIGKILL");
      });
  `, database, mailbox], { encoding: "utf8", timeout: 10000 });
  assert.ifError(publisher.error);
  assert.equal(publisher.signal, "SIGKILL", publisher.stderr);

  const stored: unknown = JSON.parse(readFileSync(mailbox, "utf8"));
  const recovered = new GoalLedger(database);
  const calls: string[] = [];
  try {
    const report = await recoverReportMail(recovered, actor, candidate, route, async (args) => {
      calls.push(args[1]);
      return { ok: true, result: { messages: [stored] } };
    });
    assert.ok(report.delivery === "verified");
    assert.equal(report.receiptRef, "msg_crash");
    assert.deepEqual(calls, ["inbox"]);
  } finally {
    recovered.close();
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
