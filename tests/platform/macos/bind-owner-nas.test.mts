import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { request, originals, syntheticSink } from "../../../contracts/fixtures/archive.mts";
import { bindMacOwnerNas, mountMatches, type MacOwnerNasBinding } from "../../../platform/macos/bind-owner-nas.mts";

const scope = { ownerId: syntheticSink.ownerId, libraryId: "fixture:library" };
const binding: MacOwnerNasBinding = { ...scope, host: "nas.fixture", share: "FixtureShare",
  mountPoint: "/Volumes/FixtureShare", account: "test account", project: "TestProject", sinkId: "fixture:sink" };
const mounted = "//test%20account@nas.fixture/FixtureShare on /Volumes/FixtureShare (smbfs, nodev, nosuid)";

test("Mac SMB mount metadata must match exact source account, host, share and mountpoint", () => {
  assert.equal(mountMatches(mounted, binding), true);
  for (const wrong of ["", mounted.replace("test%20account", "other"),
    mounted.replace("nas.fixture", "other.fixture"), mounted.replace("smbfs", "apfs"),
    mounted.replace("FixtureShare on", "AnotherShare on"), mounted.replace(" (smbfs", "-backup (smbfs"),
    mounted + "\n" + mounted]) {
    assert.equal(mountMatches(wrong, binding), false);
  }
});

test("wrong or missing mount never invokes the storage port", async () => {
  let calls = 0;
  const create: Parameters<typeof bindMacOwnerNas>[2] = (sink) => ({
    sink,
    async capture() { calls++; return { state: "denied", reason: "fixture" }; },
    async lookup() { calls++; return { state: "denied", reason: "fixture" }; },
    async readOriginal() { calls++; return undefined; },
  });
  assert.equal(bindMacOwnerNas(scope, undefined, create).kind, "unknown");
  assert.equal(bindMacOwnerNas({ ...scope, libraryId: "other" }, binding, create).kind, "denied");
  assert.equal(bindMacOwnerNas(scope, { ...binding, mountPoint: "/tmp/FixtureShare" }, create).kind, "denied");
  const absent = bindMacOwnerNas(scope, binding, create);
  if (process.platform !== "darwin") {
    assert.equal(absent.kind, "unsupported");
    return;
  }
  assert.ok(absent.kind === "ok");
  assert.equal((await absent.value.capture(request, originals)).state, "unknown");
  assert.equal((await absent.value.lookup(request)).state, "unknown");
  assert.equal(calls, 0);
});

test("disconnect and same-volume folder replacement do not expose a verified receipt", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const project = binding.mountPoint + "/" + binding.project;
  let active = true;
  let inode = 200;
  let mode: "disconnect" | "replace" | "valid" = "disconnect";
  let captures = 0;
  let closes = 0;
  const entry = (path: string) => ({
    dev: path === "/Volumes" ? 1 : 20,
    ino: path === project ? inode : 100,
    isDirectory: () => true,
  });
  const mocks = [
    t.mock.method(childProcess, "execFileSync", () => active ? mounted : ""),
    t.mock.method(fs, "lstat", async (path: string) => entry(path)),
    t.mock.method(fs, "realpath", async (path: string) => path),
    t.mock.method(fs, "open", async (path: string) => {
      const pinned = entry(path);
      return { async stat() { return pinned; }, async close() { closes++; } };
    }),
  ];
  syncBuiltinESMExports();
  try {
    const bound = bindMacOwnerNas(scope, binding, (sink) => ({
      sink,
      async capture() {
        captures++;
        if (mode === "disconnect") active = false;
        if (mode === "replace") inode++;
        const { version, goalId, revision, candidateSha256, idempotencyKey, manifestSha256 } = request.manifest;
        return { state: "verified", receipt: { version, goalId, revision, candidateSha256,
          idempotencyKey, manifestSha256, sink, requestRef: request.requestRef, receiptRef: "fixture:receipt" } };
      },
      async lookup() { return { state: "unknown", requestRef: request.requestRef, reason: "fixture" }; },
      async readOriginal() { return undefined; },
    }));
    assert.ok(bound.kind === "ok");
    assert.equal((await bound.value.capture(request, originals)).state, "unknown");
    assert.equal((await bound.value.capture(request, originals)).state, "unknown");
    assert.equal(captures, 1, "missing mount must not attempt another write");

    active = true;
    mode = "replace";
    assert.equal((await bound.value.capture(request, originals)).state, "unknown");
    mode = "valid";
    assert.equal((await bound.value.capture(request, originals)).state, "verified");
    assert.equal(captures, 3);
    assert.equal(closes, 6, "both directory handles close after each started operation");
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a Mac local library needs an explicit owner-only folder and keeps verified receipts there", async () => {
  const { mkdtemp, mkdir, rm, chmod } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createFilesystemArchivePort } = await import("../../../packages/library/filesystem-archive.mts");
  const { confirmOwnerArchive } = await import("../../../contracts/archive-v1.mts");
  const { confirmMacLibrary } = await import("../../../platform/macos/bind-owner-nas.mts");
  const local = { ...scope, location: "local" as const, sinkId: "fixture:local", localRoot: "/Users/fixture/Library" };
  for (const localRoot of ["Library", "/", "/Users/fixture/Library/", "/Users/fixture/../Library"]) {
    assert.equal(bindMacOwnerNas(scope, { ...local, localRoot }, createFilesystemArchivePort).kind, "denied", localRoot);
  }
  assert.equal(bindMacOwnerNas({ ...scope, libraryId: "other" }, local, createFilesystemArchivePort).kind, "denied");
  assert.equal(bindMacOwnerNas(scope, { ...binding, location: "cloud" } as never, createFilesystemArchivePort).kind, "denied");
  if (process.platform !== "darwin") {
    assert.equal(bindMacOwnerNas(scope, local, createFilesystemArchivePort).kind, "unsupported");
    return;
  }
  const folder = await mkdtemp(join(tmpdir(), "agent-one-local-library-"));
  try {
    const localRoot = join(await fs.realpath(folder), "Library");
    await mkdir(localRoot, { mode: 0o700 });
    const bound = bindMacOwnerNas(scope, { ...local, localRoot }, createFilesystemArchivePort);
    assert.ok(bound.kind === "ok");
    assert.equal(bound.value.sink.kind, "owner-local");
    const saved = await bound.value.capture(request, originals);
    assert.ok(saved.state === "verified");
    assert.equal(await confirmOwnerArchive(bound.value, request, saved.receipt), true);
    assert.equal(await confirmMacLibrary({ ...local, localRoot }), "local");
    await chmod(localRoot, 0o777);
    assert.equal((await bound.value.lookup(request)).state, "unknown", "a shared-writable folder is refused");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
