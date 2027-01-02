// NAS 소유자용 PC 정리가 켜는 조건, 고르는 대상, 보관 검증 뒤 삭제를 임시 저장소로 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { archiveFolder, cleanupSettings, findCandidates, nasInUse, openPcCleanup, referencedPaths, restoreArchive, startPcCleanup } from "../../../platform/windows/pc-cleanup.mjs";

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

// 닫힌 Item 7만 있는 Orca와, NAS를 쓰는 작업이 없는 원장을 흉내 낸다.
const closed = (...numbers) => async (args) => args[2] === "list"
  ? { ok: true, result: { botId: "bot", items: numbers.map((number) => ({ number, status: "done" })) } }
  : { ok: true, result: { item: { number: Number(args[3]), status: numbers.includes(Number(args[3])) ? "done" : "in_progress" } } };

function openLedger(root) {
  const db = new DatabaseSync(join(root, "runtime.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_nas_request(last_state TEXT, updated_at INTEGER);
    CREATE TABLE IF NOT EXISTS runtime_nas_script_run(state TEXT, started_at INTEGER);
    CREATE TABLE IF NOT EXISTS runtime_nas_operation_run(state TEXT, started_at INTEGER);`);
  return db;
}

// 실제 설정에는 UNC 경로만 되므로, 연 뒤에 보관 위치만 시험 폴더로 바꾼다.
function openFor({ root, repo, archiveRoot }, options = {}) {
  openLedger(root).close();
  const config = { producerId: "bot", nas: { uncRoot: "\\\\nas\\x" }, pcCleanup: { enabled: true, archiveRoot: "\\\\placeholder", projects: [{ name: "p", path: repo, mainRef: "main" }] } };
  const cleanup = openPcCleanup(config, root, { freeGb: () => 100, log: () => {}, call: closed(7), ...options });
  cleanup.settings.archiveRoot = archiveRoot;
  return cleanup;
}

function addWork(repo, name, files = { "design.md": "x" }) {
  const path = join(repo, ".agent-one", name);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(path, file, ".."), { recursive: true });
    writeFileSync(join(path, file), text); old(join(path, file));
  }
  return path;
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
test("a run archives to the NAS root, removes what it archived, and waits a day unless space is low", { skip: process.platform !== "win32" }, async (t) => {
  const at = fixture(t), { repo } = at;
  const merged = addWorktree(repo, "p-7-merged");
  let free = 100;
  const cleanup = openFor(at, { freeGb: () => free });
  assert.equal(cleanup.due(), true);
  const result = await cleanup.run();
  assert.deepEqual([result.archived, result.removed, result.failed], [1, 1, []]);
  assert.equal(existsSync(merged), false);
  assert.doesNotMatch(git(repo, "worktree", "list"), /p-7-merged/u);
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

test("a second run on the same day never overwrites an archive that is already on the NAS", { skip: process.platform !== "win32" }, async (t) => {
  const place = fixture(t), { repo, archiveRoot } = place;
  const cleanup = openFor(place);
  const at = Date.now();
  addWorktree(repo, "p-7-merged");
  assert.equal((await cleanup.run(at)).removed, 1);
  const first = readFileSync(join(archiveRoot, "p", `pc-cleanup-${new Date(at).toISOString().slice(0, 10).replaceAll("-", "")}`, "worktrees", "p-7-merged", "p-7-merged.tar.gz"));
  // 같은 이름의 작업 사본이 다시 생겨 같은 날 또 정리된다.
  addWorktree(repo, "p-7-merged", { branch: "merged-again" });
  const second = await cleanup.run(at);
  assert.deepEqual([second.archived, second.removed, second.failed], [1, 1, []]);
  const day = join(archiveRoot, "p", `pc-cleanup-${new Date(at).toISOString().slice(0, 10).replaceAll("-", "")}`, "worktrees");
  assert.ok(readFileSync(join(day, "p-7-merged", "p-7-merged.tar.gz")).equals(first));
  assert.ok(existsSync(join(day, "p-7-merged-2", "p-7-merged.tar.gz")));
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

const names = (list) => list.map((entry) => entry.path.split(/[\\/]/u).at(-1)).sort();
const windowsOnly = { skip: process.platform !== "win32" };

test("a worktree with paths longer than 260 characters is removed whole, also when git's own long path setting is off", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  git(repo, "config", "core.longpaths", "false");
  const path = addWorktree(repo, "p-7-long");
  const deep = join(path, "node_modules", ...Array.from({ length: 6 }, (_, index) => `${index}`.repeat(50)));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "big.js"), "cache");
  assert.ok(join(deep, "big.js").length > 300);
  const result = await openFor(at).run();
  assert.deepEqual([result.archived, result.removed, result.failed], [1, 1, []]);
  assert.equal(existsSync(path), false);
  assert.doesNotMatch(git(repo, "worktree", "list"), /p-7-long/u);
  assert.equal(git(repo, "config", "core.longpaths").trim(), "false");
});

test("folders of an open Item, or with no known Item, stay on the PC", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  addWork(repo, "AO-P-7-FIX-1"); addWork(repo, "AO-P-8-FIX-1"); addWork(repo, "AO-OTHER-7-FIX-1"); addWork(repo, "handoff"); addWork(repo, "AO-P-7R2-PM-1");
  addWorktree(repo, "p-7-done"); addWorktree(repo, "p-8-open"); addWorktree(repo, "research");
  const cleanup = openFor(at), seen = await cleanup.preview();
  assert.deepEqual(names(seen.move), ["AO-P-7-FIX-1", "p-7-done"]);
  const reasons = Object.fromEntries(seen.keep.map((entry) => [entry.path.split(/[\\/]/u).at(-1), entry.reason]));
  assert.deepEqual(reasons, { "AO-P-8-FIX-1": "item_not_closed", "AO-OTHER-7-FIX-1": "item_unknown", handoff: "item_unknown", "AO-P-7R2-PM-1": "item_unknown", "p-8-open": "item_not_closed", research: "item_unknown" });
  await cleanup.run();
  assert.ok(existsSync(join(repo, ".agent-one", "AO-P-8-FIX-1")));
  assert.equal(existsSync(join(repo, ".agent-one", "AO-P-7-FIX-1")), false);
});

test("nothing is moved when the Item list is incomplete, and it is tried again within the hour", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  const path = addWork(repo, "AO-P-7-FIX-1");
  for (const call of [async () => { throw new Error("orca is away"); }, async () => ({ ok: true, result: { botId: "bot", items: [{ number: 7, status: "done" }], nextCursor: "same" } })]) {
    const cleanup = openFor(at, { call });
    assert.equal((await cleanup.run()).archived, 0);
    assert.ok(existsSync(path));
    assert.equal(cleanup.due(), true);
  }
});

test("an Item reopened while its folder was being archived keeps the folder", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  const path = addWork(repo, "AO-P-7-FIX-1"), list = closed(7), reopened = closed();
  const result = await openFor(at, { call: (args) => (args[2] === "list" ? list : reopened)(args) }).run();
  assert.equal(result.removed, 0);
  assert.ok(existsSync(path));
});

test("folders the deployment records point at stay, also when named through a junction", windowsOnly, async (t) => {
  const at = fixture(t), { root, repo } = at;
  addWork(repo, "AO-P-7-DEPLOY-1"); addWork(repo, "AO-P-7-DEPLOY-2"); addWork(repo, "AO-P-7-FIX-1");
  symlinkSync(join(repo, ".agent-one", "AO-P-7-DEPLOY-2"), join(root, "linked"), "junction");
  writeFileSync(join(root, "nas-deployment.json"), JSON.stringify({ p: { approved: {
    a: { bundle: join(repo, ".agent-one", "AO-P-7-DEPLOY-1", "gone", "source.bundle") }, b: { files: [join(root, "linked", "design.md")] } } } }));
  const seen = await openFor(at).preview();
  assert.deepEqual(names(seen.move), ["AO-P-7-FIX-1"]);
  assert.deepEqual(seen.keep.map((entry) => entry.reason), ["deployment_record", "deployment_record"]);
  writeFileSync(join(root, "nas-deployment.json"), "{broken");
  assert.throws(() => referencedPaths(root));
  assert.equal((await openFor(at).run()).archived, 0);
});

test("the comparison point can be a commit, and work it does not contain is kept", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  addWorktree(repo, "p-7-running");
  writeFileSync(join(repo, ".worktrees", "p-7-running", "b.txt"), "b");
  git(join(repo, ".worktrees", "p-7-running"), "add", "."); git(join(repo, ".worktrees", "p-7-running"), "commit", "-qm", "b"); old(join(repo, ".worktrees", "p-7-running", "b.txt"));
  const running = git(join(repo, ".worktrees", "p-7-running"), "rev-parse", "HEAD").trim();
  const cleanup = openFor(at);
  assert.deepEqual((await cleanup.preview()).keep.map((entry) => entry.reason), ["not_in_main"]);
  cleanup.settings.projects[0].mainRef = running;
  assert.deepEqual(names((await cleanup.preview()).move), ["p-7-running"]);
});

test("a folder with files that look like secrets stays and only their names are listed", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  const secret = [".env", ".env.local", "server.pem", "id_ed25519", "sign.key", "app.keystore", "client_secret_1.json", "nas-token.txt", "credentials.json", "prod.env", "service_account.json", "api_key.txt", "apikeys.json", "auth.json", "id_rsa.bak", "server.pem.bak", "kubeconfig", "cookies.txt", "secrets.prod.json", "secrets/prod.json", ".git-credentials", ".token", ".secrets", "nas.token", "app.secret", "prod.credentials", "secrets/nas.token", "id_ed25519_nas", ".env-prod"];
  for (const [index, file] of secret.entries()) addWork(repo, `AO-P-7-SECRET-${index}`, { [join("a", file)]: "do-not-print" });
  addWork(repo, "AO-P-7-FIX-1", { ".env.example": "x", "token.ts": "x", "secrets_check.py": "x", "secrets/index.ts": "x", "keyboard.json": "x", "id_rsa.pub": "x" });
  const seen = await openFor(at).preview();
  assert.deepEqual(names(seen.move), ["AO-P-7-FIX-1"]);
  assert.deepEqual(seen.keep.map((entry) => [entry.reason, ...entry.files]).sort(), secret.map((file) => ["looks_secret", `a/${file}`]).sort());
  assert.doesNotMatch(JSON.stringify(seen), /do-not-print/u);
});

test("it does not start, or go on to the next folder, while a deployment or NAS script is running", windowsOnly, async (t) => {
  const at = fixture(t), { root, repo } = at, now = Date.now();
  addWork(repo, "AO-P-7-FIX-1"); addWork(repo, "AO-P-7-FIX-2");
  const db = openLedger(root);
  for (const [table, state] of [["runtime_nas_request(last_state,updated_at)", "building"], ["runtime_nas_script_run(state,started_at)", "running"], ["runtime_nas_script_run(state,started_at)", "still_running"], ["runtime_nas_operation_run(state,started_at)", "running"]]) {
    db.exec("DELETE FROM runtime_nas_request; DELETE FROM runtime_nas_script_run; DELETE FROM runtime_nas_operation_run");
    db.prepare(`INSERT INTO ${table} VALUES(?,?)`).run(state, now);
    assert.equal(nasInUse(join(root, "runtime.sqlite")), true);
    const cleanup = openFor(at);
    assert.equal((await cleanup.run()).stopped, "nas_in_use");
    assert.equal(cleanup.due(), true);
  }
  // 며칠 전에 멈춘 채 남은 기록은 막지 않는다.
  db.exec("DELETE FROM runtime_nas_script_run; DELETE FROM runtime_nas_operation_run");
  db.prepare("INSERT INTO runtime_nas_script_run VALUES(?,?)").run("still_running", now - 2 * day);
  assert.equal(nasInUse(join(root, "runtime.sqlite")), false);
  db.close();
  let checks = 0;
  const result = await openFor(at, { nasBusy: () => ++checks > 3 }).run();
  assert.deepEqual([result.removed, result.stopped], [1, "nas_in_use"]);
  assert.equal(nasInUse(join(root, "missing.sqlite")), true);
});

test("the preview works while the feature is off and changes nothing", windowsOnly, async (t) => {
  const at = fixture(t), { root, repo, archiveRoot } = at;
  addWork(repo, "AO-P-7-FIX-1", { "a.bin": "12345", [join("node_modules", "b.js")]: "123" });
  openLedger(root).close();
  const config = { producerId: "bot", nas: { uncRoot: "\\\\nas\\x" }, pcCleanup: { enabled: false, archiveRoot: "\\\\nas\\Archive", projects: [{ name: "p", path: repo, mainRef: "main" }] } };
  assert.equal(openPcCleanup(config, root), undefined);
  const seen = await openPcCleanup(config, root, { previewOnly: true, call: closed(7) }).preview();
  assert.deepEqual([seen.move[0].bytes, seen.move[0].cacheBytes, seen.move[0].item], [5, 3, 7]);
  assert.ok(Date.now() - Date.parse(seen.move[0].changedAt) > 29 * day);
  assert.ok(existsSync(join(repo, ".agent-one", "AO-P-7-FIX-1", "a.bin")));
  assert.equal(existsSync(join(root, "pc-cleanup-state.json")), false);
  assert.deepEqual(readdirSync(archiveRoot), []);
  await assert.rejects(openPcCleanup(config, root, { previewOnly: true, call: closed(7) }).run(), /preview/u);
});

test("a single run works while the feature is off, touches only the agreed list, and does not repeat", windowsOnly, async (t) => {
  const { root, repo, archiveRoot } = fixture(t);
  const agreed = addWork(repo, "AO-P-7-FIX-1"), later = addWork(repo, "AO-P-7-FIX-2"), touched = addWork(repo, "AO-P-7-FIX-3");
  openLedger(root).close();
  const config = { producerId: "bot", nas: { uncRoot: "\\\\nas\\x" }, pcCleanup: { enabled: false, archiveRoot: "\\\\nas\\Archive", projects: [{ name: "p", path: repo, mainRef: "main" }] } };
  const resultPath = join(root, "once-result.json");
  const once = (nasBusy) => {
    const cleanup = openPcCleanup(config, root, { once: { list: [agreed, touched], resultPath }, call: closed(7), log: () => {}, ...(nasBusy && { nasBusy }) });
    cleanup.settings.archiveRoot = archiveRoot;
    return cleanup;
  };
  // 미리 본 뒤에 바뀐 폴더는 목록에 있어도 남긴다.
  writeFileSync(join(touched, "new.md"), "x");
  // NAS를 쓰는 작업 때문에 멈춘 실행만 이어서 할 수 있다.
  assert.equal((await once(() => true).run()).stopped, "nas_in_use");
  assert.equal((await once().run()).removed, 1);
  assert.deepEqual([existsSync(agreed), existsSync(later), existsSync(touched)], [false, true, true]);
  await assert.rejects(once().run(), /already ran/u);
  assert.equal(existsSync(join(root, "pc-cleanup-state.json")), false);
});

test("a git repository hidden inside a folder keeps it, also under ignored and cache folders", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  writeFileSync(join(repo, ".git", "info", "exclude"), "clones/\n.venv/\n");
  const inner = (path) => { mkdirSync(path, { recursive: true }); git(path, "init", "-q"); };
  inner(join(addWorktree(repo, "p-7-ignored"), "clones", "c"));
  inner(join(addWorktree(repo, "p-7-cache"), ".venv", "src", "lib"));
  inner(join(addWork(repo, "AO-P-7-FIX-1"), ".venv", "src", "lib"));
  addWorktree(repo, "p-7-plain");
  const seen = await openFor(at).preview();
  assert.deepEqual(names(seen.move), ["p-7-plain"]);
  assert.deepEqual(seen.keep.map((entry) => entry.reason), ["contains_git", "contains_git", "contains_git"]);
});

test("a worktree with an unfinished rebase or merge is kept", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  for (const [name, mark] of [["p-7-rebase", "rebase-merge"], ["p-7-merge", "MERGE_HEAD"]])
    mkdirSync(join(git(addWorktree(repo, name), "rev-parse", "--absolute-git-dir").trim(), mark));
  assert.deepEqual((await openFor(at).preview()).keep.map((entry) => entry.reason), ["git_in_progress", "git_in_progress"]);
});

test("a file that arrives with an old time while its folder is being archived keeps the folder", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at, path = addWork(repo, "AO-P-7-FIX-1"), answer = closed(7);
  const result = await openFor(at, { call: (args) => {
    if (args[2] === "show") { writeFileSync(join(path, "late.md"), "late"); old(join(path, "late.md")); }
    return answer(args);
  } }).run();
  assert.equal(result.removed, 0);
  assert.ok(existsSync(join(path, "late.md")));
});

test("a deployment that starts while a folder is being archived stops the removal", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at, path = addWork(repo, "AO-P-7-FIX-1");
  let checks = 0;
  const result = await openFor(at, { nasBusy: () => ++checks > 2 }).run();
  assert.deepEqual([result.archived, result.removed, result.stopped], [1, 0, "nas_in_use"]);
  assert.ok(existsSync(path));
});

test("the command line refuses an unknown mode instead of starting a real run", windowsOnly, (t) => {
  const { root } = fixture(t), config = join(root, "config.json"), settings = join(root, "cleanup.json");
  writeFileSync(config, "{}"); writeFileSync(settings, "{}");
  for (const args of [["--Preview", settings, join(root, "out.json")], ["-preview", settings], ["--once", settings], ["--preview"], ["", settings]]) {
    const done = spawnSync(process.execPath, [join(import.meta.dirname, "../../../platform/windows/pc-cleanup.mjs"), config, "missing-orca.exe", ...args], { encoding: "utf8" });
    assert.notEqual(done.status, 0);
    assert.match(done.stderr, /usage/u);
  }
  assert.equal(existsSync(join(root, "pc-cleanup-state.json")), false);
});

test("in a worktree, a secret-looking file is allowed only when git holds exactly the same content", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  mkdirSync(join(repo, "docker"));
  writeFileSync(join(repo, "docker", "empty.env"), "# none\n"); writeFileSync(join(repo, ".gitignore"), readFileSync(join(repo, ".gitignore"), "utf8") + "\n*.key\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "env");
  const settle = (path) => { for (const file of [".gitignore", "docker/empty.env"]) old(join(path, file)); return path; };
  settle(addWorktree(repo, "p-7-same"));
  // 무시된 파일은 상태에 나오지 않고, 표시를 꺼 둔 파일은 바뀌어도 깨끗해 보인다.
  const ignored = settle(addWorktree(repo, "p-7-ignored")), hidden = settle(addWorktree(repo, "p-7-hidden"));
  writeFileSync(join(ignored, "nas.key"), "x"); old(join(ignored, "nas.key"));
  git(hidden, "update-index", "--assume-unchanged", "docker/empty.env");
  writeFileSync(join(hidden, "docker", "empty.env"), "KEY=1\n"); old(join(hidden, "docker", "empty.env"));
  addWork(repo, "AO-P-7-FIX-1", { "empty.env": "# none\n" });
  const seen = await openFor(at).preview();
  assert.deepEqual(names(seen.move), ["p-7-same"]);
  const files = Object.fromEntries(seen.keep.map((entry) => [entry.path.split(/[\\/]/u).at(-1), [entry.reason, ...entry.files]]));
  assert.deepEqual(files, { "p-7-ignored": ["looks_secret", "nas.key"], "p-7-hidden": ["looks_secret", "docker/empty.env"], "AO-P-7-FIX-1": ["looks_secret", "empty.env"] });
});

test("a damaged copy on the NAS keeps its folder, stops the run, and lets the same list go on later", windowsOnly, async (t) => {
  const at = fixture(t), { root, repo, archiveRoot } = at;
  const first = addWork(repo, "AO-P-7-FIX-1"), second = addWork(repo, "AO-P-7-FIX-2");
  let damage = true;
  // NAS에 쓴 뒤 읽기 전에 실제 바이트를 망가뜨린다.
  const archive = (source, destination) => archiveFolder(source, destination, (path) => {
    if (!damage) return;
    const bytes = readFileSync(path); bytes[bytes.length >> 1] ^= 0xff; writeFileSync(path, bytes);
  });
  const run = () => openFor(at, { archive, once: { list: [first, second], resultPath: join(root, "once.json") } }).run();
  const result = await run();
  assert.deepEqual([result.removed, result.stopped, result.failed.length], [0, "restore_mismatch", 1]);
  assert.deepEqual([existsSync(first), existsSync(second)], [true, true]);
  assert.deepEqual(readdirSync(archiveRoot, { recursive: true }).filter((name) => /FIX/u.test(name)), []);
  damage = false;
  assert.equal((await run()).removed, 2);
});

test("a file whose content git changes on the way in still counts as a secret, but line endings do not", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  writeFileSync(join(repo, ".gitattributes"), "ident.env ident\nlines.env text eol=crlf\n");
  writeFileSync(join(repo, "ident.env"), "$Id$\n"); writeFileSync(join(repo, "lines.env"), "# a\n# b\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "attributes");
  const path = addWorktree(repo, "p-7-filter");
  writeFileSync(join(path, "ident.env"), "$Id: realsecret $\n");
  git(path, "add", "ident.env"); // git은 저장된 것과 같다고 보고 상태가 깨끗해진다.
  assert.match(readFileSync(join(path, "lines.env"), "utf8"), /\r\n/u);
  for (const file of [".gitattributes", "ident.env", "lines.env"]) old(join(path, file));
  const { keep } = await openFor(at).preview();
  assert.deepEqual(keep.map((entry) => [entry.reason, ...(entry.files ?? [])]), [["looks_secret", "ident.env"]]);
});

test("a damaged copy that cannot be removed from the NAS still stops the run", windowsOnly, async (t) => {
  const at = fixture(t), { repo } = at;
  addWork(repo, "AO-P-7-FIX-1"); addWork(repo, "AO-P-7-FIX-2");
  const archive = (source, destination) => archiveFolder(source, destination, (path) => { rmSync(path); mkdirSync(join(path, "stuck"), { recursive: true }); });
  const result = await openFor(at, { archive }).run();
  assert.deepEqual([result.removed, result.stopped], [0, "restore_mismatch"]);
});

// pc-cleanup.mjs가 가져다 쓰는 node:fs 함수를 시험 동안만 바꾼다.
function replaceFs(t, name, make) {
  const real = fs[name];
  const restore = () => { fs[name] = real; syncBuiltinESMExports(); };
  t.after(restore);
  fs[name] = make(real);
  syncBuiltinESMExports();
  return restore;
}

test("the finished archive is hashed in pieces, because one huge read from the NAS times out", (t) => {
  const { repo, archiveRoot } = fixture(t);
  const path = addWork(repo, "AO-P-7-FIX-1");
  writeFileSync(join(path, "big.bin"), randomBytes(9 * 1024 * 1024));
  const restore = replaceFs(t, "readFileSync", (real) => (file, ...rest) => {
    if (/\.tar\.gz(\.partial)?$/u.test(String(file))) throw Object.assign(new Error("UNKNOWN: unknown error, read"), { code: "UNKNOWN" });
    return real(file, ...rest);
  });
  const receipt = archiveFolder(path, join(archiveRoot, "out"));
  restore();
  assert.equal(receipt.sha256, createHash("sha256").update(readFileSync(receipt.archive)).digest("hex"));
});

for (const [step, name, fails] of [
  ["the rename reports an error after it was done", "renameSync", () => true],
  ["the file list cannot be written", "writeFileSync", (file) => /MANIFEST\.json$/u.test(file)],
  ["the receipt cannot be written", "writeFileSync", (file) => /receipt\.json$/u.test(file)],
]) test(`a failure at the end leaves no copy behind, so trying again does not pile up copies: ${step}`, (t) => {
  const { repo, archiveRoot } = fixture(t);
  const path = addWork(repo, "AO-P-7-FIX-1");
  const restore = replaceFs(t, name, (real) => (file, ...rest) => {
    real(file, ...rest);
    if (fails(String(file))) throw Object.assign(new Error(`UNKNOWN: unknown error, ${name}`), { code: "UNKNOWN" });
  });
  assert.throws(() => archiveFolder(path, join(archiveRoot, "out")), /UNKNOWN/u);
  restore();
  assert.deepEqual(readdirSync(archiveRoot), []);
  assert.equal(archiveFolder(path, join(archiveRoot, "out")).state, "full_restore_verified");
});
