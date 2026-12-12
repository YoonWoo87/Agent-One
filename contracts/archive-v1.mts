import { createHash } from "node:crypto";
import { isSha256, type Candidate, type OwnerId, type Sha256 } from "./draft.mts";

export const archiveVersion = "agent-one.archive.v1" as const;

export type ArchiveFile = { path: string; sha256: Sha256; size: number };
export type ArchiveManifestInput = Candidate & {
  idempotencyKey: string;
  files: readonly ArchiveFile[];
};
export type ArchiveManifest = ArchiveManifestInput & {
  version: typeof archiveVersion;
  manifestSha256: Sha256;
};
export type ArchiveRequest = { manifest: ArchiveManifest; requestRef: string };
export type ArchiveSink = { ownerId: OwnerId; kind: "owner-nas" | "owner-local" | "synthetic"; sinkId: string };

// The owner chose this library location at installation: their NAS or a folder on this PC.
export function isOwnerArchiveKind(kind: unknown): kind is "owner-nas" | "owner-local" {
  return kind === "owner-nas" || kind === "owner-local";
}
export type ArchiveReceipt = Omit<Candidate, "ownerId"> & {
  version: typeof archiveVersion;
  idempotencyKey: string;
  requestRef: string;
  manifestSha256: Sha256;
  sink: ArchiveSink;
  receiptRef: string;
};
export type ArchiveResult =
  | { state: "verified"; receipt: ArchiveReceipt }
  | { state: "pending" | "unknown"; requestRef: string; reason: string }
  | { state: "conflict" | "denied"; reason: string };

// The caller obtains this port from its authenticated owner and configured sink.
export interface ArchivePort {
  readonly sink: ArchiveSink;
  capture(request: ArchiveRequest, files: ReadonlyMap<string, Uint8Array>): Promise<ArchiveResult>;
  lookup(request: ArchiveRequest): Promise<ArchiveResult>;
}

export function sha256(bytes: Uint8Array): Sha256 {
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (!isSha256(digest)) throw new Error("Invalid SHA-256 digest");
  return digest;
}

export function validArchiveReference(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value === value.trim() && value.isWellFormed()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function canonicalPath(path: string): string {
  if (!path.isWellFormed()) throw new Error("Invalid Unicode archive path");
  const parts = path.normalize("NFC").split("/");
  for (const part of parts) {
    const basename = part.split(".", 1)[0].trimEnd();
    if (!part || part === "." || part === ".." || /^[ ]|[. ]$/u.test(part)
      || /[<>:"\\|?*\u0000-\u001f\u007f]/u.test(part)
      || /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(basename)) {
      throw new Error("Unsafe archive path");
    }
  }
  return parts.join("/");
}

export function buildArchiveManifest(input: ArchiveManifestInput): ArchiveManifest {
  const { ownerId, goalId, revision, candidateSha256, idempotencyKey } = input;
  if (![ownerId, goalId, idempotencyKey].every(validArchiveReference)
    || !Number.isSafeInteger(revision) || revision < 1 || !isSha256(candidateSha256)
    || input.files.length === 0) {
    throw new Error("Invalid archive manifest identity");
  }
  const files = input.files.map(({ path, sha256: hash, size }) => {
    if (!isSha256(hash) || !Number.isSafeInteger(size) || size < 0) {
      throw new Error("Invalid archive file size or digest");
    }
    return { path: canonicalPath(path), sha256: hash, size };
  }).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);

  const names = new Set<string>();
  const directories = new Map<string, string>();
  for (const file of files) {
    const folded = file.path.toUpperCase();
    if (names.has(folded) || directories.has(folded)) throw new Error("Conflicting archive paths");
    names.add(folded);
    const parts = file.path.split("/");
    for (let index = 1; index < parts.length; index++) {
      const directory = parts.slice(0, index).join("/");
      const key = directory.toUpperCase();
      const prior = directories.get(key);
      if (names.has(key) || (prior !== undefined && prior !== directory)) {
        throw new Error("Conflicting archive paths");
      }
      directories.set(key, directory);
    }
  }
  const payload = [
    archiveVersion, ownerId, goalId, revision, candidateSha256, idempotencyKey,
    files.map(({ path, size, sha256: hash }) => [path, size, hash]),
  ];
  const manifestSha256 = sha256(new TextEncoder().encode(JSON.stringify(payload)));
  return { version: archiveVersion, ownerId, goalId, revision, candidateSha256, idempotencyKey, files, manifestSha256 };
}

export function archiveManifestMatches(manifest: ArchiveManifest): boolean {
  try {
    const canonical = buildArchiveManifest(manifest);
    return manifest.version === canonical.version && manifest.manifestSha256 === canonical.manifestSha256
      && canonical.files.every((file, index) => file.path === manifest.files[index]?.path);
  } catch {
    return false;
  }
}

export function archiveFilesMatch(manifest: ArchiveManifest, files: ReadonlyMap<string, Uint8Array>): boolean {
  return archiveManifestMatches(manifest) && manifest.files.length === files.size
    && manifest.files.every((file) => {
      const bytes = files.get(file.path);
      return bytes !== undefined && bytes.byteLength === file.size && sha256(bytes) === file.sha256;
    });
}

// Matching fields alone does not establish who issued the receipt.
export function archiveReceiptMatches(request: ArchiveRequest, sink: ArchiveSink, receipt: ArchiveReceipt): boolean {
  const { manifest, requestRef } = request;
  return archiveManifestMatches(manifest)
    && validArchiveReference(requestRef) && receipt.requestRef === requestRef
    && validArchiveReference(receipt.receiptRef) && validArchiveReference(sink.sinkId)
    && sink.ownerId === manifest.ownerId && receipt.sink.ownerId === sink.ownerId
    && receipt.sink.kind === sink.kind && receipt.sink.sinkId === sink.sinkId
    && receipt.version === manifest.version && receipt.goalId === manifest.goalId
    && receipt.revision === manifest.revision && receipt.candidateSha256 === manifest.candidateSha256
    && receipt.idempotencyKey === manifest.idempotencyKey && receipt.manifestSha256 === manifest.manifestSha256;
}

export async function confirmOwnerArchive(
  port: ArchivePort, request: ArchiveRequest, receipt: ArchiveReceipt,
): Promise<boolean> {
  if (!isOwnerArchiveKind(port.sink.kind) || !archiveReceiptMatches(request, port.sink, receipt)) return false;
  const observed = await port.lookup(request);
  return observed.state === "verified" && archiveReceiptMatches(request, port.sink, observed.receipt)
    && observed.receipt.receiptRef === receipt.receiptRef;
}
