import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [mac, windows] = process.argv.slice(2);
if (![mac, windows].every((value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value))) {
  throw new Error("Usage: node tests/integration/assemble.mjs <Mac-commit> <Windows-commit>");
}
const repository = resolve(import.meta.dirname, "../..");
const git = (args) => execFileSync("git", args, { cwd: repository, maxBuffer: 16 * 1024 * 1024 });
const work = mkdtempSync(join(tmpdir(), "agent-one-integration-"));
function exportFiles(commit, roots) {
  if (git(["rev-parse", "--verify", `${commit}^{commit}`]).toString("utf8").trim() !== commit) {
    throw new Error("Candidate is unavailable");
  }
  const paths = git(["ls-tree", "-r", "-z", "--name-only", commit, "--", ...roots])
    .toString("utf8").split("\0").filter(Boolean);
  for (const path of paths) {
    if (path.split("/").some((part) => part === ".." || part === "") || path.includes("\\")) {
      throw new Error("Unsafe candidate path");
    }
    const output = join(work, path);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, git(["show", `${commit}:${path}`]), { flag: "wx" });
  }
}
exportFiles(mac, ["contracts", "packages/core", "packages/orca-adapter", "packages/runtime", "platform/macos", "release",
  "tests/core", "tests/orca-adapter", "tests/platform/macos", "tests/release", "tests/integration"]);
exportFiles(windows, ["packages/library", "packages/profile-binding", "packages/viewer", "profiles", "skills",
  "platform/windows", "tests/platform/windows", "tests/library", "tests/profile-binding", "tests/viewer"]);
console.log(JSON.stringify({ mac, windows, platform: process.platform, arch: process.arch, temporaryAssembly: work }));
const execution = spawnSync(process.execPath, ["--test", "contracts/fixtures/*.test.mts",
  "tests/**/*.test.mts", "tests/**/*.test.mjs"], { cwd: work, stdio: "inherit" });
if (execution.error) throw execution.error;
process.exitCode = execution.status ?? 1;
