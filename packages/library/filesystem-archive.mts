// 소유자별 보관 요청을 파일시스템에 기록하고 원본을 다시 대조해 영수증을 반환한다.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, toNamespacedPath } from "node:path";
import {
  archiveFilesMatch, archiveManifestMatches, archiveReceiptMatches, sha256,
  validArchiveReference, type ArchiveManifest, type ArchivePort, type ArchiveReceipt,
  type ArchiveRequest, type ArchiveResult, type ArchiveSink,
} from "../../contracts/archive-v1.mts";
import type { OwnerId } from "../../contracts/draft.mts";
import { createWikiStore, type WikiStore } from "./wiki-store.mts";

export type FilesystemArchivePort = ArchivePort & {
  readOriginal(request: ArchiveRequest, receipt: ArchiveReceipt, path: string): Promise<Uint8Array | undefined>;
  /** Curated notes kept beside the archive in the same library root. */
  readonly wiki: WikiStore;
};
type ArchiveBinding = Readonly<ArchiveSink> & { readonly root: string };
class UnsafeArchivePath extends Error {}

const encoder = new TextEncoder();
const keyOf = (fields: readonly string[]) => sha256(encoder.encode(JSON.stringify(fields)));
const nativeCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

function samePath(left: string, right: string) {
  return process.platform === "win32"
    ? left.toUpperCase() === right.toUpperCase()
    : left === right;
}

async function directoryExists(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: unknown) => {
    if (nativeCode(error) !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return false;
  if (!info.isDirectory() || !samePath(await realpath(path), path)) throw new UnsafeArchivePath();
  return true;
}

async function requireDirectory(path: string): Promise<void> {
  if (!await directoryExists(path)) throw new Error("Archive directory is missing");
}

async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (nativeCode(error) !== "EEXIST") throw error;
  });
  await requireDirectory(path);
}

async function writeNew(path: string, data: Uint8Array): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function readPlain(path: string, expectedSize?: number): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink > 1 || !samePath(await realpath(path), path)) {
    throw new UnsafeArchivePath();
  }
  if (expectedSize !== undefined && info.size !== expectedSize) throw new Error("Archive size mismatch");
  const file = await open(path, "r");
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink > 1) {
      throw new UnsafeArchivePath();
    }
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function readRecord<T>(path: string): Promise<T> {
  return JSON.parse((await readPlain(path)).toString("utf8")) as T;
}

async function publishDirectory(
  parent: string, destination: string, populate: (stage: string) => Promise<void>,
): Promise<void> {
  await requireDirectory(parent);
  if (await directoryExists(destination)) return;

  // Windows SMB staging may exceed the Win32 legacy path limit.
  const temporary = await mkdtemp(toNamespacedPath(join(parent, ".stage-")));
  const stage = join(parent, basename(temporary));
  try {
    await populate(stage);
    await requireDirectory(parent);
    if (await directoryExists(destination)) return;
    try {
      await rename(stage, destination);
    } catch (error) {
      // SMB can return access denied for a collision. The caller checks the stored identity.
      if (!await directoryExists(destination)) throw error;
    }
  } finally {
    // Reconcile a failed rename before removing only this invocation's stage.
    if (await directoryExists(stage)) {
      const actual = await realpath(stage);
      if (!samePath(dirname(actual), parent) || !samePath(actual, stage)) throw new UnsafeArchivePath();
      await rm(stage, { recursive: true });
    }
  }
}

async function verifyOriginals(root: string, manifest: ArchiveManifest): Promise<void> {
  const files = new Map(manifest.files.map((file) => [file.path, file]));
  const directories = new Set<string>();
  for (const { path } of manifest.files) {
    for (let index = path.indexOf("/"); index !== -1; index = path.indexOf("/", index + 1)) {
      directories.add(path.slice(0, index));
    }
  }
  let fileCount = 0;
  async function verify(directory: string, prefix: string): Promise<void> {
    await requireDirectory(directory);
    const names = new Set<string>();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      // macOS SMB directory listings can return decomposed Unicode names.
      const normalized = entry.name.normalize("NFC");
      if (names.has(normalized)) throw new Error("Duplicate normalized archive entry");
      names.add(normalized);
      const relative = prefix + normalized;
      const path = join(directory, normalized);
      if (directories.has(relative) && entry.isDirectory()) {
        await verify(path, relative + "/");
        continue;
      }
      const spec = files.get(relative);
      if (!spec || !entry.isFile()) throw new Error("Unexpected archive entry");
      const bytes = await readPlain(path, spec.size);
      if (bytes.byteLength !== spec.size || sha256(bytes) !== spec.sha256) {
        throw new Error("Stored archive bytes differ");
      }
      fileCount++;
    }
  }
  await verify(root, "");
  if (fileCount !== files.size) throw new Error("Some archive originals are missing");
}

function sameRequest(left: ArchiveRequest, right: ArchiveRequest): boolean {
  return left.requestRef === right.requestRef
    && left.manifest.manifestSha256 === right.manifest.manifestSha256;
}

const conflict = (): ArchiveResult => ({
  state: "conflict", reason: "The archive key belongs to a different request or bytes",
});
const denied = (reason: string): ArchiveResult => ({ state: "denied", reason });
const unknown = (request: ArchiveRequest): ArchiveResult => ({
  state: "unknown", requestRef: request.requestRef, reason: "Storage has no corroborated result for this request",
});

export function createFilesystemArchivePort(
  binding: ArchiveBinding, authorizedOwnerId: OwnerId,
): FilesystemArchivePort {
  if (binding.ownerId !== authorizedOwnerId
    || !validArchiveReference(binding.ownerId) || !validArchiveReference(binding.sinkId)
    || (binding.kind !== "synthetic" && binding.kind !== "owner-nas" && binding.kind !== "owner-local") || !isAbsolute(binding.root)) {
    throw new Error("Invalid or unauthorized archive binding");
  }
  const sink = Object.freeze({ ownerId: binding.ownerId, kind: binding.kind, sinkId: binding.sinkId });
  const root = resolve(binding.root);
  const store = join(root, ".agent-one-archive-v1");
  const scope = join(store, keyOf([sink.ownerId, sink.kind, sink.sinkId]));

  function valid(request: ArchiveRequest): boolean {
    return validArchiveReference(request?.requestRef) && archiveManifestMatches(request.manifest)
      && request.manifest.ownerId === sink.ownerId;
  }

  function slotFor(request: ArchiveRequest): string {
    return join(scope, keyOf([request.manifest.idempotencyKey]));
  }

  async function readClaim(request: ArchiveRequest, slot: string): Promise<ArchiveRequest | undefined> {
    await requireDirectory(root);
    for (const directory of [store, scope, slot]) {
      if (!await directoryExists(directory)) return undefined;
    }
    const claim = await readRecord<ArchiveRequest>(join(slot, "request.json"));
    if (!valid(claim) || claim.manifest.idempotencyKey !== request.manifest.idempotencyKey) {
      throw new Error("Invalid archive claim");
    }
    return claim;
  }

  async function observe(request: ArchiveRequest): Promise<ArchiveResult> {
    const slot = slotFor(request);
    const claim = await readClaim(request, slot);
    if (!claim) return unknown(request);
    if (!sameRequest(claim, request)) return conflict();
    const revision = join(slot, "revision");
    if (!await directoryExists(revision)) {
      return { state: "pending", requestRef: request.requestRef, reason: "Request recorded; revision not corroborated" };
    }

    const receipt = await readRecord<ArchiveReceipt>(join(revision, "receipt.json"));
    if (!archiveReceiptMatches(claim, sink, receipt)) return unknown(request);
    await verifyOriginals(join(revision, "originals"), claim.manifest);
    return { state: "verified", receipt };
  }

  async function lookup(request: ArchiveRequest): Promise<ArchiveResult> {
    if (!valid(request)) return denied("Invalid request for this owner and sink");
    const snapshot = structuredClone(request);
    try {
      return await observe(snapshot);
    } catch (error) {
      return error instanceof UnsafeArchivePath ? denied("Unsafe archive storage path") : unknown(snapshot);
    }
  }

  return {
    sink,
    lookup,
    async readOriginal(request, receipt, path) {
      if (!valid(request)) return undefined;
      const snapshot = structuredClone(request);
      const expected = structuredClone(receipt);
      try {
        if (!archiveReceiptMatches(snapshot, sink, expected)) return undefined;
        const observed = await lookup(snapshot);
        if (observed.state !== "verified" || observed.receipt.receiptRef !== expected.receiptRef) return undefined;
        const file = snapshot.manifest.files.find((entry) => entry.path === path);
        if (!file) return undefined;
        let parent = join(slotFor(snapshot), "revision", "originals");
        await requireDirectory(parent);
        const parts = file.path.split("/");
        const name = parts.pop()!;
        for (const part of parts) {
          parent = join(parent, part);
          await requireDirectory(parent);
        }
        const bytes = await readPlain(join(parent, name), file.size);
        return bytes.byteLength === file.size && sha256(bytes) === file.sha256 ? bytes : undefined;
      } catch {
        return undefined;
      }
    },
    async capture(request, files) {
      if (!valid(request)) return denied("Invalid request for this owner and sink");
      const snapshot = structuredClone(request);
      const bytes = new Map([...files].map(([path, data]) => [path, Buffer.from(data)]));
      const slot = slotFor(snapshot);
      const manifest = snapshot.manifest;
      const contentsMatch = archiveFilesMatch(manifest, bytes);
      try {
        let claim = await readClaim(snapshot, slot);
        if (claim && !sameRequest(claim, snapshot)) return conflict();
        if (!contentsMatch) {
          return claim ? conflict() : denied("Originals and attachments differ from the manifest");
        }

        if (!claim) {
          await ensureDirectory(store);
          await ensureDirectory(scope);
          await publishDirectory(scope, slot, async (stage) => {
            await writeNew(join(stage, "request.json"), encoder.encode(JSON.stringify(snapshot)));
          });
          claim = await readClaim(snapshot, slot);
          if (!claim) return unknown(snapshot);
          if (!sameRequest(claim, snapshot)) return conflict();
        }

        const revision = join(slot, "revision");
        await publishDirectory(slot, revision, async (stage) => {
          const originals = join(stage, "originals");
          await ensureDirectory(originals);
          for (const { path } of manifest.files) {
            const parts = path.split("/");
            const name = parts.pop()!;
            let parent = originals;
            for (const part of parts) {
              parent = join(parent, part);
              await ensureDirectory(parent);
            }
            await writeNew(join(parent, name), bytes.get(path)!);
          }
          await verifyOriginals(originals, manifest);
          const receipt: ArchiveReceipt = {
            version: manifest.version, goalId: manifest.goalId, revision: manifest.revision,
            candidateSha256: manifest.candidateSha256, idempotencyKey: manifest.idempotencyKey,
            manifestSha256: manifest.manifestSha256, requestRef: snapshot.requestRef,
            sink, receiptRef: "archive:" + randomUUID(),
          };
          await writeNew(join(stage, "receipt.json"), encoder.encode(JSON.stringify(receipt)));
        });
      } catch {
        // On lost responses or uncertain SMB failures only the original request is read back.
        // Its incomplete or missing state must never be promoted to a receipt.
      }
      const observed = await lookup(snapshot);
      return !contentsMatch && (observed.state === "verified" || observed.state === "pending") ? conflict() : observed;
    },
    wiki: createWikiStore(root),
  };
}
