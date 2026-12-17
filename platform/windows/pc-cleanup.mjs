// NAS가 있는 Windows 소유자만 켜는 정리: 끝난 프로젝트 작업 사본과 작업물을 NAS에 보관·전체 복원 검증한 뒤 PC에서 지운다.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const hour = 3600_000;
const day = 24 * hour;
// 다시 만들 수 있는 캐시와 시험 임시 결과는 보관하지 않는다. git 기록은 저장소에 남는다.
export const skipped = ["node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next", ".cache", ".tox", ".git"];
const skippedPrefix = ".pytest_tmp";
const isSkipped = (name) => skipped.includes(name) || name.startsWith(skippedPrefix);

// 설정이 완전할 때만 켠다. NAS가 없는 사용자와 Mac에는 아무 일도 하지 않는다.
export function cleanupSettings(config, platform = process.platform) {
  const settings = config.pcCleanup;
  if (platform !== "win32" || !config.nas || settings?.enabled !== true) return undefined;
  if (typeof settings.archiveRoot !== "string" || !settings.archiveRoot.startsWith("\\\\")) return undefined;
  const projects = (settings.projects ?? []).filter((project) =>
    /^[\p{L}\p{N}._-]{1,64}$/u.test(project?.name ?? "") && typeof project.path === "string" && existsSync(project.path));
  if (!projects.length) return undefined;
  return {
    archiveRoot: settings.archiveRoot,
    projects: projects.map((project) => ({ name: project.name, path: resolve(project.path), mainRef: project.mainRef ?? "origin/main" })),
    retentionDays: Number.isFinite(settings.retentionDays) && settings.retentionDays >= 1 ? settings.retentionDays : 7,
    minFreeGb: Number.isFinite(settings.minFreeGb) && settings.minFreeGb > 0 ? settings.minFreeGb : 50,
  };
}

function walk(root, visit, at = root) {
  for (const entry of readdirSync(at, { withFileTypes: true })) {
    if (isSkipped(entry.name)) continue;
    const path = join(at, entry.name);
    if (entry.isDirectory()) walk(root, visit, path);
    else if (entry.isFile()) visit(path, relative(root, path).split(sep).join("/"));
  }
}

// git은 긴 이름으로, 설정과 환경은 8.3 짧은 이름이나 다른 대소문자로 줄 수 있으므로 실제 경로로 같은 폴더인지 본다.
const realFolder = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };
const sameFolder = (a, b) => realFolder(a).toLowerCase() === realFolder(b).toLowerCase();

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

export function newestChange(root) {
  // 폴더 자체의 시각은 옮기거나 정리할 때도 바뀌므로 파일 시각만 본다.
  let newest = 0;
  walk(root, (path) => { newest = Math.max(newest, statSync(path).mtimeMs); });
  return newest;
}

const git = (cwd, args) => execFileSync("git", ["-c", "core.quotepath=false", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const gitOk = (cwd, args) => { try { git(cwd, args); return true; } catch { return false; } };

// tar 인자로 넘긴 경로는 Windows tar가 시스템 코드 페이지로 바꾸므로 그 코드 페이지에 없는 글자는 ?로 깨진다. 그래서 경로를 인자에 넣지 않는다.
// 폴더는 실행 폴더(cwd)로, 보관 파일은 표준 입출력(-f -)으로 넘기고 폴더 안은 "."으로 묶는다.
const runTar = (tar, args, { cwd, input, output }) => {
  const stdio = [input ?? "ignore", output ?? "ignore", "pipe"];
  const files = [input, output].filter((fd) => fd !== undefined);
  try { execFileSync(tar, args, { cwd, stdio }); } finally { for (const fd of files) closeSync(fd); }
};

// 보관 → 다른 폴더에 전체 복원 → 모든 파일 해시 대조. 하나라도 다르면 보관본을 남기지 않고 실패한다.
export function archiveFolder(source, destination, { tar = "tar" } = {}) {
  const manifest = [];
  walk(source, (path, name) => manifest.push({ path: name, bytes: statSync(path).size, sha256: sha256(path) }));
  mkdirSync(destination, { recursive: true });
  const archive = join(destination, basename(source) + ".tar.gz");
  const partial = archive + ".partial";
  rmSync(partial, { force: true });
  const excludes = [...skipped, skippedPrefix + "*"].flatMap((pattern) => ["--exclude", pattern]);
  runTar(tar, ["-czf", "-", ...excludes, "."], { cwd: source, output: openSync(partial, "w") });
  const restore = mkdtempSync(join(tmpdir(), "ao-restore-"));
  try {
    runTar(tar, ["-xzf", "-"], { cwd: restore, input: openSync(partial, "r") });
    const bad = manifest.filter((file) => {
      const restored = join(restore, ...file.path.split("/"));
      return !existsSync(restored) || sha256(restored) !== file.sha256;
    });
    if (bad.length) { rmSync(partial, { force: true }); throw new Error(`restore check failed for ${bad.length} of ${manifest.length} files`); }
  } finally { rmSync(restore, { recursive: true, force: true }); }
  renameSync(partial, archive);
  writeFileSync(join(destination, "MANIFEST.json"), JSON.stringify(manifest));
  const receipt = { state: "full_restore_verified", source, archive, files: manifest.length,
    bytes: manifest.reduce((sum, file) => sum + file.bytes, 0), archive_bytes: statSync(archive).size, sha256: sha256(archive), at: new Date().toISOString() };
  writeFileSync(join(destination, "receipt.json"), JSON.stringify(receipt, null, 2));
  return receipt;
}

// 끝난 것만 고른다: 작업 사본은 변경이 없고 main에 들어갔으며, 둘 다 보관 기간 동안 손대지 않은 것.
export function findCandidates(project, retentionDays, now = Date.now()) {
  const cutoff = now - retentionDays * day;
  const found = [];
  const worktrees = join(project.path, ".worktrees");
  if (existsSync(worktrees)) {
    const listed = git(project.path, ["worktree", "list", "--porcelain"]).split(/\r?\n\r?\n/u);
    for (const block of listed) {
      const path = /^worktree (.+)$/mu.exec(block)?.[1];
      if (!path || /^locked/mu.test(block) || !sameFolder(dirname(path), worktrees)) continue;
      if (git(path, ["status", "--porcelain"]).trim()) continue;
      if (!gitOk(path, ["merge-base", "--is-ancestor", "HEAD", project.mainRef])) continue;
      if (newestChange(path) > cutoff) continue;
      found.push({ kind: "worktree", path: resolve(path) });
    }
  }
  const work = join(project.path, ".agent-one");
  if (existsSync(work)) for (const entry of readdirSync(work, { withFileTypes: true })) {
    const path = join(work, entry.name);
    if (entry.isDirectory() && newestChange(path) <= cutoff) found.push({ kind: "work", path });
  }
  return found;
}

export function openPcCleanup(config, directory, { now = () => Date.now(), freeGb, tar, log = console.error } = {}) {
  const settings = cleanupSettings(config);
  if (!settings) return undefined;
  const statePath = join(directory, "pc-cleanup-state.json");
  const read = () => { try { return JSON.parse(readFileSync(statePath, "utf8")); } catch { return {}; } };
  const free = freeGb ?? ((path) => { const fs = statfsSync(path); return fs.bavail * fs.bsize / 1024 ** 3; });
  return {
    settings,
    // 하루 한 번, 또는 여유 공간이 기준보다 작으면 한 시간에 한 번까지 돈다.
    due(at = now()) {
      const last = read().lastRun ?? 0;
      if (at - last >= day) return true;
      return at - last >= hour && settings.projects.some((project) => free(project.path) < settings.minFreeGb);
    },
    run(at = now()) {
      const date = new Date(at).toISOString().slice(0, 10).replaceAll("-", "");
      const result = { archived: 0, removed: 0, bytes: 0, failed: [] };
      for (const project of settings.projects) {
        let candidates;
        try { candidates = findCandidates(project, settings.retentionDays, at); }
        catch (error) { result.failed.push(`${project.name}: ${error.message}`); continue; }
        for (const candidate of candidates) {
          const destination = join(settings.archiveRoot, project.name, `pc-cleanup-${date}`, candidate.kind === "worktree" ? "worktrees" : "work", basename(candidate.path));
          try {
            const receipt = archiveFolder(candidate.path, destination, tar ? { tar } : {});
            result.archived++; result.bytes += receipt.bytes;
            if (candidate.kind === "worktree") git(project.path, ["worktree", "remove", "--force", candidate.path]);
            if (existsSync(candidate.path)) rmSync(candidate.path, { recursive: true, force: true });
            result.removed++;
          } catch (error) { result.failed.push(`${candidate.path}: ${error.message}`); }
        }
      }
      writeFileSync(statePath, JSON.stringify({ lastRun: at, last: result }, null, 2));
      log(`PC cleanup: archived ${result.archived}, removed ${result.removed}, failed ${result.failed.length}`);
      return result;
    },
  };
}

// 뷰어 프로세스가 한 시간마다 확인하고, 할 때가 되면 별도 node 프로세스에서 돌린다. 앞선 정리가 끝나기 전에는 새로 띄우지 않는다.
export function startPcCleanup(config, configPath, { every = hour, start = spawn } = {}) {
  const cleanup = openPcCleanup(config, dirname(configPath));
  if (!cleanup) return () => {};
  let child;
  const check = () => {
    if (child || !cleanup.due()) return;
    child = start(process.execPath, [import.meta.filename, configPath], { stdio: "ignore", windowsHide: true });
    child.once("exit", () => { child = undefined; });
    child.once("error", () => { child = undefined; });
  };
  const timer = setInterval(check, every);
  timer.unref?.();
  check();
  return () => clearInterval(timer);
}

if (import.meta.main) {
  const configPath = process.argv[2];
  const config = JSON.parse(readFileSync(configPath, "utf8").replace(/^﻿/u, ""));
  const cleanup = openPcCleanup(config, dirname(configPath));
  if (cleanup?.due()) cleanup.run();
}
