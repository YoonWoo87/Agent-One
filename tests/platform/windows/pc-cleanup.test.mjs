// NAS 소유자용 PC 정리가 켜는 조건, 고르는 대상, 보관 검증 뒤 삭제를 임시 저장소로 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveFolder, cleanupSettings, findCandidates, openPcCleanup, restoreArchive, startPcCleanup } from "../../../platform/windows/pc-cleanup.mjs";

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
  // 시스템 tar는 코드 페이지에 없는 이름에서 멈출 수 있어 목록은 압축을 풀어 직접 본다.
  const listed = gunzipSync(readFileSync(receipt.archive)).toString("utf8");
  assert.match(listed, /logs\/결과\.log/u);
  assert.doesNotMatch(listed, /node_modules\/x\/big\.js/u);
  const manifest = JSON.parse(readFileSync(join(archiveRoot, "out", "MANIFEST.json"), "utf8"));
  assert.ok(manifest.some((file) => file.path === "logs/결과.log"));
});

// 정리 기능은 Windows에서만 켜진다(cleanupSettings가 다른 OS에서는 아무것도 열지 않는다). 그래서 이 시험은 Windows에서만 돈다.
test("a run archives to the NAS root, removes what it archived, and waits a day unless space is low", { skip: process.platform !== "win32" }, (t) => {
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

test("an archive is verified when file and folder names have characters no ANSI code page can hold", (t) => {
  // 한글은 한국어 코드 페이지에서는 통과하므로, 어느 코드 페이지에도 없는 글자로 한 번 더 확인한다.
  const { repo, archiveRoot } = fixture(t, "프로젝트-โปรเจกต์");
  const path = addWorktree(repo, "ผลลัพธ์");
  writeFileSync(join(path, "logs", "ผลลัพธ์-😀.log"), "thai"); old(join(path, "logs", "ผลลัพธ์-😀.log"));
  const receipt = archiveFolder(path, join(archiveRoot, "out"));
  assert.equal(receipt.state, "full_restore_verified");
  const manifest = JSON.parse(readFileSync(join(archiveRoot, "out", "MANIFEST.json"), "utf8"));
  assert.ok(manifest.some((file) => file.path === "logs/결과.log"));
  assert.ok(manifest.some((file) => file.path === "logs/ผลลัพธ์-😀.log"));
});

test("the archive is a standard tar.gz that the system tar restores, including a file larger than one gzip member", (t) => {
  const { root, archiveRoot } = fixture(t);
  // 이름이 ASCII인 폴더만 시스템 tar로 확인한다. Windows tar는 코드 페이지에 없는 이름의 항목을 읽지 못한다.
  const source = join(root, "ascii-source");
  mkdirSync(join(source, "logs"), { recursive: true });
  const big = randomBytes(9 * 1024 * 1024);
  const longName = `${"long-name-".repeat(11)}.txt`;
  writeFileSync(join(source, "a.txt"), "a");
  writeFileSync(join(source, "logs", "big.bin"), big);
  writeFileSync(join(source, "logs", longName), "long");
  const receipt = archiveFolder(source, join(archiveRoot, "out"));
  const restored = mkdtempSync(join(tmpdir(), "ao-system-tar-"));
  t.after(() => rmSync(restored, { recursive: true, force: true }));
  execFileSync("tar", ["-xzf", "-"], { cwd: restored, input: readFileSync(receipt.archive), stdio: ["pipe", "ignore", "pipe"] });
  assert.ok(readFileSync(join(restored, "logs", "big.bin")).equals(big));
  assert.equal(readFileSync(join(restored, "logs", longName), "utf8"), "long");
  assert.equal(readFileSync(join(restored, "a.txt"), "utf8"), "a");
});

test("empty folders and names with line-separator characters survive the archive and its restore check", (t) => {
  const { repo, archiveRoot } = fixture(t);
  const path = addWorktree(repo, "merged");
  mkdirSync(join(path, "빈 폴더", "안쪽"), { recursive: true });
  writeFileSync(join(path, "logs", "줄\u2028바꿈.log"), "separator");
  const receipt = archiveFolder(path, join(archiveRoot, "out"));
  assert.equal(receipt.state, "full_restore_verified");
  assert.match(gunzipSync(readFileSync(receipt.archive)).toString("utf8"), /빈 폴더\/안쪽\//u);
});

test("a folder holding a link is refused, so nothing is archived and the caller keeps it", (t) => {
  const { root, repo, archiveRoot } = fixture(t);
  const path = addWorktree(repo, "merged");
  const outside = join(root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(path, "linked"), "junction");
  assert.throws(() => archiveFolder(path, join(archiveRoot, "out")), /cannot archive a link: linked/u);
  assert.equal(existsSync(join(archiveRoot, "out", "merged.tar.gz")), false);
  assert.equal(existsSync(join(archiveRoot, "out", "merged.tar.gz.partial")), false);
});

test("a project list that is not an array turns the feature off instead of throwing", () => {
  const base = { nas: { uncRoot: "\\\\nas\\x" }, pcCleanup: { enabled: true, archiveRoot: "\\\\nas\\Archive" } };
  for (const projects of ["oops", { name: "p" }, 7, null]) assert.equal(cleanupSettings({ ...base, pcCleanup: { ...base.pcCleanup, projects } }, "win32"), undefined);
});

test("a failing check at start or on the timer is logged and never reaches the viewer process", { skip: process.platform !== "win32" }, async (t) => {
  const { root, repo } = fixture(t);
  const config = { nas: { uncRoot: "\\\\nas\\x" }, pcCleanup: { enabled: true, archiveRoot: "\\\\nas\\Archive", minFreeGb: 1, projects: [{ name: "p", path: repo, mainRef: "main" }] } };
  const configPath = join(root, "config.json");
  // 마지막 실행이 2시간 전이면 due()가 여유 공간을 읽는다. 프로젝트 드라이브가 사라지면 그 읽기가 던진다.
  writeFileSync(join(root, "pc-cleanup-state.json"), JSON.stringify({ lastRun: Date.now() - 2 * 3600_000 }));
  const logs = [];
  const gone = () => { throw Object.assign(new Error("ENOENT: statfs"), { code: "ENOENT" }); };
  let stop;
  assert.doesNotThrow(() => { stop = startPcCleanup(config, configPath, { every: 10, start: () => { throw new Error("spawn failed"); }, free: gone, log: (line) => logs.push(line) }); });
  await new Promise((done) => setTimeout(done, 80));
  stop();
  assert.ok(logs.some((line) => /ENOENT/u.test(String(line))));
  // 여유 공간이 모자라 시작해야 하는데 프로세스를 띄우지 못해도 같은 방식으로 기록만 한다.
  const spawnLogs = [];
  assert.doesNotThrow(() => { stop = startPcCleanup(config, configPath, { every: 10, start: () => { throw new Error("spawn failed"); }, free: () => 0, log: (line) => spawnLogs.push(line) }); });
  await new Promise((done) => setTimeout(done, 80));
  stop();
  assert.ok(spawnLogs.some((line) => /spawn failed/u.test(String(line))));
});

test("a second run on the same day never overwrites an archive that is already on the NAS", { skip: process.platform !== "win32" }, (t) => {
  const { root, repo, archiveRoot } = fixture(t);
  const config = { nas: { uncRoot: "\\\\nas\\x" }, pcCleanup: { enabled: true, archiveRoot: "\\\\placeholder", projects: [{ name: "p", path: repo, mainRef: "main" }] } };
  const cleanup = openPcCleanup(config, root, { freeGb: () => 100, log: () => {} });
  cleanup.settings.archiveRoot = archiveRoot;
  const at = Date.now();
  addWorktree(repo, "merged");
  assert.equal(cleanup.run(at).removed, 1);
  const first = readFileSync(join(archiveRoot, "p", `pc-cleanup-${new Date(at).toISOString().slice(0, 10).replaceAll("-", "")}`, "worktrees", "merged", "merged.tar.gz"));
  // 같은 이름의 작업 사본이 다시 생겨 같은 날 또 정리된다.
  addWorktree(repo, "merged", { branch: "merged-again" });
  const second = cleanup.run(at);
  assert.deepEqual([second.archived, second.removed, second.failed], [1, 1, []]);
  const day = join(archiveRoot, "p", `pc-cleanup-${new Date(at).toISOString().slice(0, 10).replaceAll("-", "")}`, "worktrees");
  assert.ok(readFileSync(join(day, "merged", "merged.tar.gz")).equals(first));
  assert.ok(existsSync(join(day, "merged-2", "merged.tar.gz")));
});

test("archiveFolder refuses to replace an archive that already exists", (t) => {
  const { repo, archiveRoot } = fixture(t);
  const path = addWorktree(repo, "merged");
  archiveFolder(path, join(archiveRoot, "out"));
  const before = readFileSync(join(archiveRoot, "out", "merged.tar.gz"));
  assert.throws(() => archiveFolder(path, join(archiveRoot, "out")), /already exists/u);
  assert.ok(readFileSync(join(archiveRoot, "out", "merged.tar.gz")).equals(before));
});

test("a work folder that holds a nested git clone is neither archived nor deleted", (t) => {
  const { repo } = fixture(t);
  for (const [folder, file] of [["AO-PLAIN", "design.md"], ["AO-CLONE", join("repo", ".git", "HEAD")], ["AO-NESTED", join("a", "b", ".git")]]) {
    const path = join(repo, ".agent-one", folder, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "x"); old(path);
  }
  const picked = findCandidates({ name: "p", path: repo, mainRef: "main" }, 7).map((c) => c.path.split(/[\\/]/u).at(-1));
  assert.deepEqual(picked, ["AO-PLAIN"]);
});

test("restoring refuses entry names with a backslash or a colon, so nothing is written outside the restore folder", (t) => {
  const { root } = fixture(t);
  for (const name of ["..\\evil.txt", "sub\\..\\..\\evil.txt", "C:evil.txt"]) {
    const header = Buffer.alloc(512);
    Buffer.from(name).copy(header, 0);
    Buffer.from("0000644\0").copy(header, 100); Buffer.from("00000000004\0").copy(header, 124);
    header.fill(0x20, 148, 156); header[156] = 0x30; Buffer.from("ustar\0" + "00").copy(header, 257);
    let sum = 0; for (const byte of header) sum += byte;
    Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ").copy(header, 148);
    const packed = gzipSync(Buffer.concat([header, Buffer.from("evil".padEnd(512, "\0")), Buffer.alloc(1024)]));
    const partial = join(root, "bad.tar.gz");
    writeFileSync(partial, packed);
    const restore = join(root, "restore", "inner");
    mkdirSync(restore, { recursive: true });
    assert.throws(() => restoreArchive(partial, [packed.length], restore), /unsafe path/u);
    assert.equal(existsSync(join(root, "restore", "evil.txt")), false);
    assert.equal(existsSync(join(root, "evil.txt")), false);
  }
});
