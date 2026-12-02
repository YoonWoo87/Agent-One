import type {
  ArchiveReceipt, ArchiveRequest, BoundaryResult, Candidate, Evidence, ExperienceRecord, GoalContract,
  OfficialReport, OtVerdict, OwnerId, PrincipalId, ProfileBinding,
} from "./draft.mts";

export type ProfileIdentity = Pick<ProfileBinding, "ownerId" | "roleId" | "botId">;
export type CallerContext = { ownerId: OwnerId; principalId: PrincipalId; projectId: string };
export type LegacyBotAlias = { ownerId: OwnerId; alias: string; target: ProfileIdentity };

export function sameProfile(left: ProfileIdentity, right: ProfileIdentity): boolean {
  return left.ownerId === right.ownerId && left.roleId === right.roleId && left.botId === right.botId;
}

export function resolveLegacyBot(
  ownerId: OwnerId, alias: string, aliases: readonly LegacyBotAlias[],
): ProfileIdentity | undefined {
  const matches = aliases.filter((entry) => entry.ownerId === ownerId
    && entry.target.ownerId === ownerId && entry.alias === alias);
  return matches.length === 1 ? matches[0].target : undefined;
}

// Call only after authorizing the caller for this profile, project and use.
export function matchesExperienceScope(
  record: ExperienceRecord, caller: CallerContext, profile: ProfileIdentity, allowRoleReuse: boolean,
): boolean {
  return record.state === "verified" && caller.ownerId === profile.ownerId && record.ownerId === caller.ownerId
    && record.source.ownerId === caller.ownerId && record.roleId === profile.roleId && record.botId === profile.botId
    && (record.scope.kind === "project" ? record.scope.projectId === caller.projectId : allowRoleReuse);
}

export type ExecutionRequest = {
  candidate: Candidate;
  profile: ProfileIdentity;
  operationRef: string;
};
export type ExecutionReceipt = {
  operationRef: string;
  runId: string;
  taskId: string;
  dispatchId: string;
  effective: { kind: "observed"; model: string; effort: string } | { kind: "unproven" };
  worker:
    | { state: "active" }
    | { state: "settled"; outcome: "succeeded" | "failed" | "cancelled" };
};

export type ExecutionResult =
  | { kind: "ok"; value: ExecutionReceipt }
  | { kind: "pending" | "unknown"; operationRef: string; reason: string }
  | { kind: "denied" | "conflict" | "unsupported"; reason: string };

// Both calls use the original owner/project, candidate, profile and operationRef.
export interface ExecutionPortDraft {
  start(caller: CallerContext, request: ExecutionRequest): Promise<ExecutionResult>;
  lookup(caller: CallerContext, request: ExecutionRequest): Promise<ExecutionResult>;
}

export interface ProfilePortDraft {
  resolve(caller: CallerContext, identity: ProfileIdentity): Promise<BoundaryResult<ProfileBinding>>;
}

export interface ExperiencePortDraft {
  listVerified(caller: CallerContext, profile: ProfileIdentity): Promise<BoundaryResult<readonly ExperienceRecord[]>>;
}

export type AcceptanceInput = {
  goal: GoalContract;
  candidate: Candidate;
  producerId: PrincipalId;
  evidence: readonly Evidence[];
  ot: OtVerdict;
  archive?: { request: ArchiveRequest; receipt: ArchiveReceipt };
};

export type AcceptanceDecision = Candidate & (
  | { state: "accepted"; acceptanceRef: string }
  | { state: "blocked"; reason: "evidence" | "independent-ot" | "required-archive" }
);

export type FixedReport = Extract<OfficialReport, { delivery: "pending" }>;
export type ReportRequest = { report: FixedReport; operationRef: string };

export interface ReportPortDraft {
  deliver(caller: CallerContext, request: ReportRequest): Promise<OfficialReport>;
  lookup(caller: CallerContext, request: ReportRequest): Promise<OfficialReport>;
}

export type RuntimeHandoffDraft = {
  coreCommit: string;
  contractRef: string;
  os: "macos" | "windows";
  architecture: "arm64" | "x64";
  nodeVersion: string;
  orcaVersion: string;
};
