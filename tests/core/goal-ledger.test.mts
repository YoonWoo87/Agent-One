import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sha256 } from "../../contracts/archive-v1.mts";
import { createSyntheticArchivePort, isSyntheticOwner, originals, request, syntheticSink } from "../../contracts/fixtures/archive.mts";
import { acceptanceInput, caller } from "../../contracts/fixtures/i01.mts";
import { CoreConflict, CoreDenied, GoalLedger, goalBaselineValue, type CoreActor } from "../../packages/core/goal-ledger.mts";

const { candidate, goal, evidence, ot } = acceptanceInput;
const actor: CoreActor = { ...caller, permissions: ["manage", "produce", "accept", "read"] };
const evaluator: CoreActor = { ...caller, principalId: ot.evaluatorId, permissions: ["evaluate"] };
const [workerEvidence, otEvidence] = evidence;

function populate(ledger: GoalLedger) {
  ledger.recordGoal(actor, goal, 0);
  ledger.recordCandidate(actor, candidate, workerEvidence.environment);
  ledger.recordEvidence(actor, workerEvidence);
  ledger.recordEvidence(evaluator, otEvidence);
  ledger.recordOt(evaluator, ot);
  ledger.recordDefectReview(actor, candidate, 0);
}

async function archiveProof() {
  // This in-memory service stands in for an authorized NAS service in the test.
  const port = createSyntheticArchivePort({ ...syntheticSink, kind: "owner-nas" });
  const stored = await port.capture(request, originals);
  assert.ok(stored.state === "verified");
  return { port, request, receipt: stored.receipt };
}

function openEvidenceLedger(candidateFor = candidate) {
  const db = new DatabaseSync(":memory:");
  const ledger = new GoalLedger(db);
  ledger.recordGoal(actor, goal, 0);
  ledger.recordCandidate(actor, candidateFor, workerEvidence.environment);
  return { db, ledger };
}

function addIndependentOtPass(ledger: GoalLedger, candidateFor = candidate) {
  ledger.recordEvidence(evaluator, { ...otEvidence, ...candidateFor });
  ledger.recordOt(evaluator, { ...ot, ...candidateFor });
  ledger.recordDefectReview(actor, candidateFor, 0);
}

test("a reopened SQLite ledger prepares one fixed report after every acceptance gate passes", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "agent-one-core-test-")), "goal.sqlite");
  const first = new GoalLedger(path);
  populate(first);
  first.close();

  const next = new GoalLedger(path);
  try {
    populate(next);
    assert.equal(next.readReport(actor, candidate), undefined);
    const archive = await archiveProof();
    const [left, right] = await Promise.all([next.evaluate(actor, candidate, archive), next.evaluate(actor, candidate, archive)]);
    assert.deepEqual(left, right);
    assert.ok(left.state === "accepted");
    const fixed = next.readReport(actor, candidate);
    assert.ok(fixed);
    assert.equal(fixed.report.acceptanceRef, left.acceptanceRef);
    assert.equal(fixed.report.reportSha256, sha256(fixed.bytes));
    assert.equal(fixed.report.delivery, "pending");
    assert.throws(() => next.recordEvidence(actor, { ...workerEvidence, observed: "changed" }), CoreConflict);
  } finally {
    next.close();
  }

  const reopened = new GoalLedger(path);
  try {
    assert.equal(reopened.readReport(actor, candidate)?.report.delivery, "pending");
    assert.deepEqual(await reopened.evaluate(actor, candidate, await archiveProof()),
      { ...candidate, state: "accepted", acceptanceRef: reopened.readReport(actor, candidate)?.report.acceptanceRef });
  } finally {
    reopened.close();
  }
});

test("stop on missing evidence, failed evidence, and an evaluator who is the producer", async () => {
  const ledger = new GoalLedger(":memory:");
  try {
    ledger.recordGoal(actor, goal, 0);
    ledger.recordCandidate(actor, candidate, workerEvidence.environment);
    assert.deepEqual(await ledger.evaluate(actor, candidate), { ...candidate, state: "blocked", reason: "evidence" });
    assert.throws(() => ledger.recordOt({ ...actor, permissions: ["evaluate"] }, { ...ot, evaluatorId: actor.principalId }), CoreDenied);
    assert.throws(() => ledger.recordEvidence(evaluator, workerEvidence), CoreDenied);
    ledger.recordEvidence(actor, { ...workerEvidence, verdict: "FAIL" });
    assert.deepEqual(await ledger.evaluate(actor, candidate, await archiveProof()),
      { ...candidate, state: "blocked", reason: "evidence" });
    assert.equal(ledger.readReport(actor, candidate), undefined);
  } finally {
    ledger.close();
  }
});

test("reject missing OT, synthetic sink, uncorroborated receipt and open defects", async () => {
  const ledger = new GoalLedger(":memory:");
  try {
    ledger.recordGoal(actor, goal, 0);
    ledger.recordCandidate(actor, candidate, workerEvidence.environment);
    ledger.recordEvidence(actor, workerEvidence);
    const archive = await archiveProof();
    assert.deepEqual(await ledger.evaluate(actor, candidate, archive), { ...candidate, state: "blocked", reason: "independent-ot" });
    ledger.recordEvidence(evaluator, otEvidence);
    ledger.recordOt(evaluator, ot);
    const synthetic = createSyntheticArchivePort();
    const syntheticResult = await synthetic.capture(request, originals);
    assert.ok(syntheticResult.state === "verified");
    for (const unverified of [undefined, { ...archive, receipt: { ...archive.receipt, receiptRef: "forged" } },
      { port: synthetic, request, receipt: syntheticResult.receipt }]) {
      assert.deepEqual(await ledger.evaluate(actor, candidate, unverified),
        { ...candidate, state: "blocked", reason: "required-archive" });
    }
    assert.deepEqual(await ledger.evaluate(actor, candidate, archive), { ...candidate, state: "blocked", reason: "blocking-defects" });
    ledger.recordDefectReview(actor, candidate, 1);
    assert.deepEqual(await ledger.evaluate(actor, candidate, archive), { ...candidate, state: "blocked", reason: "blocking-defects" });
    assert.equal(ledger.readReport(actor, candidate), undefined);
  } finally {
    ledger.close();
  }
});

// Simulate a receipt committed by the trusted Item adapter; Core only consumes an exact match.
function storeVerifiedRevision(db: DatabaseSync) {
  db.prepare("INSERT INTO core_goal_revision_receipt VALUES(?,?,?,?,?,?,?)").run(
    actor.ownerId,actor.projectId,goal.goalId,2,goalBaselineValue(goal),goalBaselineValue({...goal,revision:2}),
    JSON.stringify({eventId:"e8",digest:"a".repeat(64)}));
}

test("a superseded candidate or revision cannot use previous evidence or acceptance", async () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new GoalLedger(db);
  try {
    populate(ledger);
    const replacement = { ...candidate, candidateSha256: sha256(new Uint8Array([1])) };
    ledger.recordCandidate(actor, replacement, workerEvidence.environment);
    assert.throws(() => ledger.recordEvidence(actor, workerEvidence), CoreConflict);
    assert.deepEqual(await ledger.evaluate(actor, replacement, await archiveProof()),
      { ...replacement, state: "blocked", reason: "evidence" });
    assert.throws(()=>ledger.recordGoal(actor,{...goal,revision:2},1),/verified owner approval/);
    storeVerifiedRevision(db);
    assert.throws(()=>ledger.recordGoal(actor,{...goal,revision:2,objective:"Different"},1),/verified owner approval/);
    ledger.recordGoal(actor, { ...goal, revision: 2 }, 1);
    await assert.rejects(ledger.evaluate(actor, replacement), CoreConflict);
    assert.throws(() => ledger.recordGoal(actor, { ...goal, revision: 3 }, 1), CoreConflict);
  } finally {
    ledger.close();
  }
});

test("fence acceptance when the goal changes while corroborating a receipt", async () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new GoalLedger(db);
  try {
    populate(ledger);
    const archived = await archiveProof();
    const original = archived.port;
    const checking = ledger.evaluate(actor, candidate, {
      ...archived, port: { ...original, async lookup(input) {
        storeVerifiedRevision(db);
        ledger.recordGoal(actor, { ...goal, revision: 2 }, 1);
        return original.lookup(input);
      } },
    });
    await assert.rejects(checking, CoreConflict);
    assert.throws(() => ledger.readReport(actor, candidate), CoreConflict);
  } finally {
    ledger.close();
  }
});

test("an owner or project outside the goal scope cannot load or approve it", async () => {
  const ledger = new GoalLedger(":memory:");
  try {
    populate(ledger);
    const other = "owner:other";
    assert.ok(isSyntheticOwner(other));
    assert.throws(() => ledger.readReport({ ...actor, ownerId: other }, candidate), CoreDenied);
    await assert.rejects(ledger.evaluate({ ...actor, projectId: "fixture:other-project" }, candidate), CoreConflict);
    await assert.rejects(ledger.evaluate({ ...actor, permissions: ["read"] }, candidate), CoreDenied);
  } finally {
    ledger.close();
  }
});

test("archive lookup cannot move acceptance or attribution to a different project", async () => {
  const databasePath = join(mkdtempSync(join(tmpdir(), "agent-one-core-projects-")), "projects.sqlite");
  const ledger = new GoalLedger(databasePath);
  const from = { ...actor };
  const other = { ...actor, projectId: "fixture:second-project" };
  const otherEvaluator = { ...evaluator, projectId: other.projectId };
  try {
    populate(ledger);
    ledger.recordGoal(other, goal, 0);
    ledger.recordCandidate(other, candidate, workerEvidence.environment);
    ledger.recordEvidence(other, workerEvidence);
    ledger.recordEvidence(otherEvaluator, otEvidence);
    ledger.recordOt(otherEvaluator, ot);
    ledger.recordDefectReview(other, candidate, 0);
    const archived = await archiveProof();
    const approved = await ledger.evaluate(from, candidate, {
      ...archived, port: { ...archived.port, async lookup(input) {
        from.projectId = other.projectId;
        from.principalId = evaluator.principalId;
        return archived.port.lookup(input);
      } },
    });
    assert.ok(approved.state === "accepted");
    assert.equal(ledger.readReport(actor, candidate)?.report.acceptanceRef, approved.acceptanceRef);
    assert.equal(ledger.readReport(other, candidate), undefined);
    const reader = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const proof = reader.prepare("SELECT proof FROM core_acceptance WHERE reference=?").get(approved.acceptanceRef)?.proof;
      assert.ok(typeof proof === "string");
      assert.equal(JSON.parse(proof).acceptedBy, actor.principalId);
    } finally {
      reader.close();
    }
  } finally {
    ledger.close();
  }
});

test("PASS requires an expected and observed outcome before recording new evidence", async () => {
  const ledger = new GoalLedger(":memory:");
  try {
    ledger.recordGoal(actor, goal, 0);
    ledger.recordCandidate(actor, candidate, workerEvidence.environment);
    assert.throws(() => ledger.recordEvidence(actor, { ...workerEvidence, expected: "" }), /PASS evidence requires/);
    assert.throws(() => ledger.recordEvidence(evaluator, { ...otEvidence, observed: " \t\n" }), /PASS evidence requires/);
    ledger.recordEvidence(actor, { ...workerEvidence, id: "unproven:empty", observed: "", verdict: "UNPROVEN" });
    ledger.recordEvidence(evaluator, { ...otEvidence, id: "ot:not-run", observed: "", verdict: "NOT_RUN" });
    ledger.recordEvidence(actor, workerEvidence);
    ledger.recordEvidence(evaluator, otEvidence);
    ledger.recordOt(evaluator, ot);
    ledger.recordDefectReview(actor, candidate, 0);
    assert.deepEqual(await ledger.evaluate(actor, candidate, await archiveProof()),
      { ...candidate, state: "blocked", reason: "evidence" });
  } finally {
    ledger.close();
  }
});

test("a later documented PASS from another submitter supersedes prior UNPROVEN and NOT_RUN evidence", async (t) => {
  for (const priorVerdict of ["UNPROVEN", "NOT_RUN"] as const) await t.test(priorVerdict, async () => {
    const { db, ledger } = openEvidenceLedger();
    try {
      const prior = { ...workerEvidence, id: `fixture:prior-${priorVerdict.toLowerCase()}`, verdict: priorVerdict,
        observed: priorVerdict === "NOT_RUN" ? "" : "The check has not demonstrated the expected result" };
      ledger.recordEvidence(actor, prior);
      const followupActor = { ...actor, principalId: "fixture:followup" };
      ledger.recordEvidence(followupActor, { ...workerEvidence, id: `fixture:followup-${priorVerdict.toLowerCase()}`,
        submittedBy: followupActor.principalId, verdict: "PASS", observed: workerEvidence.expected,
        supersedesEvidenceId: prior.id });
      addIndependentOtPass(ledger);

      const decision = await ledger.evaluate(actor, candidate, await archiveProof());
      assert.equal(decision.state, "accepted");
      assert.deepEqual(JSON.parse(String(db.prepare("SELECT value FROM core_evidence WHERE id=?").get(prior.id)?.value)), prior);
    } finally {
      ledger.close();
    }
  });
});

test("same submitter, mismatched, failed, unlinked, and missing evidence cannot pass evaluation", async (t) => {
  await t.test("same submitter cannot supersede its UNPROVEN record", async () => {
    const { ledger } = openEvidenceLedger();
    try {
      const prior = { ...workerEvidence, id: "fixture:self-prior", verdict: "UNPROVEN", observed: "Not demonstrated" };
      ledger.recordEvidence(actor, prior);
      assert.throws(() => ledger.recordEvidence(actor, { ...workerEvidence, id: "fixture:self-followup", verdict: "PASS",
        observed: workerEvidence.expected, supersedesEvidenceId: prior.id }), CoreConflict);
      addIndependentOtPass(ledger);
      assert.deepEqual(await ledger.evaluate(actor, candidate, await archiveProof()),
        { ...candidate, state: "blocked", reason: "evidence" });
    } finally {
      ledger.close();
    }
  });

  await t.test("a persisted same-submitter link remains blocked at evaluation", async () => {
    const { db, ledger } = openEvidenceLedger();
    try {
      const prior = { ...workerEvidence, id: "fixture:legacy-self-prior", verdict: "UNPROVEN", observed: "Not demonstrated" };
      const legacyFollowup = { ...workerEvidence, id: "fixture:legacy-self-followup", verdict: "PASS",
        observed: workerEvidence.expected, supersedesEvidenceId: prior.id };
      ledger.recordEvidence(actor, prior);
      const current = db.prepare(`SELECT sequence FROM core_candidate
        WHERE owner=? AND project=? AND goal=? AND revision=? AND hash=?`)
        .get(candidate.ownerId, actor.projectId, candidate.goalId, candidate.revision, candidate.candidateSha256);
      assert.ok(current && typeof current.sequence === "number");
      db.prepare("INSERT INTO core_evidence VALUES (?,?,?)").run(current.sequence, legacyFollowup.id, JSON.stringify(legacyFollowup));
      addIndependentOtPass(ledger);
      assert.deepEqual(await ledger.evaluate(actor, candidate, await archiveProof()),
        { ...candidate, state: "blocked", reason: "evidence" });
    } finally {
      ledger.close();
    }
  });

  await t.test("test ID and expected value must match", () => {
    const { ledger } = openEvidenceLedger();
    try {
      const prior = { ...workerEvidence, id: "fixture:mismatch-prior", verdict: "UNPROVEN", observed: "Not demonstrated" };
      ledger.recordEvidence(actor, prior);
      const followupActor = { ...actor, principalId: "fixture:mismatch-followup" };
      assert.throws(() => ledger.recordEvidence(followupActor, { ...workerEvidence, id: "fixture:wrong-test",
        submittedBy: followupActor.principalId, testId: "other-test", verdict: "PASS", observed: workerEvidence.expected,
        supersedesEvidenceId: prior.id }), CoreConflict);
      assert.throws(() => ledger.recordEvidence(followupActor, { ...workerEvidence, id: "fixture:wrong-expected",
        submittedBy: followupActor.principalId, verdict: "PASS", expected: "different expected result",
        observed: "different expected result", supersedesEvidenceId: prior.id }), CoreConflict);
    } finally {
      ledger.close();
    }
  });

  await t.test("a record from another candidate cannot be linked", () => {
    const { ledger } = openEvidenceLedger();
    try {
      const prior = { ...workerEvidence, id: "fixture:other-candidate-prior", verdict: "UNPROVEN", expected: "saved",
        observed: "Not demonstrated" };
      ledger.recordEvidence(actor, prior);
      const nextCandidate = { ...candidate, candidateSha256: sha256(new TextEncoder().encode("different candidate")) };
      ledger.recordCandidate(actor, nextCandidate, workerEvidence.environment);
      const followupActor = { ...actor, principalId: "fixture:candidate-followup" };
      assert.throws(() => ledger.recordEvidence(followupActor, { ...workerEvidence, ...nextCandidate,
        id: "fixture:cross-candidate-followup", submittedBy: followupActor.principalId, expected: "saved",
        observed: "saved", verdict: "PASS", supersedesEvidenceId: prior.id }), CoreConflict);
    } finally {
      ledger.close();
    }
  });

  await t.test("FAIL cannot be superseded", async () => {
    const { ledger } = openEvidenceLedger();
    try {
      const prior = { ...workerEvidence, id: "fixture:failed-prior", verdict: "FAIL", observed: "The check failed" };
      ledger.recordEvidence(actor, prior);
      const followupActor = { ...actor, principalId: "fixture:failed-followup" };
      assert.throws(() => ledger.recordEvidence(followupActor, { ...workerEvidence, id: "fixture:failed-followup-pass",
        submittedBy: followupActor.principalId, verdict: "PASS", observed: workerEvidence.expected,
        supersedesEvidenceId: prior.id }), CoreConflict);
      assert.deepEqual(await ledger.evaluate(actor, candidate, await archiveProof()),
        { ...candidate, state: "blocked", reason: "evidence" });
    } finally {
      ledger.close();
    }
  });

  await t.test("an unlinked PASS does not remove an UNPROVEN record", async () => {
    const { ledger } = openEvidenceLedger();
    try {
      ledger.recordEvidence(actor, { ...workerEvidence, id: "fixture:unlinked-prior", verdict: "UNPROVEN",
        observed: "Not demonstrated" });
      const followupActor = { ...actor, principalId: "fixture:unlinked-followup" };
      ledger.recordEvidence(followupActor, { ...workerEvidence, id: "fixture:unlinked-pass",
        submittedBy: followupActor.principalId, verdict: "PASS", observed: workerEvidence.expected });
      addIndependentOtPass(ledger);
      assert.deepEqual(await ledger.evaluate(actor, candidate, await archiveProof()),
        { ...candidate, state: "blocked", reason: "evidence" });
    } finally {
      ledger.close();
    }
  });

  await t.test("missing evidence remains blocked", async () => {
    const { ledger } = openEvidenceLedger();
    try {
      assert.deepEqual(await ledger.evaluate(actor, candidate, await archiveProof()),
        { ...candidate, state: "blocked", reason: "evidence" });
    } finally {
      ledger.close();
    }
  });
});

test("legacy blank expected/observed PASS cannot create a new acceptance", async (t) => {
  for (const malformed of [
    { ...workerEvidence, expected: "" },
    { ...otEvidence, observed: " \t" },
  ]) await t.test(malformed.testId, async () => {
    const db = new DatabaseSync(":memory:");
    const ledger = new GoalLedger(db);
    try {
      populate(ledger);
      db.prepare("UPDATE core_evidence SET value=? WHERE id=?").run(JSON.stringify(malformed), malformed.id);
      const decision = await ledger.evaluate(actor, candidate, await archiveProof());
      assert.deepEqual(decision, { ...candidate, state: "blocked",
        reason: malformed.testId.startsWith("ot:") ? "independent-ot" : "evidence" });
      assert.equal(ledger.readReport(actor, candidate), undefined);
      if (!malformed.testId.startsWith("ot:")) {
        ledger.recordEvidence(actor, { ...workerEvidence, id: "documented-rerun" });
        assert.equal((await ledger.evaluate(actor, candidate, await archiveProof())).state, "accepted");
      }
    } finally {
      ledger.close();
    }
  });
});

test("a prior accepted report still replays after a legacy blank observation is read", async () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new GoalLedger(db);
  try {
    populate(ledger);
    const accepted = await ledger.evaluate(actor, candidate, await archiveProof());
    const fixed = ledger.readReport(actor, candidate);
    assert.equal(accepted.state, "accepted");
    assert.ok(fixed);
    db.prepare("UPDATE core_evidence SET value=? WHERE id=?")
      .run(JSON.stringify({ ...workerEvidence, observed: "" }), workerEvidence.id);
    assert.deepEqual(await ledger.evaluate(actor, candidate), accepted);
    assert.deepEqual(ledger.readReport(actor, candidate), fixed);
  } finally {
    ledger.close();
  }
});

test("the same evaluator can correct a pending verdict that cites legacy blank OT evidence", async () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new GoalLedger(db);
  try {
    populate(ledger);
    db.prepare("UPDATE core_evidence SET value=? WHERE id=?")
      .run(JSON.stringify({ ...otEvidence, observed: "" }), otEvidence.id);
    ledger.recordEvidence(evaluator, { ...otEvidence, id: "ot:documented-rerun" });
    const corrected = { ...ot, evidenceIds: ["ot:documented-rerun"] };
    assert.equal((await ledger.evaluate(actor, candidate, await archiveProof())).state, "blocked");
    ledger.recordOt(evaluator, corrected);
    assert.equal((await ledger.evaluate(actor, candidate, await archiveProof())).state, "accepted");
    assert.throws(() => ledger.recordOt(evaluator, ot), CoreConflict);
  } finally {
    ledger.close();
  }
});
