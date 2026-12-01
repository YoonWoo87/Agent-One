import {
  isSha256,
  type ArchiveManifest,
  type ArchiveReceipt,
  type GoalId,
  type OwnerId,
} from "../draft.mts";

export function isSyntheticOwner(value: unknown): value is OwnerId {
  return value === "owner:synthetic" || value === "owner:other";
}

function isSyntheticGoal(value: unknown): value is GoalId {
  return value === "goal:synthetic";
}

const ownerId = "owner:synthetic";
const goalId = "goal:synthetic";
const candidateSha256 = "a".repeat(64);
const manifestSha256 = "b".repeat(64);
const fileSha256 = "c".repeat(64);

if (!isSyntheticOwner(ownerId) || !isSyntheticGoal(goalId) ||
    !isSha256(candidateSha256) || !isSha256(manifestSha256) || !isSha256(fileSha256)) {
  throw new Error("Invalid synthetic archive fixture");
}

export const manifest: ArchiveManifest = {
  ownerId,
  goalId,
  revision: 1,
  candidateSha256,
  idempotencyKey: "archive:synthetic:1",
  manifestSha256,
  files: [{ path: "synthetic.txt", sha256: fileSha256, size: 12 }],
};

export function syntheticArchiveReceipt(request: ArchiveManifest): ArchiveReceipt {
  const { files: _files, ...binding } = request;
  return { ...binding, state: "verified", sink: "synthetic", receiptRef: "fixture:archive:1" };
}

export function receiptMatchesRequest(
  request: ArchiveManifest,
  receipt: ArchiveReceipt,
  expectedSink: "synthetic" | "owner-nas",
): boolean {
  return receipt.state === "verified"
    && receipt.sink === expectedSink
    && receipt.ownerId === request.ownerId
    && receipt.goalId === request.goalId
    && receipt.revision === request.revision
    && receipt.candidateSha256 === request.candidateSha256
    && receipt.manifestSha256 === request.manifestSha256
    && receipt.idempotencyKey === request.idempotencyKey;
}
