import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [directory, commit, version] = process.argv.slice(2);
const root = resolve(directory);
const manifest = JSON.parse(readFileSync(join(root,"packages/viewer/workspace/version.json"),"utf8"));
assert.deepEqual(manifest,{ version, build:commit });

const coreVersion = await import(pathToFileURL(join(root,"platform/macos/work-core-version.mjs")));
assert.equal(typeof coreVersion.macCoreVersion,"function");
assert.equal(typeof coreVersion.windowsCoreVersion,"function");
const workspace = await import(pathToFileURL(join(root,"platform/macos/work-space.mjs")));
assert.equal(typeof workspace.createWorkspace,"function");
if (process.platform === "win32") {
  const context = await import(pathToFileURL(join(root,"platform/windows/dashboard-context.mjs")));
  assert.equal(typeof context.openWindowsDashboard,"function");
}
