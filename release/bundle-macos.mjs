import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [commit, orcaVersion, archive] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit ?? "") || !/^\d+\.\d+\.\d+$/.test(orcaVersion ?? "") || !archive)
  throw new Error("Usage: node release/bundle-macos.mjs <reviewed-commit> <orca-version> <new-tar.gz>");
const repo = resolve(import.meta.dirname, "..");
const source = (path) => execFileSync("git", ["show", commit + ":" + path], { cwd: repo });
const work = mkdtempSync(join(tmpdir(), "agent-one-dist-"));
const contents = join(work, "Agent-One");
mkdirSync(contents, {mode:0o700});
const builder = join(repo, "release/create-macos-package.mjs");
if (!readFileSync(builder).equals(source("release/create-macos-package.mjs")))
  throw new Error("Use the release builder from the reviewed commit");
const digest = execFileSync(process.execPath, [builder, join(contents,"package"), commit, orcaVersion], {encoding:"utf8"}).trim();
for (const path of ["release/prepare-macos-operations.mjs","platform/macos/manage.mjs",
  "docs/operations/macos.md","docs/operations/github-review-receipt.md","docs/operations/registered-item-replies.md","docs/compat/providers.md"]) {
  mkdirSync(dirname(join(contents,path)),{recursive:true});
  writeFileSync(join(contents,path),source(path),{flag:"wx"});
}
writeFileSync(join(contents,"manifest.sha256"),digest+"\n",{flag:"wx"});
const output=resolve(archive);
const fd=openSync(output,"wx",0o600);
try {
  execFileSync("/usr/bin/tar",["-czf","-","-C",work,"Agent-One"],{stdio:["ignore",fd,"pipe"]});
} finally { closeSync(fd); }
const sha256=createHash("sha256").update(readFileSync(output)).digest("hex");
console.log(JSON.stringify({commit,orcaVersion,archive:output,sha256,manifestSha256:digest}));
