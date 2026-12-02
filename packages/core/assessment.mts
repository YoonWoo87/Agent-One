import type { Candidate } from "../../contracts/draft.mts";
import type { AcceptanceDecision, AcceptanceInput } from "../../contracts/integration-draft.mts";

type Blocked = Extract<AcceptanceDecision, { state: "blocked" }>;

export function sameCandidate(left: Candidate, right: Candidate): boolean {
  return left.ownerId === right.ownerId && left.goalId === right.goalId
    && left.revision === right.revision && left.candidateSha256 === right.candidateSha256;
}

export function assessmentBlock(
  input: Omit<AcceptanceInput, "ot" | "archive"> & { ot?: AcceptanceInput["ot"] },
  archiveVerified: boolean,
): Blocked | undefined {
  const { goal, candidate, producerId, evidence, ot } = input;
  const current = evidence.filter((entry) => sameCandidate(entry, candidate));
  for (const testId of goal.requiredTestIds) {
    const runs = current.filter((entry) => entry.testId === testId);
    if (!runs.length || runs.some((entry) => entry.verdict !== "PASS")) {
      return { ...candidate, state: "blocked", reason: "evidence" };
    }
  }
  if (!goal.requiredTestIds.length) return { ...candidate, state: "blocked", reason: "evidence" };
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
