import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExperienceRecord } from "../../contracts/draft.mts";
import { acceptanceInput, caller, executionRequest } from "../../contracts/fixtures/i01.mts";
import { CoreConflict, CoreDenied, GoalLedger, type CoreActor } from "../../packages/core/goal-ledger.mts";
import { ExperienceLedger } from "../../packages/core/experience-ledger.mts";

const { candidate, goal, evidence, ot } = acceptanceInput;
const profile = executionRequest.profile;
const owner: CoreActor = { ...caller, permissions: ["manage", "produce", "evaluate", "accept", "read"] };
const independent: CoreActor = { ...caller, principalId: ot.evaluatorId, permissions: ["evaluate"] };
const key = { ...profile, id: "fixture:experience-ledger" };
const proposed: Extract<ExperienceRecord, { state: "candidate" }> = {
  ...key, source: candidate, scope: { kind: "project", projectId: caller.projectId },
  statement: "Verify original bytes", state: "candidate",
};

test("independent evidence promotes an experience and withdrawal survives reopening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-one-experience-"));
  const path = join(dir, "ledger.sqlite");
  const goals = new GoalLedger(path);
  let experiences = new ExperienceLedger(path, goals);
  try {
    experiences.propose(owner, profile, proposed);
    experiences.propose(owner, profile, proposed);
    assert.throws(() => experiences.propose(owner, profile, { ...proposed, statement: "changed" }), CoreConflict);
    assert.deepEqual(experiences.listVerified(owner, profile), []);
    assert.throws(() => experiences.verify(independent, key, evidence[0].id), CoreDenied);

    goals.recordGoal(owner, { ...goal, archiveRequired: false }, 0);
    goals.recordCandidate(owner, candidate, evidence[0].environment);
    goals.recordEvidence(owner, evidence[0]);
    goals.recordEvidence(independent, evidence[1]);
    goals.recordOt(independent, ot);
    goals.recordDefectReview(owner, candidate, 0);
    assert.equal((await goals.evaluate(owner, candidate)).state, "accepted");

    assert.throws(() => experiences.verify(owner, key, evidence[0].id), CoreDenied);
    experiences.verify(independent, key, evidence[0].id);
    experiences.verify(independent, key, evidence[0].id);
    assert.deepEqual(experiences.listVerified(owner, profile), [{ ...proposed, state: "verified", evidenceId: evidence[0].id }]);
    assert.deepEqual(experiences.listVerified(owner, { ...profile, roleId: "ot" }, true), []);
    assert.deepEqual(experiences.listVerified({ ...owner, projectId: "other" }, profile, true), []);

    experiences.close();
    experiences = new ExperienceLedger(path, goals);
    assert.equal(experiences.listVerified(owner, profile).length, 1);
    experiences.withdraw(owner, key, "Superseded by corrected instruction");
    assert.deepEqual(experiences.listVerified(owner, profile), []);
    assert.throws(() => experiences.verify(independent, key, evidence[0].id), CoreDenied);
    experiences.close();
    experiences = new ExperienceLedger(path, goals);
    assert.deepEqual(experiences.listVerified(owner, profile), []);
  } finally {
    experiences.close();
    goals.close();
  }
});
