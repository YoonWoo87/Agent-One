// Windows 로컬 보관에서 영수증과 인증된 원문 열람을 확인한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { globSync, mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { confirmOwnerArchive } from "../../../contracts/archive-v1.mts";
import { originals, request } from "../../../contracts/fixtures/archive.mts";
import { createFilesystemArchivePort } from "../../../packages/library/filesystem-archive.mts";
import { openRuntime } from "../../../packages/runtime/runtime.mjs";
import * as windowsArchive from "../../../platform/windows/bind-owner-nas.mts";
import { createWindowsViewerServer } from "../../../platform/windows/operate.mjs";

const config = {
  ownerId: request.manifest.ownerId, projectId: "fixture-project", libraryId: "fixture-library",
  producerId: "fixture-producer", evaluatorId: "fixture-ot", origin: "https://viewer.example.invalid",
  viewer: { login: "owner@example.invalid" }, report: { runId: "run_test", senderHandle: "term_test" },
};
const sinkId = "fixture:local";

test("a local filesystem receipt corroborates the configured owner and storage kind", async () => {
  using root = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-local-port-"));
  const port = createFilesystemArchivePort({ ownerId: config.ownerId, kind: "owner-local", sinkId, root: root.path }, config.ownerId);
  const result = await port.capture(request, originals);
  assert.equal(result.state, "verified");
  assert.equal(result.receipt.sink.kind, "owner-local");
  assert.equal(await confirmOwnerArchive(port, request, result.receipt), true);
  assert.equal(await confirmOwnerArchive(port, request, { ...result.receipt, sink: { ...result.receipt.sink, kind: "owner-nas" } }), false);
});

test("Windows chooses one owner-bound local directory or the existing NAS adapter", async () => {
  const { bindWindowsOwnerArchive } = windowsArchive;
  assert.equal(typeof bindWindowsOwnerArchive, "function", "Windows needs an explicit local archive selector");
  const localArchive = { ownerId: config.ownerId, libraryId: config.libraryId, sinkId, root: String.raw`D:\AgentMaster\archive` };
  const nas = { ...localArchive, uncRoot: String.raw`\\fixture.invalid\home\Agent-One`, credentialRef: "fixture:credential", smbAccount: "fixture\\owner" };
  assert.equal(bindWindowsOwnerArchive(config, { localArchive, nas }).kind, "denied");
  assert.equal(bindWindowsOwnerArchive(config, { localArchive: { ...localArchive, ownerId: "other-owner" } }).kind, "denied");
  assert.equal(bindWindowsOwnerArchive(config, { localArchive: { ...localArchive, libraryId: "other-library" } }).kind, "denied");
  for (const root of ["archive", "D:\\", String.raw`\\fixture.invalid\home\archive`, String.raw`D:\AgentMaster\..\archive`, String.raw`D:\AgentMaster\archive:stream`]) {
    assert.equal(bindWindowsOwnerArchive(config, { localArchive: { ...localArchive, root } }).kind, "denied", root);
  }
  const expected = process.platform === "win32" ? "ok" : "unsupported";
  assert.equal(bindWindowsOwnerArchive(config, { nas }).kind, expected);
  if (process.platform !== "win32") return;
  using folder = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-local-binding-"));
  const bound = bindWindowsOwnerArchive(config, { localArchive: { ...localArchive, root: folder.path } });
  assert.equal(bound.kind, "ok");
  assert.equal((await bound.value.probe()).state, "ready");
  assert.equal((await bound.value.capture(request, originals)).state, "verified");
});

test("producer submission saves local bytes and the Windows viewer serves the exact authorized original", async () => {
  using archiveFolder = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-local-archive-"));
  using ledgerFolder = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-local-ledger-"));
  const archive = createFilesystemArchivePort({ ownerId: config.ownerId, kind: "owner-local", sinkId, root: archiveFolder.path }, config.ownerId);
  const runtime = openRuntime(config, ledgerFolder.path, { archive, environment: "windows-native",
    callOrca: async () => assert.fail("Local capture and readback need no Orca mail") });
  const server = createWindowsViewerServer(config, runtime);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const bytes = Buffer.from("AgentMaster 로컬 보관 시험\n");
    const candidate = { goalId: "local-original", revision: 1, objective: "Local archive", requiredTestIds: ["bytes"],
      files: [{ path: "report.txt", base64: bytes.toString("base64") }] };
    const submitted = await runtime.execute("producer", "submit", candidate);
    assert.equal(submitted.state, "archived");
    assert.deepEqual(await runtime.execute("producer", "submit", candidate), submitted);
    const store = join(archiveFolder.path, ".agent-one-archive-v1");
    const [stored] = globSync("**/report.txt", { cwd: store });
    assert.deepEqual(readFileSync(join(store, stored)), bytes);

    const source = new URL(submitted.links[0]);
    const url = `http://127.0.0.1:${server.address().port}${source.pathname}${source.search}`;
    assert.equal((await fetch(url)).status, 401);
    const headers = { "Tailscale-User-Login": config.viewer.login };
    const allowed = await fetch(url, { headers });
    assert.equal(allowed.status, 200);
    assert.deepEqual(Buffer.from(await allowed.arrayBuffer()), bytes);
    runtime.revoke(candidate.goalId, candidate.revision);
    assert.equal((await fetch(url, { headers })).status, 404);
  } finally {
    if (server.listening) await new Promise((done) => server.close(done));
    runtime.close();
  }
});

test("Windows setup rejects an existing local archive with a broadly readable descendant", { skip: process.platform !== "win32" }, () => {
  using folder = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-local-acl-"));
  const root = join(folder.path, "archive");
  const helper = fileURLToPath(new URL("../../../platform/windows/release-files.ps1", import.meta.url));
  const script = [
    "$ErrorActionPreference='Stop'",
    ". $env:AGENT_ONE_TEST_HELPER",
    "$root=$env:AGENT_ONE_TEST_ARCHIVE",
    "Confirm-LocalArchiveDirectory $root -Create",
    "$store=Join-Path $root '.agent-one-archive-v1'",
    "$null=New-Item -Path $store -ItemType Directory",
    "$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$everyone=[Security.Principal.SecurityIdentifier]::new('S-1-1-0')",
    "$acl=[Security.AccessControl.DirectorySecurity]::new()",
    "$acl.SetOwner($owner)",
    "$acl.SetAccessRuleProtection($true,$false)",
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','Allow'))",
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','Allow'))",
    "[IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new((Join-Path $store 'scope')),$acl)",
    "Confirm-LocalArchiveDirectory $root -Create",
  ].join("; ");
  assert.throws(() => execFileSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, AGENT_ONE_TEST_HELPER: helper, AGENT_ONE_TEST_ARCHIVE: root }, windowsHide: true, timeout: 30000,
  }), /ACLs must be private/);
});

test("a Windows local archive viewer requires the Serve socket as well as the owner header", async () => {
  const local = { ...config, localArchive: { ownerId: config.ownerId, libraryId: config.libraryId, sinkId, root: "D:\\archive" } };
  const runtime = { viewer: () => async () => new Response("would disclose the original") };
  const server = createWindowsViewerServer(local, runtime, undefined, async () => false);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${origin}/__agent_one_local_health`)).status, 200);
    const spoofed = await fetch(`${origin}/agent-one-i02/original`, { headers: { "Tailscale-User-Login": local.viewer.login } });
    assert.equal(spoofed.status, 401);
    assert.equal(await spoofed.text(), "");
  } finally {
    if (server.listening) await new Promise((done) => server.close(done));
  }
});
