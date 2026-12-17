// NAS 소유자용 PC 정리가 켜는 조건, 고르는 대상, 보관 검증 뒤 삭제를 임시 저장소로 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveFolder, cleanupSettings, findCandidates, openPcCleanup } from "../../../platform/windows/pc-cleanup.mjs";

const day = 24 * 3600_000;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const old = (path) => { const at = new Date(Date.now() - 30 * day); utimesSync(path, at, at); };

function fixture(t, projectName = "프로젝트") {
  const root = mkdtempSync(join(tmpdir(), "ao-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, projectName);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.invalid"); git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "a");
  git(repo, "add", "."); git(repo, "commit", "-qm", "a");
  writeFileSync(join(repo, ".gitignore"), ".worktrees/\nlogs/\nnode_modules/\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "ignore");
  const archiveRoot = join(root, "nas");
  mkdirSync(archiveRoot);
  return { root, repo, archiveRoot };
}

function addWorktree(repo, name, { branch = name, from = "main" } = {}) {
  const path = join(repo, ".worktrees", name);
  git(repo, "worktree", "add", "-q", "-b", branch, path, from);
  mkdirSync(join(path, "logs"), { recursive: true });
  writeFileSync(join(path, "logs", "결과.log"), "kept");
  mkdirSync(join(path, "node_modules", "x"), { recursive: true });
  writeFileSync(join(path, "node_modules", "x", "big.js"), "cache");
  for (const file of [join(path, "logs", "결과.log"), join(path, "node_modules", "x", "big.js"), join(path, "a.txt"), join(path, ".gitignore")]) old(file);
  return path;
}

test("it stays off without NAS, on Mac, or until the owner turns it on with an archive root", () => {
  const project = { name: "p", path: tmpdir() };
  const on = { nas: { uncRoot: "\\\\nas\\home\\Library" }, pcCleanup: { enabled: true, archiveRoot: "\\\\nas\\home\\ProjectArchive", projects: [project] } };
  assert.ok(cleanupSettings(on, "win32"));
  assert.equal(cleanupSettings(on, "darwin"), undefined);
  assert.equal(cleanupSettings({ ...on, nas: undefined }, "win32"), undefined);
  assert.equal(cleanupSettings({ ...on, pcCleanup: { ...on.pcCleanup, enabled: false } }, "win32"), undefined);
  assert.equal(cleanupSettings({ ...on, pcCleanup: { ...on.pcCleanup, archiveRoot: "C:\\backup" } }, "win32"), undefined);
  const defaults = cleanupSettings(on, "win32");
  assert.equal(defaults.retentionDays, 7);
  assert.equal(defaults.minFreeGb, 50);
});

test("only merged, clean, untouched worktrees and old work folders are picked", (t) => {
  const { repo } = fixture(t);
  const merged = addWorktree(repo, "merged");
  const changed = addWorktree(repo, "changed");
  writeFileSync(join(changed, "a.txt"), "edited"); old(join(changed, "a.txt"));
  const ahead = addWorktree(repo, "ahead");
  writeFileSync(join(ahead, "b.txt"), "b"); git(ahead, "add", "."); git(ahead, "commit", "-qm", "b"); old(join(ahead, "b.txt"));
  const fresh = addWorktree(repo, "fresh");
  writeFileSync(join(fresh, "logs", "new.log"), "today");
  mkdirSync(join(repo, ".agent-one", "AO-OLD"), { recursive: true });
  writeFileSync(join(repo, ".agent-one", "AO-OLD", "design.md"), "x"); old(join(repo, ".agent-one", "AO-OLD", "design.md"));
  mkdirSync(join(repo, ".agent-one", "AO-NOW"), { recursive: true });
  writeFileSync(join(repo, ".agent-one", "AO-NOW", "design.md"), "x");
  const picked = findCandidates({ name: "p", path: repo, mainRef: "main" }, 7).map((c) => c.path.split(/[\\/]/u).at(-1)).sort();
  assert.deepEqual(picked, ["AO-OLD", "merged"]);
  assert.ok(existsSync(merged));
});

test("an archive is kept only after a full restore matches every file, and caches are left out", (t) => {
  const { repo, archiveRoot } = fixture(t);
  const path = addWorktree(repo, "merged");
  const receipt = archiveFolder(path, join(archiveRoot, "out"));
  assert.equal(receipt.state, "full_restore_verified");
  const listed = execFileSync("tar", ["-tzf", "-"], { encoding: "utf8", input: readFileSync(receipt.archive) });
  // tar 목록은 OS 코드 페이지로 나오므로 한글 이름은 매니페스트로 확인한다.
  assert.match(listed, /logs\/[^\r\n]+\.log/u);
  assert.doesNotMatch(listed, /node_modules/u);
  const manifest = JSON.parse(readFileSync(join(archiveRoot, "out", "MANIFEST.json"), "utf8"));
  assert.ok(manifest.some((file) => file.path === "logs/결과.log"));
});

test("a run archives to the NAS root, removes what it archived, and waits a day unless space is low", (t) => {
  const { root, repo, archiveRoot } = fixture(t);
  const merged = addWorktree(repo, "merged");
  const config = { nas: { uncRoot: "\\\\nas\\x" }, pcCleanup: { enabled: true, archiveRoot: "\\\\placeholder", projects: [{ name: "p", path: repo, mainRef: "main" }] } };
  let free = 100;
  const cleanup = openPcCleanup(config, root, { freeGb: () => free, log: () => {} });
  cleanup.settings.archiveRoot = archiveRoot;
  assert.equal(cleanup.due(), true);
  const result = cleanup.run();
  assert.deepEqual([result.archived, result.removed, result.failed], [1, 1, []]);
  assert.equal(existsSync(merged), false);
  assert.doesNotMatch(git(repo, "worktree", "list"), /merged/u);
  assert.equal(cleanup.due(), false);
  free = 10;
  assert.equal(cleanup.due(Date.now() + 2 * 3600_000), true);
});

// 8.3 짧은 이름으로 준 경로를 만든다. 짧은 이름을 끈 볼륨이면 원래 경로가 그대로 나온다.
const shortName = (path) => process.platform === "win32"
  ? execFileSync("cmd.exe", ["/d", "/c", `for %I in ("${path}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true }).trim()
  : path;

test("a worktree is picked even when the project path is given as a short 8.3 name", (t) => {
  const { repo } = fixture(t, "long-project-folder-name");
  addWorktree(repo, "merged");
  const picked = findCandidates({ name: "p", path: shortName(repo), mainRef: "main" }, 7).map((c) => c.path.split(/[\\/]/u).at(-1));
  assert.deepEqual(picked, ["merged"]);
});

test("an archive is verified when the folder name has characters no ANSI code page can hold", (t) => {
  // 한글은 한국어 코드 페이지에서는 통과하므로, 어느 코드 페이지에도 없는 글자로 한 번 더 확인한다.
  const { repo, archiveRoot } = fixture(t, "프로젝트-โปรเจกต์");
  const path = addWorktree(repo, "ผลลัพธ์");
  const receipt = archiveFolder(path, join(archiveRoot, "out"));
  assert.equal(receipt.state, "full_restore_verified");
  const manifest = JSON.parse(readFileSync(join(archiveRoot, "out", "MANIFEST.json"), "utf8"));
  assert.ok(manifest.some((file) => file.path === "logs/결과.log"));
});
