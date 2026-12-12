// 미승인 소유자, 라이브러리, 경로가 Windows NAS 연결에 사용되지 않는지 검사한다.
import assert from "node:assert/strict";
import test from "node:test";
import type { OwnerId } from "../../../contracts/draft.mts";
import { request, syntheticSink } from "../../../contracts/fixtures/archive.mts";
import { bindWindowsOwnerNas, type WindowsOwnerNasBinding } from "../../../platform/windows/bind-owner-nas.mts";

const caller = { ownerId: syntheticSink.ownerId, libraryId: "fixture:library" };
const binding: WindowsOwnerNasBinding = {
  ...caller, sinkId: syntheticSink.sinkId, uncRoot: String.raw`\\fixture.invalid\home\Agent-One`,
  credentialRef: "fixture:credential", smbAccount: "fixture\\owner",
};

test("an owner NAS port requires the trusted owner, library and credential binding", () => {
  assert.equal(bindWindowsOwnerNas(caller, undefined).kind, "unknown");
  assert.equal(bindWindowsOwnerNas({ ...caller, ownerId: "" as OwnerId }, binding).kind, "denied");
  assert.equal(bindWindowsOwnerNas(caller, { ...binding, ownerId: "fixture:other" as OwnerId }).kind, "denied");
  assert.equal(bindWindowsOwnerNas(caller, { ...binding, libraryId: "fixture:other" }).kind, "denied");
  assert.equal(bindWindowsOwnerNas(caller, { ...binding, credentialRef: "" }).kind, "denied");
});

test("an alternate local path, UNC namespace, share root or aliased path is denied", () => {
  for (const uncRoot of [
    "C:\\Agent-One", "Z:\\Agent-One", "\\\\fixture.invalid\\home",
    "\\\\fixture.invalid\\home\\..\\Agent-One", "\\\\fixture.invalid\\home\\Agent-One.",
    "\\\\?\\UNC\\fixture.invalid\\home\\Agent-One", "\\\\fixture.invalid\\home\\NUL.txt",
  ]) {
    assert.equal(bindWindowsOwnerNas(caller, { ...binding, uncRoot }).kind, "denied", uncRoot);
  }
});

test("an owner NAS port rejects a different owner's request without opening the share", async () => {
  const bound = bindWindowsOwnerNas(caller, binding);
  if (process.platform !== "win32") {
    assert.equal(bound.kind, "unsupported");
    return;
  }
  assert.ok(bound.kind === "ok");
  const other = { ...request, manifest: { ...request.manifest, ownerId: "fixture:other" as OwnerId } };
  assert.equal((await bound.value.lookup(other)).state, "denied");
  assert.equal((await bound.value.capture(other, new Map())).state, "denied");
});

test("a local library folder is chosen only with an explicit plain local path", () => {
  const local = { ...caller, location: "local" as const, sinkId: "fixture:local", localRoot: "C:\\Agent-One-Library" };
  assert.equal(bindWindowsOwnerNas(caller, { ...local, ownerId: "fixture:other" as OwnerId }).kind, "denied");
  assert.equal(bindWindowsOwnerNas(caller, { ...local, sinkId: "" }).kind, "denied");
  assert.equal(bindWindowsOwnerNas(caller, { ...binding, location: "cloud" } as never).kind, "denied");
  for (const localRoot of ["Agent-One", "C:\\", "C:\\Library\\", "C:\\Library\\..\\Other", "C:/Library",
    "\\\\fixture.invalid\\home\\Agent-One", "C:\\Library\\NUL", "C:\\Library."]) {
    assert.equal(bindWindowsOwnerNas(caller, { ...local, localRoot }).kind, "denied", localRoot);
  }
  assert.equal(bindWindowsOwnerNas(caller, local).kind, process.platform === "win32" ? "ok" : "unsupported");
});

test("a local library keeps verified receipts in the chosen folder and refuses a linked folder", {
  skip: process.platform !== "win32",
}, async () => {
  const { mkdtemp, mkdir, realpath, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { originals } = await import("../../../contracts/fixtures/archive.mts");
  const { confirmOwnerArchive } = await import("../../../contracts/archive-v1.mts");
  const folder = await mkdtemp(join(tmpdir(), "agent-one-local-library-"));
  try {
    // The runner temp folder can be a short 8.3 path; the library must use the real path.
    const localRoot = join(await realpath(folder), "Library");
    await mkdir(localRoot);
    const local = { ...caller, location: "local" as const, sinkId: "fixture:local", localRoot };
    const bound = bindWindowsOwnerNas(caller, local);
    assert.ok(bound.kind === "ok");
    assert.equal(bound.value.sink.kind, "owner-local");
    assert.equal((await bound.value.probe()).state, "ready");
    const saved = await bound.value.capture(request, originals);
    assert.equal(saved.state, "verified");
    assert.ok(saved.state === "verified");
    assert.equal(await confirmOwnerArchive(bound.value, request, saved.receipt), true);

    const linked = join(folder, "Linked");
    await symlink(localRoot, linked, "junction");
    const aliased = bindWindowsOwnerNas(caller, { ...local, localRoot: linked });
    assert.ok(aliased.kind === "ok");
    assert.equal((await aliased.value.lookup(request)).state, "denied");
    const missing = bindWindowsOwnerNas(caller, { ...local, localRoot: join(folder, "Missing") });
    assert.ok(missing.kind === "ok");
    assert.equal((await missing.value.capture(request, originals)).state, "unknown");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
