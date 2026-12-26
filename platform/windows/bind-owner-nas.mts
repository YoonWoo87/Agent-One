// Windows의 소유자·라이브러리와 현재 SMB 자격 증명을 확인해 개인 보관 포트를 연결한다.
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { validArchiveReference } from "../../contracts/archive-v1.mts";
import type { ArchiveRequest, ArchiveResult } from "../../contracts/archive-v1.mts";
import type { BoundaryResult, OwnerId } from "../../contracts/draft.mts";
import { createFilesystemArchivePort, type FilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import type { WikiStore } from "../../packages/library/wiki-store.mts";

type LibraryScope = { ownerId: OwnerId; libraryId: string };
export type WindowsOwnerNasBinding = LibraryScope & {
  sinkId: string;
  uncRoot: string;
  credentialRef: string;
  smbAccount: string;
};
// A library kept in a folder on this PC instead of a NAS, chosen at installation.
export type WindowsOwnerLocalBinding = LibraryScope & {
  location: "local";
  sinkId: string;
  localRoot: string;
};
type ConnectionFailure = { state: "unknown" | "denied"; reason: string };
type WindowsOwnerArchivePort = FilesystemArchivePort & {
  probe(): Promise<{ state: "ready" } | ConnectionFailure>;
};

const inspectConnection = promisify(execFile);
const smbQuery = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  "$connections = @(Get-SmbConnection | Where-Object { $_.ServerName -eq $env:AGENT_ONE_SMB_SERVER -and $_.ShareName -eq $env:AGENT_ONE_SMB_SHARE })",
  "ConvertTo-Json -Compress -InputObject @($connections | Select-Object -ExpandProperty Credential)",
].join("; ");

function uncParts(root: string): string[] | undefined {
  if (typeof root !== "string" || !root.startsWith("\\\\") || !root.isWellFormed()) return undefined;
  const parts = root.slice(2).split("\\");
  if (parts.length < 3 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/iu.test(parts[0])) return undefined;
  if (parts.slice(1).some((part) => !part || /[<>:"/|?*\u0000-\u001f\u007f]|^[ ]|[. ]$/u.test(part)
      || /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(part.split(".", 1)[0].trimEnd()))) {
    return undefined;
  }
  return parts;
}

function localParts(root: string): boolean {
  if (typeof root !== "string" || !/^[A-Za-z]:\\/u.test(root) || !root.isWellFormed()
    || win32.normalize(root) !== root || root.length < 4 || root.endsWith("\\")) return false;
  return root.slice(3).split("\\").every((part) => part && !/[<>:"/|?*\u0000-\u001f\u007f]|^[ ]|[. ]$/u.test(part)
    && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(part.split(".", 1)[0].trimEnd()));
}

function bindWindowsOwnerLocal(
  caller: LibraryScope, configured: Readonly<WindowsOwnerLocalBinding>, paused: () => boolean,
): BoundaryResult<WindowsOwnerArchivePort> {
  const { ownerId, libraryId, sinkId, localRoot } = configured;
  if (ownerId !== caller.ownerId || libraryId !== caller.libraryId || !validArchiveReference(sinkId)) {
    return { kind: "denied", reason: "The Windows local library is outside the authorized scope" };
  }
  if (!localParts(localRoot)) return { kind: "denied", reason: "An explicit local library directory is required" };
  if (process.platform !== "win32") return { kind: "unsupported", reason: "Windows local library verification is required" };
  const archive = createFilesystemArchivePort({ ownerId, sinkId, root: localRoot, kind: "owner-local" }, ownerId);

  async function probe(): Promise<{ state: "ready" } | ConnectionFailure> {
    try {
      const entry = await lstat(localRoot);
      if (!entry.isDirectory() || entry.isSymbolicLink()
        || (await realpath(localRoot)).toLowerCase() !== localRoot.toLowerCase()) {
        return { state: "denied", reason: "The Windows local library differs from the configured path" };
      }
    } catch {
      return { state: "unknown", reason: "Windows local library could not be verified" };
    }
    return { state: "ready" };
  }
  return { kind: "ok", value: guardedPort(ownerId, archive, probe, paused) };
}

// Select the binding from trusted local settings after authenticating the owner and authorizing their library.
export function bindWindowsOwnerNas(
  caller: LibraryScope, configured: Readonly<WindowsOwnerNasBinding | WindowsOwnerLocalBinding> | undefined,
  paused: () => boolean = () => false,
): BoundaryResult<WindowsOwnerArchivePort> {
  if (![caller.ownerId, caller.libraryId].every(validArchiveReference)) {
    return { kind: "denied", reason: "An authenticated owner and authorized library are required" };
  }
  if (!configured) return { kind: "unknown", reason: "No Windows NAS binding is configured" };
  if ("location" in configured && configured.location === "local") return bindWindowsOwnerLocal(caller, configured, paused);
  if ("location" in configured && configured.location !== "nas") {
    return { kind: "denied", reason: "Choose nas or local as the library location" };
  }
  const { ownerId, libraryId, sinkId, uncRoot, credentialRef, smbAccount } = configured;
  if (ownerId !== caller.ownerId || libraryId !== caller.libraryId
    || ![sinkId, credentialRef, smbAccount].every(validArchiveReference)) {
    return { kind: "denied", reason: "The Windows NAS binding is outside the authorized scope or lacks a credential" };
  }
  const parts = uncParts(uncRoot);
  if (!parts) return { kind: "denied", reason: "An explicit UNC archive directory is required" };
  const [server, share] = parts;
  const systemRoot = process.env.SystemRoot;
  if (process.platform !== "win32" || !systemRoot) {
    return { kind: "unsupported", reason: "Windows SMB connection verification is required" };
  }
  const powershell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const archive = createFilesystemArchivePort({ ownerId, sinkId, root: uncRoot, kind: "owner-nas" }, ownerId);

  async function probe(): Promise<{ state: "ready" } | ConnectionFailure> {
    const unknown = { state: "unknown" as const, reason: "Windows NAS binding could not be verified" };
    try {
      // Open only the approved directory metadata so Windows can restore its saved SMB session.
      const entry = await lstat(uncRoot);
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        return { state: "denied", reason: "The Windows NAS directory differs from the configured path" };
      }
      const { stdout } = await inspectConnection(powershell, ["-NoProfile", "-NonInteractive", "-Command", smbQuery], {
        env: { ...process.env, AGENT_ONE_SMB_SERVER: server, AGENT_ONE_SMB_SHARE: share },
        // CPU가 가득 찬 PC에서는 이 조회에 4초 넘게 걸리므로 넉넉히 기다린다.
        windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024,
      });
      const credentials: unknown = JSON.parse(stdout);
      if (!Array.isArray(credentials) || credentials.length === 0) return unknown;
      if (credentials.length !== 1 || typeof credentials[0] !== "string"
        || credentials[0].toLowerCase() !== smbAccount.toLowerCase()) {
        return { state: "denied", reason: "SMB credential does not match the owner binding" };
      }
      if ((await realpath(uncRoot)).toLowerCase() !== uncRoot.toLowerCase()) {
        return { state: "denied", reason: "The Windows NAS directory differs from the configured path" };
      }
    } catch {
      return unknown;
    }
    return { state: "ready" };
  }

  return { kind: "ok", value: guardedPort(ownerId, archive, probe, paused) };
}

// Every storage access first confirms the owner and the configured location.
function guardedPort(
  ownerId: OwnerId, archive: FilesystemArchivePort, connect: WindowsOwnerArchivePort["probe"], paused: () => boolean,
): WindowsOwnerArchivePort {
  // 자료실을 잠시 멈춘 동안에는 폴더를 열지 않는다.
  const probe: WindowsOwnerArchivePort["probe"] = async () => paused()
    ? { state: "unknown", reason: "The library is paused on this PC. Retry the same request after the pause ends" } : connect();
  async function check(request: ArchiveRequest): Promise<Exclude<ArchiveResult, { state: "verified" }> | undefined> {
    if (request?.manifest?.ownerId !== ownerId || !validArchiveReference(request.requestRef)) {
      return { state: "denied", reason: "Archive request is invalid for the owner binding" };
    }
    const connection = await probe();
    if (connection.state === "ready") return undefined;
    if (connection.state === "denied") return { state: "denied", reason: connection.reason };
    return { state: "unknown", requestRef: request.requestRef, reason: connection.reason };
  }

  return {
    sink: archive.sink,
    probe,
    async lookup(request) {
      const snapshot = structuredClone(request);
      return await check(snapshot) ?? await archive.lookup(snapshot);
    },
    async capture(request, files) {
      const snapshot = structuredClone(request);
      const originals = new Map([...files].map(([path, bytes]) => [path, Buffer.from(bytes)]));
      return await check(snapshot) ?? await archive.capture(snapshot, originals);
    },
    async readOriginal(request, receipt, path) {
      const snapshot = structuredClone(request);
      const originalReceipt = structuredClone(receipt);
      if (await check(snapshot)) return undefined;
      return archive.readOriginal(snapshot, originalReceipt, path);
    },
    wiki: guardedWiki(archive.wiki, async () => (await probe()).state === "ready"),
  };
}

// Wiki notes use the same confirmed library location as the archive.
export function guardedWiki(wiki: WikiStore, ready: () => Promise<boolean>): WikiStore {
  const confirmed = async <T>(use: () => Promise<T>): Promise<T> => {
    if (!await ready()) throw new Error("Library location could not be confirmed");
    return use();
  };
  return {
    read: (path) => confirmed(() => wiki.read(path)),
    list: (collection) => confirmed(() => wiki.list(collection)),
    write: (path, text, expected) => confirmed(() => wiki.write(path, text, expected)),
  };
}
