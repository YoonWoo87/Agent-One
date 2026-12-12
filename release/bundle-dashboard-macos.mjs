import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const [commit, destination] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(commit ?? "") || !destination) {
  throw new Error("Usage: node release/bundle-dashboard-macos.mjs <commit SHA> <new tar.gz>");
}

const files = [
  "contracts/archive-v1.mts",
  "contracts/draft.mts",
  "docs/optional/dashboard.md",
  "packages/library/filesystem-archive.mts",
  "packages/library/wiki-store.mts",
  "packages/orca-adapter/cli.mts",
  "packages/runtime/project-session.mjs",
  "packages/viewer/original-viewer.mts",
  "packages/viewer/workspace/app-icon-192.png",
  "packages/viewer/workspace/app-icon-512.png",
  "packages/viewer/workspace/app.webmanifest",
  "packages/viewer/workspace/bot-avatars.png",
  "packages/viewer/workspace/index.html",
  "packages/viewer/workspace/space.css",
  "packages/viewer/workspace/space.js",
  "packages/viewer/workspace/version.json",
  "platform/macos/bind-owner-nas.mts",
  "platform/macos/work-chat-metadata.mjs",
  "platform/macos/work-intake.mjs",
  "platform/macos/work-reader.mts",
  "platform/macos/work-space.mjs",
  "platform/macos/work-viewer.mjs",
];

const repo = resolve(import.meta.dirname, "..");
const git = args => execFileSync("git", args, {cwd:repo});
if (git(["rev-parse","--verify",commit+"^{commit}"]).toString().trim() !== commit) {
  throw new Error("Use the full SHA of a dashboard commit");
}
const versionFiles = ["platform/macos/work-core-version.mjs","platform/macos/work-versions.mjs","packages/runtime/viewer-proof.mjs"];
files.push(...git(["ls-tree","-r","--name-only",commit,"--",...versionFiles]).toString("utf8").trim().split("\n").filter(Boolean));
const tar = git(["archive","--format=tar",commit,"--",...files]);
const output = resolve(destination);
const fd = openSync(output,"wx",0o600);
try {
  execFileSync("/usr/bin/gzip",["-n"],{input:tar,stdio:["pipe",fd,"pipe"]});
} finally {
  closeSync(fd);
}
const sha256 = createHash("sha256").update(readFileSync(output)).digest("hex");
console.log(JSON.stringify({commit,archive:output,sha256}));
