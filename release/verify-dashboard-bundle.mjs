import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [directory, commit, version] = process.argv.slice(2);
const root = resolve(directory);
const manifest = JSON.parse(readFileSync(join(root,"packages/viewer/workspace/version.json"),"utf8"));
assert.deepEqual(manifest,{ version, build:commit });

const workspace = await import(pathToFileURL(join(root,"platform/macos/work-space.mjs")));
assert.equal(typeof workspace.createWorkspace,"function");
const versionModule = join(root,"platform/macos/work-versions.mjs");
if (existsSync(versionModule) || !/^0\.1\.[0-8]$/u.test(version)) {
  const versions = await import(pathToFileURL(versionModule));
  assert.deepEqual((await versions.workVersions(async () => null, () => ({}), manifest)).dashboard,
    {version,build:commit.slice(0,7),installed:null,buildsDiffer:null});
}
if (process.platform === "win32") {
  const context = await import(pathToFileURL(join(root,"platform/windows/dashboard-context.mjs")));
  assert.equal(typeof context.openWindowsDashboard,"function");
}
