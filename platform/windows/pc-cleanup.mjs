// NAS가 있는 Windows 소유자만 켜는 정리: 끝난 프로젝트 작업 사본과 작업물을 NAS에 보관·전체 복원 검증한 뒤 PC에서 지운다.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { gunzipSync, gzipSync } from "node:zlib";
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
  const projects = (Array.isArray(settings.projects) ? settings.projects : []).filter((project) =>
    /^[\p{L}\p{N}._-]{1,64}$/u.test(project?.name ?? "") && typeof project.path === "string" && existsSync(project.path));
  if (!projects.length) return undefined;
  return {
    archiveRoot: settings.archiveRoot,
    projects: projects.map((project) => ({ name: project.name, path: resolve(project.path), mainRef: project.mainRef ?? "origin/main" })),
    retentionDays: Number.isFinite(settings.retentionDays) && settings.retentionDays >= 1 ? settings.retentionDays : 7,
    minFreeGb: Number.isFinite(settings.minFreeGb) && settings.minFreeGb > 0 ? settings.minFreeGb : 50,
  };
}

// 폴더(빈 폴더 포함) 상대 경로를 모은다. 바로 가기·심볼릭 링크·정션은 보관본에 담지 못하므로 만나면 멈춘다(지우지 않는다).
function folders(root, at = root, found = []) {
  for (const entry of readdirSync(at, { withFileTypes: true })) {
    if (isSkipped(entry.name)) continue;
    const path = join(at, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`cannot archive a link: ${relative(root, path).split(sep).join("/")}`);
    if (entry.isDirectory()) { found.push(relative(root, path).split(sep).join("/")); folders(root, path, found); }
  }
  return found;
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

// Windows tar(bsdtar)는 파일 이름이 시스템 코드 페이지에 없는 글자를 담으면(한글 이름이 한국어가 아닌 PC에서, 이모지가 한국어 PC에서 등) 읽다가 멈추고,
// 경로를 인자로 받으면 ?로 깨뜨린다. 그래서 표준 tar(pax) + gzip 보관본을 직접 쓰고 읽는다. 시스템 tar·7-Zip 등으로도 풀린다.
const block = 512;
const memberSize = 4 * 1024 * 1024;
const octal = (value, length) => Buffer.from(value.toString(8).padStart(length - 1, "0") + "\0", "latin1");
const field = (header, offset, bytes) => { bytes.copy(header, offset); };

function tarHeader(name, size, mtime, type, mode = 0o644) {
  const header = Buffer.alloc(block);
  const ascii = /^[\x20-\x7e]*$/u.test(name) && Buffer.byteLength(name) <= 100;
  field(header, 0, Buffer.from(ascii ? name : name.replace(/[^\x20-\x7e]/gu, "_").slice(0, 99), "latin1"));
  field(header, 100, octal(mode, 8)); field(header, 108, octal(0, 8)); field(header, 116, octal(0, 8));
  field(header, 124, octal(Math.min(size, 0o77777777777), 12)); field(header, 136, octal(Math.max(0, Math.floor(mtime)), 12));
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  field(header, 257, Buffer.from("ustar\0" + "00", "latin1"));
  let sum = 0;
  for (const byte of header) sum += byte;
  field(header, 148, Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "latin1"));
  return { header, ascii };
}

// pax 확장 기록 "<길이> <키>=<값>\n"의 길이에는 길이 자리도 들어간다.
const paxRecord = (key, value) => {
  const body = Buffer.from(` ${key}=${value}\n`, "utf8");
  let length = body.length + 1;
  while (String(length).length + body.length !== length) length = String(length).length + body.length;
  return Buffer.concat([Buffer.from(String(length)), body]);
};
const padded = (buffer) => Buffer.concat([buffer, Buffer.alloc((block - (buffer.length % block)) % block)]);

// 폴더 안 파일을 상대 경로 그대로 담은 tar.gz를 쓴다. gzip은 4 MiB 단위 조각을 이어 붙이고, 조각 길이를 돌려준다.
function writeArchive(source, dirs, files, partial) {
  const fd = openSync(partial, "w");
  const lengths = [];
  let pending = [];
  let pendingBytes = 0;
  const flush = (force) => {
    if (!pendingBytes || (!force && pendingBytes < memberSize)) return;
    const packed = gzipSync(Buffer.concat(pending));
    writeSync(fd, packed);
    lengths.push(packed.length);
    pending = []; pendingBytes = 0;
  };
  const add = (buffer) => { pending.push(buffer); pendingBytes += buffer.length; flush(false); };
  try {
    for (const dir of dirs) {
      const name = dir + "/";
      const { header, ascii } = tarHeader(name, 0, statSync(join(source, ...dir.split("/"))).mtimeMs / 1000, "5", 0o755);
      if (!ascii) { const data = paxRecord("path", name); add(tarHeader("PaxHeader", data.length, 0, "x").header); add(padded(data)); }
      add(header);
    }
    for (const file of files) {
      const path = join(source, ...file.path.split("/"));
      const info = statSync(path);
      if (info.size !== file.bytes) throw new Error(`${file.path} changed while archiving`);
      const { header, ascii } = tarHeader(file.path, info.size, info.mtimeMs / 1000, "0");
      const records = [];
      if (!ascii) records.push(paxRecord("path", file.path));
      if (info.size > 0o77777777777) records.push(paxRecord("size", String(info.size)));
      if (records.length) {
        const data = Buffer.concat(records);
        add(tarHeader("PaxHeader", data.length, info.mtimeMs / 1000, "x").header); add(padded(data));
      }
      add(header);
      const input = openSync(path, "r");
      try {
        const chunk = Buffer.alloc(1024 * 1024);
        let left = info.size;
        while (left > 0) {
          const read = readSync(input, chunk, 0, Math.min(chunk.length, left), null);
          if (!read) throw new Error(`${file.path} changed while archiving`);
          add(Buffer.from(chunk.subarray(0, read)));
          left -= read;
        }
      } finally { closeSync(input); }
      add(Buffer.alloc((block - (info.size % block)) % block));
    }
    add(Buffer.alloc(block * 2));
    flush(true);
  } finally { closeSync(fd); }
  return lengths;
}

// 보관본을 조각별로 풀어 tar를 읽고 파일을 restore 폴더에 되살린다.
export function restoreArchive(partial, lengths, restore) {
  const fd = openSync(partial, "r");
  let buffer = Buffer.alloc(0);
  let pax = {};
  let open;
  let ended = false;
  const consume = () => {
    for (;;) {
      if (open) {
        if (open.left > 0) {
          const take = Math.min(open.left, buffer.length);
          if (!take) return;
          writeSync(open.fd, buffer, 0, take); open.left -= take; buffer = buffer.subarray(take);
          if (open.left > 0) return;
        }
        const skip = (block - (open.size % block)) % block;
        if (buffer.length < skip) return;
        buffer = buffer.subarray(skip); closeSync(open.fd); open = undefined;
        continue;
      }
      if (buffer.length < block) return;
      const header = buffer.subarray(0, block);
      if (header.every((byte) => byte === 0)) { ended = true; buffer = Buffer.alloc(0); return; }
      const size = Number.parseInt(header.toString("latin1", 124, 136).replace(/\0.*$/u, "").trim() || "0", 8);
      const type = String.fromCharCode(header[156]);
      if (type === "x") {
        const total = size + ((block - (size % block)) % block);
        if (buffer.length < block + total) return;
        // 기록마다 앞의 길이(자기 자리 포함)만큼 읽는다. 값 안의 줄바꿈 비슷한 글자에 잘리지 않는다.
        const data = buffer.subarray(block, block + size);
        for (let at = 0; at < data.length;) {
          const space = data.indexOf(0x20, at);
          const length = Number(data.toString("latin1", at, space));
          const record = data.toString("utf8", space + 1, at + length - 1);
          const equals = record.indexOf("=");
          pax[record.slice(0, equals)] = record.slice(equals + 1);
          at += length;
        }
        buffer = buffer.subarray(block + total);
        continue;
      }
      if (type !== "0" && type !== "\0" && type !== "5") throw new Error(`unexpected archive entry type ${JSON.stringify(type)}`);
      const name = (pax.path ?? header.toString("latin1", 0, 100).replace(/\0.*$/u, "")).replace(/\/$/u, "");
      const bytes = pax.size === undefined ? size : Number(pax.size);
      pax = {};
      const parts = name.split("/");
      if (!name || name.startsWith("/") || parts.some((part) => !part || part === "." || part === ".." || part.includes(":") || part.includes("\\"))) throw new Error("unsafe path in archive");
      const target = join(restore, ...parts);
      buffer = buffer.subarray(block);
      if (type === "5") { mkdirSync(target, { recursive: true }); continue; }
      mkdirSync(dirname(target), { recursive: true });
      open = { fd: openSync(target, "w"), left: bytes, size: bytes };
    }
  };
  try {
    let offset = 0;
    for (const length of lengths) {
      const packed = Buffer.alloc(length);
      if (readSync(fd, packed, 0, length, offset) !== length) throw new Error("archive is shorter than written");
      offset += length;
      buffer = Buffer.concat([buffer, gunzipSync(packed)]);
      consume();
    }
    if (!ended || open) throw new Error("archive ended inside an entry");
  } finally { closeSync(fd); if (open) closeSync(open.fd); }
}

// 보관 → 다른 폴더에 전체 복원 → 모든 파일 해시 대조. 하나라도 다르면 보관본을 남기지 않고 실패한다.
export function archiveFolder(source, destination) {
  const manifest = [];
  const dirs = folders(source);
  walk(source, (path, name) => manifest.push({ path: name, bytes: statSync(path).size, sha256: sha256(path) }));
  mkdirSync(destination, { recursive: true });
  const archive = join(destination, basename(source) + ".tar.gz");
  // 같은 이름의 보관본을 덮어쓰지 않는다. 호출하는 쪽이 겹치지 않는 폴더를 고른다.
  if (existsSync(archive)) throw new Error(`archive already exists: ${archive}`);
  const partial = archive + ".partial";
  rmSync(partial, { force: true });
  const restore = mkdtempSync(join(tmpdir(), "ao-restore-"));
  try {
    restoreArchive(partial, writeArchive(source, dirs, manifest, partial), restore);
    const bad = manifest.filter((file) => {
      const restored = join(restore, ...file.path.split("/"));
      return !existsSync(restored) || sha256(restored) !== file.sha256;
    }).concat(dirs.filter((dir) => !existsSync(join(restore, ...dir.split("/")))).map((dir) => ({ path: dir })));
    if (bad.length) { rmSync(partial, { force: true }); throw new Error(`restore check failed for ${bad.length} of ${manifest.length} files`); }
  } catch (error) { rmSync(partial, { force: true }); throw error; }
  finally { rmSync(restore, { recursive: true, force: true }); }
  renameSync(partial, archive);
  writeFileSync(join(destination, "MANIFEST.json"), JSON.stringify(manifest));
  const receipt = { state: "full_restore_verified", source, archive, files: manifest.length,
    bytes: manifest.reduce((sum, file) => sum + file.bytes, 0), archive_bytes: statSync(archive).size, sha256: sha256(archive), at: new Date().toISOString() };
  writeFileSync(join(destination, "receipt.json"), JSON.stringify(receipt, null, 2));
  return receipt;
}

// 안에 git 저장소(.git 폴더나 파일)가 있으면 보관본에 .git이 빠지므로 지우면 커밋하지 않은 기록을 잃는다.
// 읽다가 실패하면 있는 것으로 보고 건드리지 않는다.
function containsGit(root) {
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git") return true;
      if (entry.isSymbolicLink() || !entry.isDirectory() || isSkipped(entry.name)) continue;
      if (containsGit(join(root, entry.name))) return true;
    }
    return false;
  } catch { return true; }
}

// 같은 날 같은 이름이 이미 보관돼 있으면 -2, -3을 붙여 겹치지 않게 한다.
function freeDestination(destination) {
  let candidate = destination;
  for (let n = 2; existsSync(candidate); n++) candidate = `${destination}-${n}`;
  return candidate;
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
    if (entry.isDirectory() && newestChange(path) <= cutoff && !containsGit(path)) found.push({ kind: "work", path });
  }
  return found;
}

export function openPcCleanup(config, directory, { now = () => Date.now(), freeGb, log = console.error } = {}) {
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
      return at - last >= hour && settings.projects.some((project) => { try { return free(project.path) < settings.minFreeGb; } catch (error) { log(`PC cleanup free-space check failed for ${project.name}: ${error?.code ?? error?.message}`); return false; } });
    },
    run(at = now()) {
      const date = new Date(at).toISOString().slice(0, 10).replaceAll("-", "");
      const result = { archived: 0, removed: 0, bytes: 0, failed: [] };
      for (const project of settings.projects) {
        let candidates;
        try { candidates = findCandidates(project, settings.retentionDays, at); }
        catch (error) { result.failed.push(`${project.name}: ${error.message}`); continue; }
        for (const candidate of candidates) {
          try {
            const destination = freeDestination(join(settings.archiveRoot, project.name, `pc-cleanup-${date}`, candidate.kind === "worktree" ? "worktrees" : "work", basename(candidate.path)));
            const receipt = archiveFolder(candidate.path, destination);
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
export function startPcCleanup(config, configPath, { every = hour, start = spawn, free, log = console.error } = {}) {
  // 정리는 보조 기능이다. 설정이 잘못됐거나 폴더·드라이브가 사라져도 뷰어를 멈추지 않고 기록만 남긴다.
  const fail = (error) => { try { log(`PC cleanup check failed: ${error?.code ?? ""} ${error?.message ?? error}`.replace(/\s+/gu, " ")); } catch { /* 기록도 못 하면 건너뛴다. */ } };
  let cleanup;
  try { cleanup = openPcCleanup(config, dirname(configPath), { freeGb: free, log }); } catch (error) { fail(error); return () => {}; }
  if (!cleanup) return () => {};
  let child;
  const check = () => {
    try {
      if (child || !cleanup.due()) return;
      const started = start(process.execPath, [import.meta.filename, configPath], { stdio: "ignore", windowsHide: true });
      child = started;
      started.once("exit", () => { child = undefined; });
      started.once("error", () => { child = undefined; });
    } catch (error) { child = undefined; fail(error); }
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
