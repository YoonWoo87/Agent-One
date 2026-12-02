import type { BoundaryResult, Candidate, ExperienceRecord, OwnerId, PrincipalId, ProfileBinding } from "./draft.mts";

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
    && record.source.ownerId === caller.ownerId && record.botId === profile.botId
    && (record.scope.kind === "project" ? record.scope.projectId === caller.projectId : allowRoleReuse);
}

export type ExecutionRequest = {
  candidate: Candidate;
  profile: ProfileIdentity;
  operationRef: string;
};
export type ExecutionReceipt = {
  runId: string;
  taskId: string;
  dispatchId: string;
  effective: { kind: "observed"; model: string; effort: string } | { kind: "unproven" };
};

// Shape for M04 coordination. Native CLI/provider ports are decided in M04.
export interface ExecutionPortDraft {
  start(caller: CallerContext, request: ExecutionRequest): Promise<BoundaryResult<ExecutionReceipt>>;
  lookup(caller: CallerContext, request: ExecutionRequest): Promise<BoundaryResult<ExecutionReceipt>>;
}
