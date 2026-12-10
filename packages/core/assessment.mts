import type { Candidate, Evidence } from "../../contracts/draft.mts";
import type { AcceptanceDecision, AcceptanceInput } from "../../contracts/integration-draft.mts";

type Blocked = Extract<AcceptanceDecision, { state: "blocked" }>;

export function sameCandidate(left: Candidate, right: Candidate): boolean {
  return left.ownerId === right.ownerId && left.goalId === right.goalId
    && left.revision === right.revision && left.candidateSha256 === right.candidateSha256;
}

export function requiredTestResults(testIds: readonly string[], current: readonly Evidence[]) {
  return testIds.map(testId => {
    const evidence = current.filter(entry => entry.testId === testId).map(({id, verdict}) => ({id, verdict}));
    // Every observation must pass. Report the strongest outstanding verdict and keep all supporting IDs.
    let status: Evidence["verdict"] | "missing" = "missing";
    if (evidence.length) {
      if (evidence.every(entry => entry.verdict === "PASS")) status = "PASS";
      else if (evidence.some(entry => entry.verdict === "FAIL")) status = "FAIL";
      else if (evidence.some(entry => entry.verdict === "UNPROVEN")) status = "UNPROVEN";
      else status = "NOT_RUN";
    }
    return {testId, status, evidence};
  });
}

export function assessmentBlock(
  input: Omit<AcceptanceInput, "ot" | "archive"> & { ot?: AcceptanceInput["ot"] },
  archiveVerified: boolean,
): Blocked | undefined {
  const { goal, candidate, producerId, evidence, ot } = input;
  const current = evidence.filter((entry) => sameCandidate(entry, candidate));
  const required = requiredTestResults(goal.requiredTestIds, current);
  if (!required.length || required.some(result => result.status !== "PASS"))
    return { ...candidate, state: "blocked", reason: "evidence" };
  if (!ot || !sameCandidate(ot, candidate) || ot.verdict !== "PASS" || ot.evaluatorId === producerId
    || !ot.evidenceIds.length || !ot.evidenceIds.every((id) =>
      current.some((entry) => entry.id === id && entry.testId.startsWith("ot:")
        && entry.submittedBy === ot.evaluatorId && entry.verdict === "PASS"))) {
    return { ...candidate, state: "blocked", reason: "independent-ot" };
  }
  if (goal.archiveRequired && !archiveVerified) {
    return { ...candidate, state: "blocked", reason: "required-archive" };
  }
}
