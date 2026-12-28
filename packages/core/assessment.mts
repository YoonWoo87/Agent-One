import type { Candidate, Evidence, OtVerdict } from "../../contracts/draft.mts";
import type { AcceptanceDecision, AcceptanceInput } from "../../contracts/integration-draft.mts";

type Blocked = Extract<AcceptanceDecision, { state: "blocked" }>;

export function sameCandidate(left: Candidate, right: Candidate): boolean {
  return left.ownerId === right.ownerId && left.goalId === right.goalId
    && left.revision === right.revision && left.candidateSha256 === right.candidateSha256;
}

export function isDocumentedPass(entry: Evidence): boolean {
  return entry.verdict === "PASS" && Boolean(entry.expected.trim() && entry.observed.trim());
}

export function currentEvidenceProjection(current: readonly Evidence[]): Evidence[] {
  const supersededPending = new Set(current.flatMap(entry => {
    if (entry.verdict !== "PASS" || !isDocumentedPass(entry) || !entry.supersedesEvidenceId) return [];
    const target = current.find(candidate => candidate.id === entry.supersedesEvidenceId);
    return target && (target.verdict === "UNPROVEN" || target.verdict === "NOT_RUN")
      && target.submittedBy !== entry.submittedBy && sameCandidate(target, entry)
      && target.testId === entry.testId && target.expected === entry.expected ? [target.id] : [];
  }));
  return current.filter(entry => (entry.verdict !== "UNPROVEN" && entry.verdict !== "NOT_RUN") || !supersededPending.has(entry.id));
}

export function isOtEvidence(entry: Evidence, ot: OtVerdict): boolean {
  return sameCandidate(entry, ot) && entry.testId.startsWith("ot:") && entry.submittedBy === ot.evaluatorId;
}

export function hasDocumentedOtCitations(ot: OtVerdict, evidence: readonly Evidence[]): boolean {
  return ot.evidenceIds.length > 0 && ot.evidenceIds.every(id =>
    evidence.some(entry => entry.id === id && isOtEvidence(entry, ot) && isDocumentedPass(entry)));
}

export function requiredTestResults(testIds: readonly string[], current: readonly Evidence[], historical = false) {
  return testIds.map(testId => {
    const recorded = current.filter(entry => entry.testId === testId);
    const incomplete = historical ? [] : recorded.filter(entry => entry.verdict === "PASS" && !isDocumentedPass(entry));
    const observations = currentEvidenceProjection(recorded).filter(entry => !incomplete.includes(entry));
    let status: Evidence["verdict"] | "missing" = "missing";
    if (observations.length) {
      if (observations.every(entry => entry.verdict === "PASS")) status = "PASS";
      else if (observations.some(entry => entry.verdict === "FAIL")) status = "FAIL";
      else if (observations.some(entry => entry.verdict === "UNPROVEN")) status = "UNPROVEN";
      else status = "NOT_RUN";
    } else if (incomplete.length) {
      status = "UNPROVEN";
    }
    const evidence = recorded.map(({id, verdict}) => ({id, verdict}));
    return {testId, status, evidence, ...(incomplete.length && {incompleteEvidenceIds: incomplete.map(({id}) => id)})};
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
    || !hasDocumentedOtCitations(ot, current)) {
    return { ...candidate, state: "blocked", reason: "independent-ot" };
  }
  if (goal.archiveRequired && !archiveVerified) {
    return { ...candidate, state: "blocked", reason: "required-archive" };
  }
}
