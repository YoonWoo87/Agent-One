// Windows의 소유자와 라이브러리에 승인된 NAS 또는 로컬 보관 경로를 연결한다.
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { validArchiveReference } from "../../contracts/archive-v1.mts";
import type { ArchiveRequest, ArchiveResult } from "../../contracts/archive-v1.mts";
import type { BoundaryResult, OwnerId } from "../../contracts/draft.mts";
import { createFilesystemArchivePort, type FilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";

type LibraryScope = { ownerId: OwnerId; libraryId: string };
export type WindowsOwnerNasBinding = LibraryScope & {
  sinkId: string;
  uncRoot: string;
  credentialRef: string;
  smbAccount: string;
};
type WindowsOwnerLocalBinding = LibraryScope & { sinkId: string; root: string };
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

function validDirectoryPart(part: string): boolean {
  return Boolean(part) && !/[<>:"/|?*\u0000-\u001f\u007f]|^[ ]|[. ]$/u.test(part)
    && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(part.split(".", 1)[0].trimEnd());
}

function uncParts(root: string): string[] | undefined {
  if (typeof root !== "string" || !root.startsWith("\\\\") || !root.isWellFormed()) return undefined;
  const parts = root.slice(2).split("\\");
  if (parts.length < 3 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/iu.test(parts[0])) return undefined;
  return parts.slice(1).every(validDirectoryPart) ? parts : undefined;
}

export function bindWindowsOwnerArchive(caller: LibraryScope, config: Readonly<{
  nas?: WindowsOwnerNasBinding; localArchive?: WindowsOwnerLocalBinding;
}>): BoundaryResult<WindowsOwnerArchivePort> {
  const { nas, localArchive } = config;
  if (localArchive === undefined) return bindWindowsOwnerNas(caller, nas);
  if (nas !== undefined || !localArchive || ![caller.ownerId, caller.libraryId, localArchive.sinkId].every(validArchiveReference)
    || caller.ownerId !== localArchive.ownerId || caller.libraryId !== localArchive.libraryId) {
    return { kind: "denied", reason: "Select one approved Windows archive for this owner and library" };
  }
  const { root, sinkId } = localArchive;
  if (typeof root !== "string" || !root.isWellFormed() || !/^[a-z]:\\/iu.test(root)
    || !root.slice(3).split("\\").every(validDirectoryPart)) {
    return { kind: "denied", reason: "An explicit local Windows archive directory is required" };
  }
  if (process.platform !== "win32") return { kind: "unsupported", reason: "Windows local archive is required" };
  // The Windows launcher verifies fixed-drive ownership and ACLs before opening this port.
  const archive = createFilesystemArchivePort({ ownerId: caller.ownerId, sinkId, root, kind: "owner-local" }, caller.ownerId);
  async function probe(): Promise<{ state: "ready" } | ConnectionFailure> {
    try {
      const entry = await lstat(root);
      if (entry.isDirectory() && !entry.isSymbolicLink() && (await realpath(root)).toLowerCase() === root.toLowerCase()) {
        return { state: "ready" };
      }
      return { state: "denied", reason: "The Windows local archive differs from the configured directory" };
    } catch {
      return { state: "unknown", reason: "Windows local archive could not be verified" };
    }
  }
  return { kind: "ok", value: { ...archive, probe } };
}

// Select the binding from trusted local settings after authenticating the owner and authorizing their library.
export function bindWindowsOwnerNas(
  caller: LibraryScope, configured: Readonly<WindowsOwnerNasBinding> | undefined,
): BoundaryResult<WindowsOwnerArchivePort> {
  if (![caller.ownerId, caller.libraryId].every(validArchiveReference)) {
    return { kind: "denied", reason: "An authenticated owner and authorized library are required" };
  }
  if (!configured) return { kind: "unknown", reason: "No Windows NAS binding is configured" };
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
        windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024,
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

  async function check(request: ArchiveRequest): Promise<Exclude<ArchiveResult, { state: "verified" }> | undefined> {
    if (request?.manifest?.ownerId !== ownerId || !validArchiveReference(request.requestRef)) {
      return { state: "denied", reason: "Archive request is invalid for the owner binding" };
    }
    const connection = await probe();
    if (connection.state === "ready") return undefined;
    if (connection.state === "denied") return { state: "denied", reason: connection.reason };
    return { state: "unknown", requestRef: request.requestRef, reason: connection.reason };
  }

  return { kind: "ok", value: {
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
  } };
}
