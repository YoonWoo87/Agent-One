import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { validArchiveReference, type ArchivePort, type ArchiveReceipt, type ArchiveRequest, type ArchiveResult } from "../../contracts/archive-v1.mts";
import type { BoundaryResult, OwnerId } from "../../contracts/draft.mts";
import type { WikiStore } from "../../packages/library/wiki-store.mts";

type LibraryScope = { ownerId: OwnerId; libraryId: string };
type MacMount = {
  mountPoint: string;
  host: string;
  share: string;
  account: string;
};
export type MacOwnerNasBinding = LibraryScope & MacMount & { sinkId: string; project: string };
// A library kept in a folder on this Mac instead of a NAS, chosen at installation.
export type MacOwnerLocalBinding = LibraryScope & { location: "local"; sinkId: string; localRoot: string };
type ReadableArchive = ArchivePort & {
  readOriginal(request: ArchiveRequest, receipt: ArchiveReceipt, path: string): Promise<Uint8Array | undefined>;
  readonly wiki?: WikiStore;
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

function validLocalRoot(root: unknown): root is string {
  return typeof root === "string" && root.isWellFormed() && posix.isAbsolute(root) && root.length > 1
    && posix.normalize(root) === root && !root.endsWith("/") && !/[\u0000-\u001f\u007f]/u.test(root);
}

// Pin the owner's private local library directory while it is used.
async function withMacLocalLibrary<T>(root: string, use: () => Promise<T>): Promise<T> {
  if (process.platform !== "darwin" || !validLocalRoot(root)) throw new MountUnavailable();
  const folder = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const pinned = await folder.stat();
    const check = async () => {
      const entry = await lstat(root);
      if (!entry.isDirectory() || entry.dev !== pinned.dev || entry.ino !== pinned.ino
        || entry.uid !== process.getuid!() || (entry.mode & 0o022) || await realpath(root) !== root) {
        throw new MountUnavailable();
      }
    };
    await check();
    const output = await use();
    await check();
    return output;
  } finally {
    await folder.close();
  }
}

// Confirm the configured library location for the doctor report.
export async function confirmMacLibrary(configured: MacOwnerNasBinding | MacOwnerLocalBinding): Promise<"nas" | "local"> {
  if ("location" in configured && configured.location === "local") {
    await withMacLocalLibrary(configured.localRoot, async () => true);
    return "local";
  }
  await withMacSmbMount(configured as MacOwnerNasBinding, async () => true);
  return "nas";
}

function bindMacOwnerLocal(
  caller: LibraryScope, configured: MacOwnerLocalBinding, create: ArchiveFactory,
): BoundaryResult<ReadableArchive> {
  const binding = structuredClone(configured);
  if (![caller.ownerId, caller.libraryId, binding.sinkId].every(validArchiveReference)
    || binding.ownerId !== caller.ownerId || binding.libraryId !== caller.libraryId || !validLocalRoot(binding.localRoot)) {
    return { kind: "denied", reason: "The Mac local library is outside the authorized scope" };
  }
  if (process.platform !== "darwin") return { kind: "unsupported", reason: "Mac local library verification required" };
  const root = binding.localRoot;
  const port = create({ ownerId: caller.ownerId, sinkId: binding.sinkId, kind: "owner-local", root }, caller.ownerId);
  return { kind: "ok", value: guardedPort(binding.ownerId, port, (use) => withMacLocalLibrary(root, use),
    "Approved Mac local library could not be confirmed") };
}

export function bindMacOwnerNas(
  caller: LibraryScope, configured: MacOwnerNasBinding | MacOwnerLocalBinding | undefined, create: ArchiveFactory,
): BoundaryResult<ReadableArchive> {
  if (!configured) return { kind: "unknown", reason: "No approved Mac SMB destination configured" };
  if ("location" in configured && configured.location === "local") return bindMacOwnerLocal(caller, configured, create);
  if ("location" in configured && configured.location !== "nas") {
    return { kind: "denied", reason: "Choose nas or local as the library location" };
  }
  const binding = structuredClone(configured) as MacOwnerNasBinding;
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
  return { kind: "ok", value: guardedPort(binding.ownerId, port, observe, "Approved Mac SMB destination could not be confirmed") };
}

// Every storage access first confirms the owner and pins the configured location.
function guardedPort(
  ownerId: OwnerId, port: ReadableArchive, observe: <T>(use: () => Promise<T>) => Promise<T>, failure: string,
): ReadableArchive {
  async function access(request: ArchiveRequest, use: (snapshot: ArchiveRequest) => Promise<ArchiveResult>): Promise<ArchiveResult> {
    if (request.manifest.ownerId !== ownerId || !validArchiveReference(request.requestRef)) {
      return { state: "denied", reason: "Archive request does not match its owner binding" };
    }
    const snapshot = structuredClone(request);
    try {
      return await observe(() => use(snapshot));
    } catch {
      return { state: "unknown", requestRef: snapshot.requestRef, reason: failure };
    }
  }
  return {
    sink: port.sink,
    lookup(request) { return access(request, (snapshot) => port.lookup(snapshot)); },
    capture(request, files) {
      const originals = new Map([...files].map(([path, value]) => [path, Buffer.from(value)]));
      return access(request, (snapshot) => port.capture(snapshot, originals));
    },
    async readOriginal(request, receipt, path) {
      if (request.manifest.ownerId !== ownerId) return;
      const snapshot = structuredClone(request);
      const issued = structuredClone(receipt);
      try {
        return await observe(() => port.readOriginal(snapshot, issued, path));
      } catch {
        return undefined;
      }
    },
    // Wiki notes use the same pinned library location as the archive.
    ...(port.wiki && { wiki: {
      read: (path: string) => observe(() => port.wiki!.read(path)),
      list: (collection: string) => observe(() => port.wiki!.list(collection)),
      write: (path: string, text: string, expected: string | null) => observe(() => port.wiki!.write(path, text, expected)),
    } }),
  };
}
