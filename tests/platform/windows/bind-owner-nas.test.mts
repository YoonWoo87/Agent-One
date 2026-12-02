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
