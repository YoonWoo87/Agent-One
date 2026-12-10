import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempDisposableSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { macCoreVersion, windowsCoreVersion } from "../../platform/macos/work-core-version.mjs";

const v1110 = "b319d8d785e9547b3f7e1825558e75b710a71f26";
const v1111 = "4814ed3d18b17b82a8db853ac5b3d68b21d8b002";
const v117 = "ec151c9eeae101b83d32d257ac378e98ab16bf46";
const unknown = v117.slice(0, -1) + "0";

function stage(install, file, manifest) {
  const bytes = JSON.stringify(manifest);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const directory = join(install, "releases", digest);
  mkdirSync(directory, {recursive:true});
  writeFileSync(join(directory, file), bytes);
  return digest;
}

test("macOS displays the selected Core version even when a newer release is staged", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "dashboard-installed-mac-"));
  const manifest = {schema:1, platform:"darwin", arch:"arm64", commit:v1110, sharedCommit:v1110};
  const select = value => writeFileSync(join(root.path, "selected"), value + "\n");
  const older = stage(root.path, "manifest.json", manifest);
  const newer = stage(root.path, "manifest.json", {...manifest, commit:v1111, sharedCommit:v1111});
  select(older);
  assert.deepEqual(macCoreVersion(root.path), {version:"1.1.10", build:v1110.slice(0,7)});
  select(newer);
  assert.deepEqual(macCoreVersion(root.path), {version:"1.1.11", build:v1111.slice(0,7)});
  select(older);
  assert.equal(macCoreVersion(root.path)?.version, "1.1.10");
  select("unavailable");
  assert.equal(macCoreVersion(root.path), undefined);
});

test("Windows displays the active Core version rather than the previous or staged version", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "dashboard-installed-win-"));
  const handoff = {os:"windows", architecture:"x64", coreCommit:v1111};
  const manifest = {version:1, handoff};
  const newer = stage(root.path, "windows-release.json", manifest);
  const older = stage(root.path, "windows-release.json", {...manifest, handoff:{...handoff, coreCommit:v1110}});
  const select = (active, previous) => writeFileSync(join(root.path, "installation.json"),
    "\uFEFF" + JSON.stringify({active, previous}));
  select(older, newer);
  assert.deepEqual(windowsCoreVersion(root.path), {version:"1.1.10", build:v1110.slice(0,7)});
  select(newer, older);
  assert.deepEqual(windowsCoreVersion(root.path), {version:"1.1.11", build:v1111.slice(0,7)});
});

test("unknown, mixed or mismatched installation metadata cannot produce a Core release version", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "dashboard-installed-unknown-"));
  const manifest = {schema:1, platform:"darwin", arch:"arm64", version:"1.1.7", commit:v117, sharedCommit:v1110};
  const selectMac = value => writeFileSync(join(root.path, "selected"), value);
  selectMac(stage(root.path, "manifest.json", manifest));
  assert.deepEqual(macCoreVersion(root.path), {build:v117.slice(0,7)});
  selectMac(stage(root.path, "manifest.json", {...manifest, sharedCommit:undefined}));
  assert.deepEqual(macCoreVersion(root.path), {build:v117.slice(0,7)});
  const valid = stage(root.path, "manifest.json", {...manifest, sharedCommit:v117});
  selectMac(valid);
  writeFileSync(join(root.path, "releases", valid, "manifest.json"), JSON.stringify(manifest));
  assert.equal(macCoreVersion(root.path), undefined);

  const windows = {version:1, handoff:{os:"windows", architecture:"x64", coreCommit:unknown}};
  const selectWindows = active => writeFileSync(join(root.path, "installation.json"), JSON.stringify({active}));
  selectWindows(stage(root.path, "windows-release.json", windows));
  assert.deepEqual(windowsCoreVersion(root.path), {build:unknown.slice(0,7)});
  windows.handoff.coreCommit = v117.slice(0,7);
  selectWindows(stage(root.path, "windows-release.json", windows));
  assert.equal(windowsCoreVersion(root.path), undefined);
  windows.handoff.coreCommit = v117;
  const alternative = {...windows, handoff:{...windows.handoff, architecture:"arm64"}};
  selectWindows(stage(root.path, "windows-release.json", alternative));
  assert.deepEqual(windowsCoreVersion(root.path), {build:v117.slice(0,7)});
  const mismatched = stage(root.path, "windows-release.json", windows);
  selectWindows(mismatched);
  writeFileSync(join(root.path, "releases", mismatched, "windows-release.json"), JSON.stringify({...windows, version:2}));
  assert.equal(windowsCoreVersion(root.path), undefined);
});
