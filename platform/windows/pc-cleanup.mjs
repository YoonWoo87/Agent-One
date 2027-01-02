// NAS가 있는 Windows 소유자만 켜는 정리: 끝난 프로젝트 작업 사본과 작업물을 NAS에 보관·전체 복원 검증한 뒤 PC에서 지운다.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, statfsSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { compatibleOrca } from "../../packages/orca-adapter/cli.mts";
import { nasBusy } from "../../packages/runtime/update-drain.mjs";

const hour = 3600_000;
const day = 24 * hour;
// 다시 만들 수 있는 캐시와 시험 임시 결과는 보관하지 않는다. git 기록은 저장소에 남는다.
export const skipped = ["node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next", ".cache", ".tox", ".git"];
const skippedPrefix = ".pytest_tmp";
const isSkipped = (name) => skipped.includes(name) || name.startsWith(skippedPrefix);

// 설정이 완전할 때만 켠다. NAS가 없는 사용자와 Mac에는 아무 일도 하지 않는다.
// 미리 보기와 사람이 직접 한 번 돌리는 실행은 매일 도는 기능이 꺼져 있어도 된다.
export function cleanupSettings(config, platform = process.platform, byHand = false) {
  const settings = config.pcCleanup;
  if (platform !== "win32" || !config.nas || !settings || (settings.enabled !== true && !byHand)) return undefined;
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

// NAS의 큰 파일을 한 번의 읽기로 요청하면 연결 제한 시간을 넘겨 실패하므로 4 MiB씩 나눠 읽는다.
function sha256(path) {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
  const fd = openSync(path, "r");
  try { for (let read; (read = readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, read)); } finally { closeSync(fd); }
  return hash.digest("hex");
}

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
export function archiveFolder(source, destination, written = () => {}) {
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
    const lengths = writeArchive(source, dirs, manifest, partial);
    written(partial);
    // 다시 읽다가 나는 오류는 NAS 사본이 온전하지 않다는 뜻이다. 푸는 PC의 디스크가 찬 것만 그 폴더의 실패로 둔다.
    try { restoreArchive(partial, lengths, restore); } catch (error) { if (error.code === "ENOSPC") throw error; throw Object.assign(new Error(`the copy could not be read back: ${error.message}`), { code: "RESTORE_MISMATCH" }); }
    const bad = manifest.filter((file) => {
      const restored = join(restore, ...file.path.split("/"));
      return !existsSync(restored) || sha256(restored) !== file.sha256;
    }).concat(dirs.filter((dir) => !existsSync(join(restore, ...dir.split("/")))).map((dir) => ({ path: dir })));
    if (bad.length) throw Object.assign(new Error(`restore check failed for ${bad.length} of ${manifest.length} files`), { code: "RESTORE_MISMATCH" });
    const receipt = { state: "full_restore_verified", source, archive, files: manifest.length,
      bytes: manifest.reduce((sum, file) => sum + file.bytes, 0), archive_bytes: statSync(partial).size, sha256: sha256(partial), at: new Date().toISOString() };
    renameSync(partial, archive);
    writeFileSync(join(destination, "MANIFEST.json"), JSON.stringify(manifest));
    writeFileSync(join(destination, "receipt.json"), JSON.stringify(receipt, null, 2));
    return receipt;
  } catch (error) {
    // 영수증까지 쓰지 못하면 이번에 만든 것을 모두 치운다. 남겨 두면 다시 시도할 때마다 NAS에 사본이 쌓인다.
    // 치우다가 나는 오류가 원래 오류를 가리지 않게 한다. 비어 있지 않은 폴더는 둔다.
    try { for (const path of [partial, archive, join(destination, "MANIFEST.json"), join(destination, "receipt.json")]) rmSync(path, { force: true }); rmdirSync(destination); } catch { /* 남은 것은 다음 보관 이름과 겹치지 않는다. */ }
    throw error;
  } finally { try { rmSync(restore, { recursive: true, force: true }); } catch { /* 임시 폴더가 남아도 결과는 그대로다. */ } }
}

// 안에 git 저장소(.git 폴더나 파일)가 있으면 보관본에 .git이 빠지므로 지우면 커밋하지 않은 기록을 잃는다.
// git이 무시하는 폴더와 캐시 폴더 안도 본다. 작업 사본은 맨 위 .git만 자기 것이다. 읽다가 실패하면 있는 것으로 보고 건드리지 않는다.
function containsGit(root, ownGit = false) {
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".git") { if (ownGit) continue; return true; }
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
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

// 배포 승인·기록·되돌리기가 가리키는 경로를 모은다. 파일이 없으면 기록도 없는 것이고, 읽을 수 없으면 던져서 정리를 멈춘다.
export function referencedPaths(directory) {
  const path = join(directory, "nas-deployment.json");
  if (!existsSync(path)) return [];
  const found = [];
  const collect = (value) => {
    if (typeof value === "string") { if (/^[a-z]:[\\/]/iu.test(value)) found.push(existingFolder(value)); }
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, "")));
  return found;
}

// 기록된 경로는 정션을 거치거나 이미 없는 파일일 수 있다. 남아 있는 가장 가까운 윗폴더의 실제 경로에 나머지를 붙인다.
function existingFolder(path) {
  const rest = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try { return join(realpathSync.native(at), ...rest); } catch { /* 윗폴더에서 다시 본다. */ }
    if (dirname(at) === at) return resolve(path);
    rest.unshift(basename(at));
  }
}
const inside = (path, folder) => (path + sep).toLowerCase().startsWith((realFolder(folder) + sep).toLowerCase());

// 비밀값이 들었을 만한 파일 경로다. 내용은 읽지 않는다. .env.example 같은 견본과 소스 코드는 뺀다.
const dataFile = /^[^.]*(\..*)?\.(json|txt|env|ya?ml|ini|toml|cfg|conf|xml|properties)$|^[^.]+$/iu;
function looksSecret(path) {
  const name = basename(path).replace(/(\.(bak|backup|old|orig|save|copy)|~)+$/iu, "");
  return (/^\.env([._-].+)?$|\.env$/iu.test(name) && !/\.(example|sample|template)$/iu.test(name))
    || /\.(pem|key|p12|pfx|jks|keystore|ppk)$/iu.test(name)
    || /^(id_(rsa|dsa|ecdsa|ed25519)([._-].*)?(?<!\.pub)|\.npmrc|\.netrc|\.pgpass|kubeconfig|auth\.json|cookies(\..+)?)$/iu.test(name)
    || /^client_secret/iu.test(name)
    || /(token|secret|credential|password|service[-_]?account)[^.]*$/iu.test(name)
    || (dataFile.test(name) && (/token|secret|credential|password|service[-_]?account|(api|private)[-_]?key/iu.test(name)
      || /(^|\/)\.?(secrets?|credentials?|ssh|aws)\//iu.test(path)));
}

// 작업 사본의 파일이 HEAD에 저장된 것과 내용까지 같은지 본다. git에 없거나 바뀌었거나 확인하지 못하면 아니라고 한다.
// git은 넣을 때 내용을 바꾸는 설정(암호화, ident)이 있을 수 있어 바이트로 견주고, 줄 끝 차이만 같은 것으로 본다.
function sameInGit(root, name) {
  const plain = (bytes) => bytes.toString("latin1").replaceAll("\r\n", "\n");
  try {
    const saved = execFileSync("git", ["-C", root, "cat-file", "blob", `HEAD:${name}`], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    return plain(saved) === plain(readFileSync(join(root, ...name.split("/"))));
  } catch { return false; }
}

// 배정 폴더(AO-<프로젝트>-<번호>-…)와 작업 사본(<프로젝트>-<번호>-…)의 이름에서 Item 번호를 읽는다.
function itemNumber(project, name) {
  const lower = name.toLowerCase().replace(/^ao-/u, ""), prefix = project.name.toLowerCase() + "-";
  return lower.startsWith(prefix) ? Number(/^(\d{1,6})(?=-|$)/u.exec(lower.slice(prefix.length))?.[1]) || undefined : undefined;
}

// 이 PC에 남겨야 하는 까닭을 돌려준다. 까닭이 없을 때만 정리 대상이다. 모르거나 확인하지 못하면 남긴다.
function keepReason(project, { kind, path, locked }, cutoff, guard) {
  if (guard) {
    const item = itemNumber(project, basename(path));
    if (!item) return { reason: "item_unknown" };
    if (!guard.closed.has(item)) return { reason: "item_not_closed" };
    if (guard.referenced.some((reference) => inside(reference, path))) return { reason: "deployment_record" };
  }
  if (kind === "worktree") {
    if (locked) return { reason: "locked" };
    if (git(path, ["status", "--porcelain"]).trim()) return { reason: "uncommitted_changes" };
    if (!gitOk(path, ["merge-base", "--is-ancestor", "HEAD", project.mainRef])) return { reason: "not_in_main" };
    // 끝나지 않은 rebase·merge는 상태가 깨끗해 보여도 따로 치워 둔 변경을 갖고 있을 수 있다.
    const own = git(path, ["rev-parse", "--absolute-git-dir"]).trim();
    if (["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"].some((name) => existsSync(join(own, name)))) return { reason: "git_in_progress" };
  }
  if (newestChange(path) > cutoff) return { reason: "recently_changed" };
  if (containsGit(path, kind === "worktree")) return { reason: "contains_git" };
  const files = [];
  walk(path, (_, name) => { if (looksSecret(name) && !(kind === "worktree" && sameInGit(path, name))) files.push(name); });
  return files.length ? { reason: "looks_secret", files } : undefined;
}

// 끝난 것만 고른다: 작업 사본은 변경이 없고 main에 들어갔으며, 둘 다 보관 기간 동안 손대지 않은 것.
// guard를 주면 닫힌 Item의 것인지와 배포 기록이 가리키는지도 본다. 실제 실행과 미리 보기는 항상 준다.
export function sortFolders(project, retentionDays, now = Date.now(), guard) {
  const cutoff = now - retentionDays * day;
  const move = [], keep = [], all = [];
  const worktrees = join(project.path, ".worktrees");
  if (existsSync(worktrees)) {
    const listed = git(project.path, ["worktree", "list", "--porcelain"]).split(/\r?\n\r?\n/u);
    for (const block of listed) {
      const path = /^worktree (.+)$/mu.exec(block)?.[1];
      if (path && existsSync(path) && sameFolder(dirname(path), worktrees)) all.push({ kind: "worktree", path: resolve(path), locked: /^locked/mu.test(block) });
    }
    for (const entry of readdirSync(worktrees, { withFileTypes: true })) {
      const path = join(worktrees, entry.name);
      if (entry.isDirectory() && !all.some((known) => sameFolder(known.path, path))) keep.push({ kind: "worktree", path, reason: "not_a_worktree" });
    }
  }
  const work = join(project.path, ".agent-one");
  if (existsSync(work)) for (const entry of readdirSync(work, { withFileTypes: true })) {
    if (entry.isDirectory()) all.push({ kind: "work", path: join(work, entry.name) });
  }
  for (const folder of all) {
    let kept;
    try { kept = keepReason(project, folder, cutoff, guard); } catch { kept = { reason: "unreadable" }; }
    if (kept) keep.push({ kind: folder.kind, path: folder.path, ...kept }); else move.push({ kind: folder.kind, path: folder.path });
  }
  return { move, keep };
}
export const findCandidates = (project, retentionDays, now) => sortFolders(project, retentionDays, now).move;

// 배포나 NAS 관리 스크립트가 도는 중인지 원장으로 본다. 원장을 읽을 수 없으면 도는 중으로 본다.
export function nasInUse(dbPath, now = Date.now()) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    for (const table of ["runtime_nas_script_run", "runtime_nas_operation_run"])
      if (db.prepare(`SELECT 1 FROM ${table} WHERE state IN ('running','still_running') AND started_at>? LIMIT 1`).get(now - 2 * hour)) return true;
    db.prepare("SELECT 1 FROM runtime_nas_request LIMIT 1").get();
  } catch { return true; } finally { db?.close(); }
  return nasBusy(dbPath, now);
}

const local = ["--environment", "local", "--json"];
// 닫힌 Item 번호를 끝까지 읽는다. 한 쪽이라도 못 읽으면 던진다.
async function closedItems(call, bot) {
  const numbers = new Set();
  for (let cursor, page = 0; page < 200; page++) {
    const reply = await call(["bot", "item", "list", "--bot", bot, "--status", "done", "--limit", "100", ...(cursor ? ["--cursor", cursor] : []), ...local]);
    if (!reply?.ok || reply.result?.botId !== bot || !Array.isArray(reply.result.items)) break;
    for (const item of reply.result.items) if (item.status === "done") numbers.add(item.number);
    const next = reply.result.nextCursor;
    if (!next) return numbers;
    if (next === cursor) break;
    cursor = next;
  }
  throw new Error("closed Items could not be read");
}

// 폴더와 파일의 경로·크기·시각 목록이다. 보관하는 사이에 하나라도 생기거나 바뀌었는지 볼 때 쓴다.
function contents(root) {
  const list = folders(root);
  walk(root, (path, name) => { const { size, mtimeMs } = statSync(path); list.push(`${name}\t${size}\t${mtimeMs}`); });
  return list.join("\n");
}

// 폴더 크기를 보관할 자료와 버리는 캐시로 나눠 재고 마지막 변경 시각을 본다. 링크는 따라가지 않는다.
function folderFacts(root) {
  let bytes = 0, cacheBytes = 0;
  const add = (at, cached) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name), cache = cached || isSkipped(entry.name);
      if (entry.isDirectory()) add(path, cache);
      else if (entry.isFile()) { const { size } = statSync(path); if (cache) cacheBytes += size; else bytes += size; }
    }
  };
  try { add(root, false); return { bytes, cacheBytes, changedAt: new Date(newestChange(root)).toISOString() }; } catch { return {}; }
}

export function openPcCleanup(config, directory, { now = () => Date.now(), freeGb, log = console.error, call, previewOnly = false, once, archive = archiveFolder,
  nasBusy: busy = () => nasInUse(join(directory, "runtime.sqlite")) } = {}) {
  const settings = cleanupSettings(config, process.platform, previewOnly || Boolean(once));
  if (!settings) return undefined;
  // 한 번만 돌리는 실행은 미리 본 목록 안에서만 옮기고, 결과를 따로 적어 매일 도는 기능의 기록과 섞지 않는다.
  const agreed = once && new Set(once.list.map((path) => resolve(path).toLowerCase()));
  const statePath = once?.resultPath ?? join(directory, "pc-cleanup-state.json");
  const read = () => { try { return JSON.parse(readFileSync(statePath, "utf8")); } catch { return {}; } };
  const free = freeGb ?? ((path) => { const fs = statfsSync(path); return fs.bavail * fs.bsize / 1024 ** 3; });
  const readGuard = async () => ({ closed: await closedItems(call, config.producerId), referenced: referencedPaths(directory) });
  const stillClosed = async (number) => {
    const item = (await call(["bot", "item", "show", String(number), ...local]))?.result?.item;
    return item?.number === number && item.status === "done";
  };
  return {
    settings,
    // 하루 한 번, 또는 여유 공간이 기준보다 작으면 한 시간에 한 번까지 돈다.
    due(at = now()) {
      const last = read().lastRun ?? 0;
      if (at - last >= day) return true;
      return at - last >= hour && settings.projects.some((project) => { try { return free(project.path) < settings.minFreeGb; } catch (error) { log(`PC cleanup free-space check failed for ${project.name}: ${error?.code ?? error?.message}`); return false; } });
    },
    // 옮길 것과 남길 것, 크기만 돌려준다. PC와 NAS의 파일도, 마지막 실행 기록도 바꾸지 않는다.
    async preview(at = now()) {
      const guard = await readGuard();
      const result = { move: [], keep: [] };
      for (const project of settings.projects) {
        const sorted = sortFolders(project, settings.retentionDays, at, guard);
        for (const list of ["move", "keep"]) result[list].push(...sorted[list].map((entry) => ({ project: project.name, item: itemNumber(project, basename(entry.path)), ...entry, ...folderFacts(entry.path) })));
      }
      return result;
    },
    async run(at = now()) {
      if (previewOnly) throw new Error("opened for preview only");
      if (once && existsSync(statePath) && !read().last?.stopped) throw new Error(`this single run already ran: ${statePath}`);
      const date = new Date(at).toISOString().slice(0, 10).replaceAll("-", "");
      const result = { archived: 0, removed: 0, bytes: 0, failed: [], looksSecret: [] };
      // 끝까지 돌지 못하면 마지막 실행 시각을 새로 적지 않아 다음 확인(한 시간 뒤) 때 다시 시도한다.
      const finish = (stopped) => {
        if (stopped) result.stopped = stopped;
        writeFileSync(statePath, JSON.stringify({ lastRun: stopped ? read().lastRun : at, last: result }, null, 2));
        log(`PC cleanup: archived ${result.archived}, removed ${result.removed}, failed ${result.failed.length}${stopped ? `, stopped: ${stopped}` : ""}`);
        return result;
      };
      if (busy()) return finish("nas_in_use");
      let guard;
      try { guard = await readGuard(); } catch (error) { result.failed.push(error.message); return finish("not_checked"); }
      for (const project of settings.projects) {
        let sorted;
        try { sorted = sortFolders(project, settings.retentionDays, at, guard); }
        catch (error) { result.failed.push(`${project.name}: ${error.message}`); continue; }
        result.looksSecret.push(...sorted.keep.filter((entry) => entry.reason === "looks_secret").map(({ path, files }) => ({ path, files })));
        for (const candidate of sorted.move) {
          if (agreed && !agreed.has(candidate.path.toLowerCase())) continue;
          if (busy()) return finish("nas_in_use");
          try {
            const destination = freeDestination(join(settings.archiveRoot, project.name, `pc-cleanup-${date}`, candidate.kind === "worktree" ? "worktrees" : "work", basename(candidate.path)));
            const before = contents(candidate.path);
            const receipt = archive(candidate.path, destination);
            result.archived++; result.bytes += receipt.bytes;
            // 보관하는 동안 Item이 다시 열렸거나 폴더·배포 기록이 바뀌었으면 PC의 것을 지우지 않는다.
            const changed = keepReason(project, candidate, at - settings.retentionDays * day, { ...guard, referenced: referencedPaths(directory) })?.reason
              ?? (await stillClosed(itemNumber(project, basename(candidate.path))) ? undefined : "item_not_closed")
              ?? (contents(candidate.path) === before ? undefined : "changed_while_archiving");
            if (changed) throw new Error(`kept on this PC after archiving: ${changed}`);
            if (busy()) return finish("nas_in_use");
            if (candidate.kind === "worktree") git(project.path, ["-c", "core.longpaths=true", "worktree", "remove", "--force", candidate.path]);
            if (existsSync(candidate.path)) rmSync(candidate.path, { recursive: true, force: true });
            result.removed++;
          } catch (error) {
            result.failed.push(`${candidate.path}: ${error.message}`);
            // NAS에 쓴 사본이 원본과 다르면 다음 폴더도 믿을 수 없으므로 멈춘다.
            if (error.code === "RESTORE_MISMATCH") return finish("restore_mismatch");
          }
        }
      }
      return finish();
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
      const started = start(process.execPath, [import.meta.filename, configPath, config.orcaExecutable], { stdio: "ignore", windowsHide: true });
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

// 매일: node pc-cleanup.mjs <설정> <orca.exe>
// 미리 보기: … --preview <pcCleanup 내용만 담은 JSON> <결과를 쓸 파일>
// 한 번만: … --once <같은 JSON> <미리 보기 결과 파일>. 결과는 그 옆 <미리 보기 결과 파일>.result.json에 남고, 다시 부르면 거절한다.
if (import.meta.main) {
  const [configPath, orca, mode, settingsPath, previewPath] = process.argv.slice(2);
  // 잘못 적은 방식이 실제 정리로 이어지지 않게, 정해진 모양이 아니면 바로 멈춘다.
  const given = process.argv.length - 2;
  if (!(given === 2 || given === 5 && ["--preview", "--once"].includes(mode))) throw new Error("usage: pc-cleanup.mjs <config> <orca> [--preview|--once <settings.json> <preview.json>]");
  const load = (path) => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""));
  const config = load(configPath);
  const previewOnly = mode === "--preview";
  if (settingsPath) config.pcCleanup = load(settingsPath);
  const once = mode === "--once" ? { list: load(previewPath).move.map((entry) => entry.path), resultPath: previewPath + ".result.json" } : undefined;
  const cleanup = openPcCleanup(config, dirname(configPath), { call: compatibleOrca(orca), previewOnly, once });
  if ((previewOnly || once) && !cleanup) throw new Error("pcCleanup settings are missing or incomplete");
  if (previewOnly) writeFileSync(previewPath, JSON.stringify(await cleanup.preview(), null, 2));
  else if (once) await cleanup.run();
  else if (cleanup?.due()) await cleanup.run();
}
