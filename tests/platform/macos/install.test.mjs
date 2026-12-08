import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manage = new URL("../../../platform/macos/manage.mjs", import.meta.url);

test("Mac private install selects verified bytes and returns to a staged previous release", { skip: process.platform !== "darwin" }, () => {
  const scratch = mkdtempSync(join(tmpdir(), "agent-one-mac-install-"));
  const root = join(scratch, "private");
  const command = (...args) => spawnSync(process.execPath, [manage.pathname, ...args], { encoding: "utf8" });
  const status = () => JSON.parse(command("status", root).stdout).selected;
  const cli = join(scratch, "orca");
  writeFileSync(cli, "#!/bin/sh\nprintf '1.4.282\\n'\n", { mode: 0o700 });
  function make(version, n) {
    const directory = join(scratch, "candidate-" + n);
    const paths = ["platform/macos/manage.mjs", "packages/core/goal-ledger.mts"];
    if (n === "2") paths.push("platform/macos/bind-owner-nas.mts", "packages/runtime/assignments.mjs",
      "packages/runtime/project-session.mjs", "packages/library/checkpoints.mjs");
    const files = paths.map((path) => {
      const target = join(directory, path);
      mkdirSync(dirname(target), { recursive: true });
      const content = Buffer.from("candidate fixture " + n + " " + path);
      writeFileSync(target, content);
      return { path, sha256: hash(content) };
    });
    const manifest = Buffer.from(JSON.stringify({ schema: 1, platform: "darwin", arch: process.arch,
      nodeVersion: process.versions.node, orcaVersion: version, commit: n.repeat(40), files }));
    writeFileSync(join(directory, "manifest.json"), manifest);
    return { directory, expected: hash(manifest) };
  }
  const run = (...args) => {
    const result = command(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const one = make("1.4.282", "1");
  const two = make("1.4.282", "2");
  const otherVersion = make("1.4.285", "3");
  assert.equal(status(), null);
  assert.equal(existsSync(root), false);
  for (const item of [one, two, otherVersion]) run("stage", root, item.expected, item.directory);
  run("stage", root, one.expected, one.directory);
  assert.equal(status(), null);
  run("select", root, one.expected, cli);
  run("select", root, two.expected, cli);
  assert.equal(status(), two.expected);
  assert.equal(existsSync(join(root, "releases", two.expected, "platform/macos/bind-owner-nas.mts")), true);
  assert.equal(existsSync(join(root, "releases", two.expected, "packages/runtime/project-session.mjs")), true);
  run("select", root, otherVersion.expected, cli);
  assert.equal(status(), otherVersion.expected);
  run("select", root, one.expected, cli);
  assert.equal(status(), one.expected);

  const corrupt = make("1.4.282", "4");
  writeFileSync(join(corrupt.directory, "packages/core/goal-ledger.mts"), "changed");
  assert.equal(command("stage", root, corrupt.expected, corrupt.directory).status, 1);
  assert.equal(status(), one.expected);
});

test("the exact Mac distribution stages with its bundled manager and includes the review guide", {
  skip: process.platform !== "darwin",
}, () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "agent-one-mac-bundle-"));
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const archive = join(scratch.path, "release.tar.gz");
  const built = JSON.parse(execFileSync(process.execPath,
    [join(repo, "release/bundle-macos.mjs"), commit, "1.4.291", archive], { cwd: repo, encoding: "utf8" }));
  assert.equal(built.commit, commit);
  assert.equal(built.sha256, hash(readFileSync(archive)));
  execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", scratch.path]);
  const distribution = join(scratch.path, "Agent-One");
  const manager = join(distribution, "platform/macos/manage.mjs");
  const root = join(scratch.path, "private");
  const digest = readFileSync(join(distribution, "manifest.sha256"), "utf8").trim();
  assert.equal(digest, built.manifestSha256);
  execFileSync(process.execPath, [manager, "stage", root, digest, join(distribution, "package")]);
  assert.equal(hash(readFileSync(join(root, "releases", digest, "manifest.json"))), digest);
  const staged = join(root, "releases", digest);
  execFileSync(process.execPath, ["--input-type=module", "-e",
    'import {pathToFileURL} from "node:url"; await import(pathToFileURL(process.argv[1]));',
    join(staged, "platform/macos/operate.mjs")]);
  const guide = join(distribution, "docs/operations/macos.md");
  assert.match(readFileSync(guide, "utf8"), /\]\(github-review-receipt\.md\)/u);
  assert.match(readFileSync(join(dirname(guide), "github-review-receipt.md"), "utf8"), /receive-github-review\.mjs/u);
});
