import assert from "node:assert/strict";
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
