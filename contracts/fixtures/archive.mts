import { type GoalId, type OwnerId } from "../draft.mts";
import {
  archiveFilesMatch, archiveManifestMatches, buildArchiveManifest, sha256, validArchiveReference,
  type ArchivePort, type ArchiveReceipt, type ArchiveRequest, type ArchiveResult, type ArchiveSink,
} from "../archive-v1.mts";

export function isSyntheticOwner(value: unknown): value is OwnerId {
  return value === "owner:synthetic" || value === "owner:other";
}

function isSyntheticGoal(value: unknown): value is GoalId {
  return value === "goal:synthetic";
}

const ownerId = "owner:synthetic";
const goalId = "goal:synthetic";
if (!isSyntheticOwner(ownerId) || !isSyntheticGoal(goalId)) {
  throw new Error("Invalid synthetic archive fixture");
}

const encoder = new TextEncoder();
export const originals = new Map([
  ["보고서.txt", encoder.encode("synthetic report\r\n")],
  ["첨부/원본.txt", encoder.encode("synthetic attachment\n")],
]);
export const manifest = buildArchiveManifest({
  ownerId,
  goalId,
  revision: 1,
  candidateSha256: sha256(encoder.encode("synthetic candidate")),
  idempotencyKey: "archive:synthetic:1",
  files: [...originals].map(([path, bytes]) => ({ path, size: bytes.byteLength, sha256: sha256(bytes) })),
});
export const request: ArchiveRequest = { manifest, requestRef: "fixture:request:1" };
export const syntheticSink: ArchiveSink = { ownerId, sinkId: "fixture:sink:1", kind: "synthetic" };

export function createSyntheticArchivePort(sink: ArchiveSink = syntheticSink): ArchivePort {
  // Memory-only sample for both callers. No NAS or identity provider is involved.
  const receipts = new Map<string, ArchiveReceipt>();
  function lookup(request: ArchiveRequest): ArchiveResult {
    const { manifest, requestRef } = request;
    if (manifest.ownerId !== sink.ownerId || !validArchiveReference(requestRef) || !archiveManifestMatches(manifest)) {
      return { state: "denied", reason: "invalid request for this sink" };
    }
    const prior = receipts.get(manifest.idempotencyKey);
    if (!prior) return { state: "unknown", requestRef, reason: "no recorded result" };
    if (prior.manifestSha256 !== manifest.manifestSha256 || prior.requestRef !== requestRef) {
      return { state: "conflict", reason: "same key with different manifest or request reference" };
    }
    return { state: "verified", receipt: prior };
  }
  return {
    sink,
    async lookup(request) {
      return lookup(request);
    },
    async capture(request, files) {
      const { manifest, requestRef } = request;
      const prior = lookup(request);
      if (prior.state === "conflict" || prior.state === "denied") return prior;
      if (!archiveFilesMatch(manifest, files)) {
        return prior.state === "verified"
          ? { state: "conflict", reason: "same key with different supplied bytes" }
          : { state: "denied", reason: "bytes do not match the manifest" };
      }
      if (prior.state === "verified") return prior;
      const { version, goalId, revision, candidateSha256, manifestSha256, idempotencyKey } = manifest;
      const receipt: ArchiveReceipt = {
        version, goalId, revision, candidateSha256, manifestSha256, idempotencyKey, requestRef, sink,
        receiptRef: `fixture:receipt:${requestRef}`,
      };
      receipts.set(idempotencyKey, receipt);
      return { state: "verified", receipt };
    },
  };
}
