import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const [destination, commit, orcaVersion, sharedCommit = commit] = process.argv.slice(2);
if (process.platform !== "darwin" || !destination || !/^[0-9a-f]{40}$/.test(commit ?? "")
  || !/^[0-9a-f]{40}$/.test(sharedCommit) || !/^\d+\.\d+\.\d+$/.test(orcaVersion ?? "")) {
  throw new Error("Usage on Mac: node release/create-macos-package.mjs <new-directory> <commit-sha> <orcaversion> [shared-commit-sha]");
}
const root = resolve(import.meta.dirname, "..");
const output = resolve(destination);
const git = (args) => execFileSync("git", args, { cwd: root, maxBuffer: 8 * 1024 * 1024 });
for (const source of new Set([commit, sharedCommit])) {
  if (git(["rev-parse", "--verify", `${source}^{commit}`]).toString("utf8").trim() !== source) {
    throw new Error("Release commit is unavailable");
  }
}
const paths = git(["ls-tree", "-r", "--name-only", commit, "--", "contracts", "packages/core",
  "packages/orca-adapter", "packages/runtime/viewer-proof.mjs", "platform/macos/manage.mjs", "platform/macos/operate.mjs", "platform/macos/runtime.mjs", "platform/macos/bind-owner-nas.mts"])
  .toString("utf8").trimEnd().split("\n")
  .filter((path) => /^(?:platform\/macos\/(?:(?:manage|operate|runtime)\.mjs|bind-owner-nas\.mts)|(?:contracts|packages\/(?:core|orca-adapter))\/[a-z0-9-]+\.mts|packages\/runtime\/viewer-proof\.mjs)$/.test(path));
if (!paths.includes("platform/macos/manage.mjs") || !paths.includes("packages/core/goal-ledger.mts")) {
  throw new Error("Pinned commit does not contain the Mac runtime package");
}
const sharedModules = [
  "packages/library/archive-intake.mts", "packages/library/archive-query.mts",
  "packages/library/filesystem-archive.mts", "packages/viewer/original-viewer.mts",
  ...(git(["show",sharedCommit+":packages/library/filesystem-archive.mts"]).includes("./wiki-store.mts") ? ["packages/library/wiki-store.mts"] : []),
  "packages/profile-binding/profile-ports.mts", "packages/profile-binding/role-run.mts",
  "profiles/roles.json", "skills/catalog/sources.json",
];
if (paths.includes("platform/macos/runtime.mjs")) {
  sharedModules.push("packages/runtime/runtime.mjs", "packages/runtime/mcp.mjs","packages/runtime/assignments.mjs");
  const runtimeSource = git(["show",sharedCommit+":packages/runtime/runtime.mjs"]);
  if (runtimeSource.includes("./project-session.mjs")) sharedModules.push("packages/runtime/project-session.mjs");
  if (runtimeSource.includes("./nas-deployment.mjs")) sharedModules.push("packages/runtime/nas-deployment.mjs");
  if (runtimeSource.includes("./library-wiki.mjs")) sharedModules.push("packages/runtime/library-wiki.mjs");
  if (runtimeSource.includes("./item-archive.mjs")) sharedModules.push("packages/runtime/item-archive.mjs");
  if (runtimeSource.includes("./usage-meter.mjs")) sharedModules.push("packages/runtime/usage-meter.mjs");
  if (runtimeSource.includes("./library-curation.mjs")) sharedModules.push("packages/runtime/library-curation.mjs");
  if (runtimeSource.includes("./decision-digest.mjs")) sharedModules.push("packages/runtime/decision-digest.mjs");
  if (runtimeSource.includes("./nas-script.mjs")) sharedModules.push("packages/runtime/nas-script.mjs");
}
const sessionModules = ["profiles/orca-session-policy.md", "packages/orca-adapter/setup-orca-session.mjs", "packages/orca-adapter/codex-recents.mjs"];
const optionalModules = [...sessionModules, "packages/library/checkpoints.mjs", "packages/runtime/item-progress.mjs", "packages/runtime/item-wait.mjs", "packages/runtime/work-notes.mjs", "packages/runtime/owner-approval.mjs", "packages/runtime/release-bundle.mjs", "packages/runtime/item-time.mjs", "packages/runtime/item-board.mjs", "packages/runtime/time-allotment.mjs", "packages/runtime/owner-answers.mjs", "packages/runtime/review-scope.mjs", "packages/runtime/issue-board.mjs", "packages/runtime/shared-memory.mjs", "packages/runtime/improvement-cycle.mjs", "packages/runtime/owner-requests.mjs", "packages/runtime/one-assignment.mjs", "packages/orca-adapter/named-worker.mjs",
  "packages/runtime/orca-wait-command-hook.mjs", "packages/runtime/heavy-command-gate.mjs", "packages/runtime/receive-github-review.mjs", "packages/runtime/registered-item-replies.mjs",
  "packages/runtime/trial-turns.mjs", "packages/runtime/work-capacity.mjs", "packages/profile-binding/team-agents.mts", "packages/profile-binding/team-sync.mts", "packages/profile-binding/skill-sync.mts",
  "packages/runtime/update-briefing.mjs", "packages/runtime/item-health.mjs", "packages/runtime/update-drain.mjs", "packages/runtime/claude-models.mjs", "packages/runtime/limit-resume.mjs", "platform/macos/auto-update.mjs", "packages/runtime/github-autopilot.mjs", "packages/runtime/orca-feature-watch.mjs",
  "release/autopilot-publish-macos.mjs", "release/changelog.mjs"];
const sharedPaths = git(["ls-tree", "-r", "--name-only", sharedCommit, "--",
  ...sharedModules, ...optionalModules, "profiles/roles"]).toString("utf8").split("\n")
  .filter((path) => sharedModules.includes(path) || optionalModules.includes(path)
    || /^profiles\/roles\/[a-z_]+\/SOUL\.template\.md$/.test(path));
if (sessionModules.some(path => sharedPaths.includes(path)) && !sessionModules.every(path => sharedPaths.includes(path))) {
  throw new Error("Incomplete Orca session policy package");
}
if (sharedCommit !== commit || sharedPaths.length) {
  if (!sharedModules.every((path) => sharedPaths.includes(path))) throw new Error("Incomplete shared package");
  const roles = JSON.parse(git(["show", sharedCommit + ":profiles/roles.json"]).toString("utf8"));
  for (const role of Object.keys(roles)) {
    if (!sharedPaths.includes(`profiles/roles/${role}/SOUL.template.md`)) throw new Error("Missing role template");
  }
}
mkdirSync(output, { mode: 0o700 });
const files = [...paths, ...sharedPaths].sort().map((path) => {
  const source = sharedPaths.includes(path) ? sharedCommit : commit;
  const bytes = git(["show", `${source}:${path}`]);
  const target = join(output, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes, { flag: "wx" });
  return { path, sha256: createHash("sha256").update(bytes).digest("hex") };
});
const manifest = Buffer.from(JSON.stringify({ schema: 1, commit, ...(sharedPaths.length ? { sharedCommit } : {}), platform: "darwin", arch: process.arch,
  nodeVersion: process.versions.node, orcaVersion, files }) + "\n");
writeFileSync(join(output, "manifest.json"), manifest, { flag: "wx" });
console.log(createHash("sha256").update(manifest).digest("hex"));
