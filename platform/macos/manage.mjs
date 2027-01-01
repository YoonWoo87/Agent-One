import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const hex = /^[0-9a-f]{64}$/;
const payloadPath = /^(?:platform\/macos\/(?:(?:manage|operate|runtime|setup-orca-session|auto-update)\.mjs|bind-owner-nas\.mts)|(?:contracts|packages\/(?:core|orca-adapter|library|viewer|profile-binding))\/[a-z0-9-]+\.mts|packages\/library\/checkpoints\.mjs|packages\/orca-adapter\/(?:named-worker|codex-recents|setup-orca-session)\.mjs|packages\/runtime\/(?:viewer-proof|runtime|mcp|assignments|item-progress|orca-wait-command-hook|heavy-command-gate|nas-deployment|trial-turns|project-session|receive-github-review|registered-item-replies|work-capacity|update-briefing|update-drain|claude-models|limit-resume|github-autopilot|orca-feature-watch|library-wiki|item-archive|library-curation|usage-meter|decision-digest|item-health|item-wait|work-notes|nas-script|owner-approval|release-bundle|item-time|item-board|time-allotment|owner-answers|review-scope|issue-board|shared-memory|improvement-cycle|finish-track|owner-requests|one-assignment)\.mjs|release\/(?:autopilot-publish-macos|changelog)\.mjs|profiles\/(?:roles\.json|orca-session-policy\.md)|skills\/catalog\/sources\.json|profiles\/roles\/[a-z_]+\/SOUL\.template\.md)$/;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fileInside(root, relative) {
  const path = join(root, relative);
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error("Package entry is not a plain file");
  return path;
}

function inspect(directory, expected) {
  if (!hex.test(expected ?? "")) throw new Error("Expected a trusted manifest SHA-256");
  const root = realpathSync(directory);
  const manifestBytes = readFileSync(fileInside(root, "manifest.json"));
  if (digest(manifestBytes) !== expected) throw new Error("Release manifest SHA-256 mismatch");
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (manifest.schema !== 1 || manifest.platform !== process.platform || manifest.arch !== process.arch
    || manifest.nodeVersion !== process.versions.node || !/^\d+\.\d+\.\d+$/.test(manifest.orcaVersion)
    || !/^[0-9a-f]{40}$/.test(manifest.commit) || !Array.isArray(manifest.files)
    || !manifest.files.some(({ path }) => path === "platform/macos/manage.mjs")
    || !manifest.files.some(({ path }) => path === "packages/core/goal-ledger.mts")) {
    throw new Error("Release manifest is incompatible");
  }
  const paths = new Set();
  for (const { path, sha256 } of manifest.files) {
    if (!payloadPath.test(path) || !hex.test(sha256) || paths.has(path)) throw new Error("Invalid package layout");
    paths.add(path);
    if (digest(readFileSync(fileInside(root, path))) !== sha256) throw new Error("Release file SHA-256 mismatch");
  }
  return { root, manifestBytes, manifest };
}

function privateRoot(path) {
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error("A private user-owned installation root is required");
  }
  return realpathSync(path);
}

function stage(root, directory, expected) {
  const source = inspect(directory, expected);
  const releases = join(root, "releases");
  if (!existsSync(releases)) mkdirSync(releases, { mode: 0o700 });
  if (realpathSync(releases) !== releases) throw new Error("Release directory is redirected");
  const target = join(releases, expected);
  if (existsSync(target)) {
    if (realpathSync(target) !== target) throw new Error("Release directory is redirected");
    inspect(target, expected);
    return;
  }
  const temporary = mkdtempSync(join(releases, ".stage-"));
  for (const { path } of source.manifest.files) {
    const targetFile = join(temporary, path);
    mkdirSync(dirname(targetFile), { recursive: true });
    copyFileSync(fileInside(source.root, path), targetFile);
  }
  writeFileSync(join(temporary, "manifest.json"), source.manifestBytes, { flag: "wx", mode: 0o600 });
  inspect(temporary, expected);
  renameSync(temporary, target);
}

function checkSelection(root, expected, executable) {
  if (!hex.test(expected ?? "")) throw new Error("Expected a staged release SHA-256");
  const directory = join(root, "releases", expected);
  if (realpathSync(directory) !== directory) throw new Error("Staged release is redirected");
  inspect(directory, expected);
  const orcaVersion = execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(orcaVersion)) throw new Error("Unable to identify the installed Orca CLI");
}

function select(root, expected, executable) {
  checkSelection(root, expected, executable);
  const pointer = join(root, ".selection-" + randomUUID());
  writeFileSync(pointer, expected + "\n", { flag: "wx", mode: 0o600 });
  renameSync(pointer, join(root, "selected"));
}

const [action, installPath, value, source] = process.argv.slice(2);
try {
  if (process.platform !== "darwin" || !installPath || !resolve(installPath).startsWith("/")) throw new Error("macOS root is required");
  if (action === "stage" && hex.test(value ?? "") && source) stage(privateRoot(resolve(installPath)), source, value);
  else if (action === "check" && hex.test(value ?? "")) checkSelection(privateRoot(resolve(installPath)), value, source ?? "orca");
  else if (action === "select" && hex.test(value ?? "")) select(privateRoot(resolve(installPath)), value, source ?? "orca");
  else if (action === "status" || action === "run") {
    if (!existsSync(resolve(installPath))) {
      if (action === "run") throw new Error("No selected release");
      console.log(JSON.stringify({ selected: null }));
      process.exit(0);
    }
    const root = privateRoot(resolve(installPath));
    const pointer = join(root, "selected");
    const selected = existsSync(pointer) ? readFileSync(fileInside(root, "selected"), "utf8").trim() : null;
    if (action==="run" && source==="item-turn-end" && selected!==process.argv[6]) process.exit(0);
    if (selected) {
      if (!hex.test(selected)) throw new Error("Invalid selected release");
      const release = join(root, "releases", selected);
      if (realpathSync(release) !== release) throw new Error("Selected release is redirected");
      inspect(release, selected);
    }
    if (action === "run") {
      if (!selected || !value || !source) throw new Error("Expected selected release and private configuration");
      const dir = join(root, "releases", selected);
      const { manifest } = inspect(dir, selected);
      if (!["operate.mjs","runtime.mjs"].every(name => manifest.files.some(f => f.path === "platform/macos/"+name))) throw new Error("Selected release does not supply operational entry");
      const { operate } = await import(new URL("platform/macos/operate.mjs", pathToFileURL(dir+"/")));
      await operate(value, source, process.argv.slice(6));
    } else console.log(JSON.stringify({ selected }));
  } else throw new Error("Usage: manage.mjs stage|check|select|status <private-root> [digest] [package-dir|orca-executable]");
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : "Operation failed") + "\n");
  process.exitCode = 1;
}
