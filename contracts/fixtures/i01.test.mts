import assert from "node:assert/strict";
import test from "node:test";
import { createSyntheticArchivePort, isSyntheticOwner, originals, request, syntheticSink } from "./archive.mts";
import {
  acceptanceInput, caller, executionRequest, fixtureAcceptance, fixtureExecution, fixtureExperiences, fixtureFixedReport,
  fixtureProfiles,
} from "./i01.mts";

test("recover a lost launch reply using the original reference and dispatch", async () => {
  const port = fixtureExecution();
  const lost = await port.start(caller, executionRequest);
  assert.ok(lost.kind === "unknown");
  assert.equal(lost.operationRef, executionRequest.operationRef);
  const found = await port.lookup(caller, executionRequest);
  assert.ok(found.kind === "ok");
  assert.equal(found.value.operationRef, executionRequest.operationRef);
  assert.deepEqual(await port.start(caller, executionRequest), found);
  assert.equal((await port.lookup(caller, {
    ...executionRequest, candidate: { ...executionRequest.candidate, revision: 2 },
  })).kind, "conflict");
});

test("worker success does not prove quality or acceptance, supported by an independent verdict and archive", async () => {
  const oracle = fixtureExecution();
  await oracle.start(caller, executionRequest);
  const executed = await oracle.lookup(caller, executionRequest);
  assert.ok(executed.kind === "ok");
  assert.deepEqual(executed.value.worker, { state: "settled", outcome: "succeeded" });

  // Simulates the authorized NAS role in this fixture without contacting a NAS.
  const archivePort = createSyntheticArchivePort({ ...syntheticSink, kind: "owner-nas", sinkId: "fixture:owner-nas" });
  const captured = await archivePort.capture(request, originals);
  assert.ok(captured.state === "verified");
  const input = { ...acceptanceInput, archive: { request, receipt: captured.receipt } };
  const accepted = await fixtureAcceptance(input, archivePort);
  assert.ok(accepted.state === "accepted");
  const report = fixtureFixedReport(accepted);
  assert.equal(report?.acceptanceRef, accepted.acceptanceRef);
  assert.equal(report?.delivery, "pending");
  for (const verdict of ["FAIL", "UNPROVEN", "NOT_RUN"] as const) {
    const blocked = await fixtureAcceptance({
      ...input, evidence: input.evidence.map((item) => ({ ...item, verdict })),
    }, archivePort);
    assert.ok(blocked.state === "blocked" && blocked.reason === "evidence");
    assert.equal(fixtureFixedReport(blocked), undefined);
  }
  const oldEvidence = await fixtureAcceptance({ ...input, evidence: input.evidence.map((item) => ({ ...item, revision: 2 })) }, archivePort);
  assert.ok(oldEvidence.state === "blocked" && oldEvidence.reason === "evidence");
  const self = await fixtureAcceptance({ ...input, ot: { ...input.ot, evaluatorId: caller.principalId } }, archivePort);
  assert.ok(self.state === "blocked" && self.reason === "independent-ot");
  const missing = await fixtureAcceptance(acceptanceInput, archivePort);
  assert.ok(missing.state === "blocked" && missing.reason === "required-archive");
  const synthetic = await fixtureAcceptance(input, createSyntheticArchivePort());
  assert.ok(synthetic.state === "blocked" && synthetic.reason === "required-archive");
});

test("deny cross-owner execution and cross-project profile or experience reads", async () => {
  const other = "owner:other";
  assert.ok(isSyntheticOwner(other));
  const profile = executionRequest.profile;
  assert.equal((await fixtureProfiles.resolve(caller, profile)).kind, "ok");
  const learned = await fixtureExperiences.listVerified(caller, profile);
  assert.ok(learned.kind === "ok" && learned.value.length === 1);
  assert.equal((await fixtureExecution().start({ ...caller, ownerId: other }, executionRequest)).kind, "denied");
  const differentProject = { ...caller, projectId: "fixture:unrelated-project" };
  assert.equal((await fixtureProfiles.resolve(differentProject, profile)).kind, "denied");
  assert.equal((await fixtureExperiences.listVerified(differentProject, profile)).kind, "denied");
});
