export const draftVersion = "m02-draft" as const;

export type Identifier<Kind extends string> = string & { readonly __brand: Kind };
export type OwnerId = Identifier<"owner">;
export type GoalId = Identifier<"goal">;
export type PrincipalId = Identifier<"principal">;
export type EvidenceId = Identifier<"evidence">;
export type Sha256 = Identifier<"sha256">;

export function isSha256(value: unknown): value is Sha256 {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export type GoalRevision = {
  ownerId: OwnerId;
  goalId: GoalId;
  revision: number;
};

export type Candidate = GoalRevision & { candidateSha256: Sha256 };

export type GoalContract = GoalRevision & {
  objective: string;
  requiredTestIds: readonly [string, ...string[]];
  archiveRequired: boolean;
};

export type TestVerdict = "PASS" | "FAIL" | "UNPROVEN" | "NOT_RUN";

export type Evidence = Candidate & {
  id: EvidenceId;
  testId: string;
  submittedBy: PrincipalId;
  environment: string;
  expected: string;
  observed: string;
  sourceRef: string;
  verdict: TestVerdict;
};

export type OtVerdict = Candidate & {
  evaluatorId: PrincipalId;
  verdict: TestVerdict;
  evidenceIds: readonly [EvidenceId, ...EvidenceId[]];
};

export type ArchiveManifest = Candidate & {
  idempotencyKey: string;
  manifestSha256: Sha256;
  files: readonly [{ path: string; sha256: Sha256; size: number }, ...{ path: string; sha256: Sha256; size: number }[]];
};

export type ArchiveReceipt = Candidate & {
  idempotencyKey: string;
  manifestSha256: Sha256;
} & (
  | { state: "verified"; sink: "synthetic" | "owner-nas"; receiptRef: string }
  | { state: "pending" | "unknown" | "denied"; reason: string }
);

export type OfficialReport = Candidate & {
  acceptanceRef: string;
  reportSha256: Sha256;
} & (
  | { delivery: "pending" }
  | { delivery: "unknown"; requestRef: string }
  | { delivery: "verified"; receiptRef: string }
  | { delivery: "denied"; reason: string }
);

export type ManagedEvent = Candidate & {
  eventId: string;
  kind: "candidate.submitted" | "archive.requested" | "report.requested";
};

export type OutboxEntry = {
  event: ManagedEvent;
  idempotencyKey: string;
} & (
  | { state: "pending" }
  | { state: "unknown"; requestRef: string }
  | { state: "verified"; receiptRef: string }
  | { state: "denied"; reason: string }
);

export type ExperienceRecord = {
  ownerId: OwnerId;
  id: string;
  botId: string;
  scope: { kind: "project"; projectId: string } | { kind: "role" };
  statement: string;
  source: Candidate;
} & (
  | { state: "candidate" }
  | { state: "verified"; evidenceId: EvidenceId }
  | { state: "withdrawn"; reason: string }
);

export type ProfileBinding = {
  ownerId: OwnerId;
  roleId: "secretary" | "software_pm" | "ui_ux_pm" | "audit_pm" | "quant_pm" | "technical_research" | "ot" | "wiki";
  botId: string;
  displayName: string;
  provider: string;
  model: string;
  effort: string;
  memoryRef: string;
};

export type Compatibility = {
  os: "macos" | "windows";
  architecture: "arm64" | "x64";
  orcaVersion: string;
  provider: string;
  surface: string;
  capability: string;
  enforcement: "hard" | "observed" | "not_available" | "unproven";
  state: "verified" | "unverified" | "incompatible" | "degraded";
  sourceRef: string;
  evidenceRef: string;
};

export type BoundaryResult<Value> =
  | { kind: "ok"; value: Value }
  | { kind: "pending" | "unknown" | "denied" | "conflict" | "unsupported"; reason: string };
