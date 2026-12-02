import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acceptanceInput, caller, executionRequest, fixtureExecution } from "../../contracts/fixtures/i01.mts";
import { originals, request, syntheticSink } from "../../contracts/fixtures/archive.mts";
import { buildArchiveManifest, sha256 } from "../../contracts/archive-v1.mts";
import { GoalLedger } from "../../packages/core/goal-ledger.mts";
import { ExperienceLedger } from "../../packages/core/experience-ledger.mts";
import { recoverReportMail } from "../../packages/orca-adapter/report-mail.mts";
import { localOrca, result } from "../../packages/orca-adapter/cli.mts";
import { lookupKnownWorker } from "../../packages/orca-adapter/worker-status.mts";

const library = new URL("../../packages/library/filesystem-archive.mts", import.meta.url);
const profiles = new URL("../../packages/profile-binding/profile-ports.mts", import.meta.url);

test("I01 synthetic assembly connects Core, Windows library and profiles through verified evidence", {
  skip: !existsSync(library) || !existsSync(profiles) ? "assemble the pinned Mac and Windows candidates" : false,
}, async () => {
  const { createFilesystemArchivePort } = await import(library.href);
  const { createProfilePorts } = await import(profiles.href);
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "agent-one-i01-"));
  const database = join(root, "ledger.sqlite");
  const goals = new GoalLedger(database);
  let experience = new ExperienceLedger(database, goals);
  const { goal, ot } = acceptanceInput;
  let { candidate, evidence } = acceptanceInput;
  let archiveRequest = request;
  let archiveOriginals = originals;
  // Opt-in configuration refers only to the operator's approved test Run and local fixtures.
  const native = process.env.AGENT_ONE_I01_NATIVE ? JSON.parse(readFileSync(process.env.AGENT_ONE_I01_NATIVE, "utf8")) : undefined;
  const cli = native && localOrca(native.executable);
  const verifiedOt = { ...ot };
  const actor = { ...caller, permissions: ["manage", "produce", "accept", "read"] };
  const evaluator = { ...caller, principalId: ot.evaluatorId, permissions: ["evaluate"] };
  const identity = executionRequest.profile;

  try {
    if (native) {
      const bytes = readFileSync(native.input);
      const digest = sha256(bytes);
      const settled = await lookupKnownWorker(cli, native.worker);
      assert.ok(settled.kind === "ok" && settled.value.worker.state === "settled"
        && settled.value.worker.outcome === "succeeded");
      const trace = result(await cli(["orchestration", "worker-read", "--environment", "local", "--dispatch",
        native.worker.dispatchId, "--limit", "25", "--full", "--json"]));
      assert.equal(trace?.dispatchId, native.worker.dispatchId);
      const reported = trace?.transcript?.messages.filter(({ role }) => role === "assistant")
        .flatMap(({ blocks }) => blocks).some(({ type, text }) => type === "text" && text.includes(digest));
      assert.equal(reported, true);
      candidate = { ...candidate, candidateSha256: digest };
      evidence = evidence.map((item) => ({ ...item, ...candidate, expected: digest, observed: digest }));
      Object.assign(verifiedOt, candidate);
      archiveOriginals = new Map([["input.txt", bytes]]);
      archiveRequest = { ...request, manifest: buildArchiveManifest({ ...request.manifest, ...candidate,
        files: [{ path: "input.txt", size: bytes.byteLength, sha256: digest }] }) };
    }
    // Local fixture stands in for this owner's NAS so the real library can run in isolation.
    const archive = createFilesystemArchivePort({ ...syntheticSink, root, kind: "owner-nas" }, caller.ownerId);
    const archived = await archive.capture(archiveRequest, archiveOriginals);
    assert.ok(archived.state === "verified");
    assert.deepEqual(await archive.lookup(archiveRequest), archived);
    if (!native) {
      const launch = fixtureExecution();
      assert.equal((await launch.start(caller, executionRequest)).kind, "unknown");
      assert.equal((await launch.lookup(caller, executionRequest)).kind, "ok");
    }

    goals.recordGoal(actor, goal, 0);
    goals.recordCandidate(actor, candidate, evidence[0].environment);
    goals.recordEvidence(actor, evidence[0]);
    goals.recordEvidence(evaluator, evidence[1]);
    goals.recordOt(evaluator, verifiedOt);
    goals.recordDefectReview(actor, candidate, 0);
    const accepted = await goals.evaluate(actor, candidate, { port: archive, request: archiveRequest, receipt: archived.receipt });
    assert.ok(accepted.state === "accepted");

    const mailbox = [];
    const route = { ownerId: caller.ownerId, projectId: caller.projectId,
      runId: native ? native.worker.runId : "run_i01", senderHandle: native ? native.senderHandle : "term_i01" };
    let attempts = 0;
    const deliver = async (args, bytes) => {
      if (args[1] === "send") attempts++;
      if (native) return cli(args, bytes);
      if (args[1] === "send") {
        mailbox.push({ id: "msg_i01", body: new TextDecoder().decode(bytes), type: "status", from_handle: route.senderHandle,
          to_handle: "run:run_i01", run_id: route.runId, subject: args[args.indexOf("--subject") + 1] });
        throw new Error("simulated lost delivery response");
      }
      return { ok: true, result: { messages: mailbox } };
    };
    const sent = await recoverReportMail(goals, actor, candidate, route, deliver);
    assert.equal(sent.delivery, "verified");
    assert.equal(await recoverReportMail(goals, actor, candidate, route, deliver).then(({ delivery }) => delivery), "verified");
    assert.equal(attempts, 1);

    const record = { ...identity, id: "fixture:i01-lesson", state: "candidate",
      source: candidate, scope: { kind: "project", projectId: caller.projectId }, statement: "Hash original bytes" };
    experience.propose(actor, identity, record);
    experience.verify(evaluator, record, evidence[1].id);
    experience.close();
    experience = new ExperienceLedger(database, goals);
    const { experiences } = createProfilePorts({
      bindings: [{ ...identity, displayName: "Synthetic I01", provider: "codex", model: "synthetic",
        effort: "synthetic", memoryRef: "fixture:i01-memory" }],
      authorize: async () => ({ roleReuse: false }),
      readExperiences: async (context, profile) => experience.listVerified({ ...context, permissions: ["read"] }, profile),
    });
    const secondSession = await experiences.listVerified(caller, identity);
    assert.ok(secondSession.kind === "ok" && secondSession.value[0].id === record.id);
    const otherProject = await experiences.listVerified({ ...caller, projectId: "other" }, identity);
    assert.deepEqual(otherProject, { kind: "ok", value: [] });
  } finally {
    experience.close();
    goals.close();
  }
});
