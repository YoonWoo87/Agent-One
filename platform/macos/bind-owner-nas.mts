import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { validArchiveReference, type ArchivePort, type ArchiveReceipt, type ArchiveRequest, type ArchiveResult } from "../../contracts/archive-v1.mts";
import type { BoundaryResult, OwnerId } from "../../contracts/draft.mts";

type LibraryScope = { ownerId: OwnerId; libraryId: string };
type MacMount = {
  mountPoint: string;
  host: string;
  share: string;
  account: string;
};
export type MacOwnerNasBinding = LibraryScope & MacMount & { sinkId: string; project: string };
type ReadableArchive = ArchivePort & {
  readOriginal(request: ArchiveRequest, receipt: ArchiveReceipt, path: string): Promise<Uint8Array | undefined>;
};
type ArchiveFactory = (binding: ArchivePort["sink"] & { root: string }, owner: OwnerId) => ReadableArchive;
class MountUnavailable extends Error {}

export function mountMatches(output: string, expected: MacMount): boolean {
  const suffix = ` on ${expected.mountPoint} (smbfs`;
  const matches = output.split("\n").filter((row) => row.includes(suffix)
    && /^[,)]/.test(row.slice(row.indexOf(suffix) + suffix.length)));
  if (matches.length !== 1) return false;
  const source = matches[0].slice(0, matches[0].indexOf(suffix));
  const parsed = /^\/\/([^@/]+)@([^/]+)\/([^/]+)$/.exec(source);
  if (!parsed) return false;
  try {
    return decodeURIComponent(parsed[1]) === expected.account
      && parsed[2].toLowerCase() === expected.host.toLowerCase()
      && decodeURIComponent(parsed[3]) === expected.share;
  } catch {
    return false;
  }
}

function validMount(configured: MacMount): boolean {
  return /^[a-z0-9][a-z0-9 -]*$/i.test(configured.share)
    && configured.mountPoint === `/Volumes/${configured.share}`
    && /^[a-z0-9.-]+$/i.test(configured.host) && validArchiveReference(configured.account);
}

export async function withMacSmbMount<T>(configuration: MacMount, use: (device: number) => Promise<T>): Promise<T> {
  const configured = structuredClone(configuration);
  if (process.platform !== "darwin" || !validMount(configured)) throw new MountUnavailable();
  const check = () => {
    const output = execFileSync("/sbin/mount", ["-t", "smbfs"], { encoding: "utf8", timeout: 5000 });
    if (!mountMatches(output, configured)) throw new MountUnavailable();
  };
  check();
  const mount = await open(configured.mountPoint, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const pinned = await mount.stat();
    const current = await lstat(configured.mountPoint);
    check();
    if (current.dev !== pinned.dev || current.ino !== pinned.ino
      || (await realpath(configured.mountPoint)) !== configured.mountPoint
      || (await lstat("/Volumes")).dev === pinned.dev) throw new MountUnavailable();
    const output = await use(pinned.dev);
    check();
    const after = await lstat(configured.mountPoint);
    if (after.dev !== pinned.dev || after.ino !== pinned.ino) throw new MountUnavailable();
    return output;
  } finally {
    await mount.close();
  }
}

export function bindMacOwnerNas(
  caller: LibraryScope, configured: MacOwnerNasBinding | undefined, create: ArchiveFactory,
): BoundaryResult<ReadableArchive> {
  if (!configured) return { kind: "unknown", reason: "No approved Mac SMB destination configured" };
  const binding = structuredClone(configured);
  if (![caller.ownerId, caller.libraryId, binding.sinkId].every(validArchiveReference)
    || binding.ownerId !== caller.ownerId || binding.libraryId !== caller.libraryId
    || !validMount(binding) || !/^[a-z0-9][a-z0-9_-]*$/i.test(binding.project)) {
    return { kind: "denied", reason: "The Mac NAS destination is outside the authorized scope" };
  }
  if (process.platform !== "darwin") return { kind: "unsupported", reason: "Mac SMB verification required" };
  const root = join(binding.mountPoint, binding.project);
  const port = create({ ownerId: caller.ownerId, sinkId: binding.sinkId, kind: "owner-nas", root }, caller.ownerId);
  async function observe<T>(use: () => Promise<T>): Promise<T> {
    return withMacSmbMount(binding, async (device) => {
      const project = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const pinned = await project.stat();
        const checkProject = async () => {
          const entry = await lstat(root);
          if (!entry.isDirectory() || entry.dev !== device || entry.dev !== pinned.dev
            || entry.ino !== pinned.ino || await realpath(root) !== root) throw new MountUnavailable();
        };
        await checkProject();
        const output = await use();
        await checkProject();
        return output;
      } finally {
        await project.close();
      }
    });
  }
  async function access(request: ArchiveRequest, use: (snapshot: ArchiveRequest) => Promise<ArchiveResult>): Promise<ArchiveResult> {
    if (request.manifest.ownerId !== binding.ownerId || !validArchiveReference(request.requestRef)) {
      return { state: "denied", reason: "Archive request does not match its owner binding" };
    }
    const snapshot = structuredClone(request);
    try {
      return await observe(() => use(snapshot));
    } catch {
      return { state: "unknown", requestRef: snapshot.requestRef, reason: "Approved Mac SMB destination could not be confirmed" };
    }
  }
  return { kind: "ok", value: {
    sink: port.sink,
    lookup(request) { return access(request, (snapshot) => port.lookup(snapshot)); },
    capture(request, files) {
      const originals = new Map([...files].map(([path, value]) => [path, Buffer.from(value)]));
      return access(request, (snapshot) => port.capture(snapshot, originals));
    },
    async readOriginal(request, receipt, path) {
      if (request.manifest.ownerId !== binding.ownerId) return;
      const snapshot = structuredClone(request);
      const issued = structuredClone(receipt);
      try {
        return await observe(() => port.readOriginal(snapshot, issued, path));
      } catch {
        return undefined;
      }
    },
  } };
}
