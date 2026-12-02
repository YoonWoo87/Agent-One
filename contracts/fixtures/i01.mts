import { isSha256, type EvidenceId, type ExperienceRecord, type PrincipalId, type ProfileBinding } from "../draft.mts";
import {
  matchesExperienceScope, sameProfile,
  type AcceptanceDecision, type AcceptanceInput, type CallerContext, type ExecutionPortDraft,
  type ExecutionReceipt, type ExecutionRequest, type ExperiencePortDraft, type ProfilePortDraft,
} from "../integration-draft.mts";
import { confirmOwnerArchive, sha256, type ArchivePort } from "../archive-v1.mts";
import { manifest } from "./archive.mts";

function isPrincipal(value: unknown): value is PrincipalId {
  return value === "fixture:worker" || value === "fixture:ot";
}
function isEvidence(value: unknown): value is EvidenceId {
  return value === "fixture:evidence" || value === "fixture:ot-evidence";
}

const worker = "fixture:worker";
const evaluator = "fixture:ot";
const evidenceId = "fixture:evidence";
const otEvidenceId = "fixture:ot-evidence";
if (!isPrincipal(worker) || !isPrincipal(evaluator) || !isEvidence(evidenceId) || !isEvidence(otEvidenceId)) {
  throw new Error("Invalid I01 fixture identifiers");
}

const { ownerId, goalId, revision, candidateSha256 } = manifest;
export const candidate = { ownerId, goalId, revision, candidateSha256 };
export const caller: CallerContext = { ownerId, principalId: worker, projectId: "fixture:i01" };
export const profile: ProfileBinding = {
  ownerId, roleId: "software_pm", botId: "fixture:bot", displayName: "Synthetic worker",
  provider: "synthetic", model: "synthetic-model", effort: "synthetic-effort", memoryRef: "fixture:memory",
};
export const executionRequest: ExecutionRequest = {
  candidate, profile: { ownerId, roleId: profile.roleId, botId: profile.botId }, operationRef: "fixture:execution:1",
};
const experience: ExperienceRecord = {
  ownerId, roleId: profile.roleId, botId: profile.botId, id: "fixture:experience",
  scope: { kind: "project", projectId: caller.projectId },
  statement: "Hash the original bytes", source: candidate, state: "verified", evidenceId,
};

export const acceptanceInput: AcceptanceInput = {
  candidate,
  producerId: worker,
  goal: { ownerId, goalId, revision, objective: "Verify a synthetic file", requiredTestIds: ["file-hash"], archiveRequired: true },
  evidence: [
    {
      ...candidate, id: evidenceId, testId: "file-hash", submittedBy: worker, environment: "synthetic",
      expected: candidateSha256, observed: candidateSha256, sourceRef: "fixture:source", verdict: "PASS",
    },
    {
      ...candidate, id: otEvidenceId, testId: "ot:file-hash", submittedBy: evaluator, environment: "synthetic",
      expected: candidateSha256, observed: candidateSha256, sourceRef: "fixture:ot-source", verdict: "PASS",
    },
  ],
  ot: { ...candidate, evaluatorId: evaluator, verdict: "PASS", evidenceIds: [otEvidenceId] },
};

function authorized(context: CallerContext): boolean {
  return context.ownerId === caller.ownerId && context.principalId === caller.principalId
    && context.projectId === caller.projectId;
}

function sameCandidate(left: typeof candidate, right: typeof candidate): boolean {
  return left.ownerId === right.ownerId && left.goalId === right.goalId
    && left.revision === right.revision && left.candidateSha256 === right.candidateSha256;
}

// In-memory stand-ins for a single I01 scenario. No native Orca, Core DB or NAS is contacted.
export function fixtureExecution(): ExecutionPortDraft {
  let saved: ExecutionReceipt | undefined;
  function inspect(context: CallerContext, request: ExecutionRequest) {
    if (!authorized(context) || request.candidate.ownerId !== context.ownerId || !sameProfile(request.profile, profile)) {
      return { kind: "denied", reason: "not authorized for this worker" } as const;
    }
    if (request.operationRef !== executionRequest.operationRef
      || !sameCandidate(request.candidate, executionRequest.candidate)) {
      return { kind: "conflict", reason: "different operation or candidate" } as const;
    }
    return saved ? { kind: "ok", value: saved } as const
      : { kind: "unknown", operationRef: request.operationRef, reason: "no receipt observed" } as const;
  }
  return {
    async start(context, request) {
      const prior = inspect(context, request);
      if (prior.kind !== "unknown") return prior;
      saved = {
        operationRef: request.operationRef, runId: "fixture:run", taskId: "fixture:task", dispatchId: "fixture:dispatch",
        effective: { kind: "observed", model: profile.model, effort: profile.effort },
        worker: { state: "settled", outcome: "succeeded" },
      };
      return { ...prior, reason: "simulated loss of launch reply" };
    },
    async lookup(context, request) { return inspect(context, request); },
  };
}

export const fixtureProfiles: ProfilePortDraft = {
  async resolve(context, identity) {
    return authorized(context) && sameProfile(identity, profile) ? { kind: "ok", value: profile }
      : { kind: "denied", reason: "not authorized for this profile" };
  },
};
export const fixtureExperiences: ExperiencePortDraft = {
  async listVerified(context, identity) {
    if (!authorized(context) || !sameProfile(identity, profile)) return { kind: "denied", reason: "not authorized for this experience" };
    return { kind: "ok", value: matchesExperienceScope(experience, context, identity, false) ? [experience] : [] };
  },
};

export async function fixtureAcceptance(input: AcceptanceInput, port: ArchivePort): Promise<AcceptanceDecision> {
  const { goal, candidate, evidence, ot, archive } = input;
  const current = evidence.filter((item) => sameCandidate(item, candidate));
  if (goal.ownerId !== candidate.ownerId || goal.goalId !== candidate.goalId || goal.revision !== candidate.revision
    || !isSha256(candidate.candidateSha256) || goal.requiredTestIds.length === 0
    || !goal.requiredTestIds.every((id) => current.some((item) => item.testId === id)
      && current.filter((item) => item.testId === id).every((item) => item.verdict === "PASS"))) {
    return { ...candidate, state: "blocked", reason: "evidence" };
  }
  if (!sameCandidate(ot, candidate) || ot.verdict !== "PASS" || ot.evaluatorId === input.producerId
    || ot.evidenceIds.length === 0 || !ot.evidenceIds.every((id) => current.some((item) =>
      item.id === id && item.verdict === "PASS" && item.submittedBy === ot.evaluatorId))) {
    return { ...candidate, state: "blocked", reason: "independent-ot" };
  }
  if (goal.archiveRequired && (!archive || !sameCandidate(archive.request.manifest, candidate)
    || !await confirmOwnerArchive(port, archive.request, archive.receipt))) {
    return { ...candidate, state: "blocked", reason: "required-archive" };
  }
  return { ...candidate, state: "accepted", acceptanceRef: "fixture:acceptance" };
}

export function fixtureFixedReport(decision: AcceptanceDecision) {
  if (decision.state !== "accepted") return undefined;
  const { ownerId, goalId, revision, candidateSha256, acceptanceRef } = decision;
  return {
    ownerId, goalId, revision, candidateSha256, acceptanceRef, delivery: "pending",
    reportSha256: sha256(new TextEncoder().encode("Synthetic I01 completion report\n")),
  } as const;
}
