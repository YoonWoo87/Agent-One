import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const [destination, commit, orcaVersion] = process.argv.slice(2);
if (process.platform !== "darwin" || !destination || !/^[0-9a-f]{40}$/.test(commit ?? "")
  || !/^\d+\.\d+\.\d+$/.test(orcaVersion ?? "")) {
  throw new Error("Usage on Mac: node release/create-macos-package.mjs <new-directory> <commit-sha> <orcaversion>");
}
const root = resolve(import.meta.dirname, "..");
const output = resolve(destination);
const git = (args) => execFileSync("git", args, { cwd: root, maxBuffer: 8 * 1024 * 1024 });
if (git(["rev-parse", "--verify", `${commit}^{commit}`]).toString("utf8").trim() !== commit) {
  throw new Error("Release commit is unavailable");
}
const paths = git(["ls-tree", "-r", "--name-only", commit, "--", "contracts", "packages/core",
  "packages/orca-adapter", "platform/macos/manage.mjs", "platform/macos/bind-owner-nas.mts"])
  .toString("utf8").trimEnd().split("\n")
  .filter((path) => /^(?:platform\/macos\/(?:manage\.mjs|bind-owner-nas\.mts)|(?:contracts|packages\/(?:core|orca-adapter))\/[a-z0-9-]+\.mts)$/.test(path));
if (!paths.includes("platform/macos/manage.mjs") || !paths.includes("packages/core/goal-ledger.mts")) {
  throw new Error("Pinned commit does not contain the Mac runtime package");
}
mkdirSync(output, { mode: 0o700 });
const files = paths.sort().map((path) => {
  const bytes = git(["show", `${commit}:${path}`]);
  const target = join(output, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes, { flag: "wx" });
  return { path, sha256: createHash("sha256").update(bytes).digest("hex") };
});
const manifest = Buffer.from(JSON.stringify({ schema: 1, commit, platform: "darwin", arch: process.arch,
  nodeVersion: process.versions.node, orcaVersion, files }) + "\n");
writeFileSync(join(output, "manifest.json"), manifest, { flag: "wx" });
console.log(createHash("sha256").update(manifest).digest("hex"));
