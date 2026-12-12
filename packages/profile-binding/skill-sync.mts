// 설치와 업그레이드 때 역할의 고정 스킬을 봇에 맞춰 넣고, 개인 설정의 역할 스킬 목록을 맞춘다. 소유자가 고친 스킬은 그대로 둔다.
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

type Source = { kind: string; repository: string; revision: string; path: string };
type Staged = { state: string; revision?: string; files?: Record<string, string> };
type Stage = (id: string, source: Source, destination: string) => Promise<Staged>;

// 봇 에이전트가 스킬을 찾는 폴더. Windows 설치(setup.ps1의 roleAgents)와 같다.
const discovery = [".agents/skills", ".claude/skills"];
const limit = 6 * 1024 * 1024;
const supportFolders = new Set(["references", "scripts", "assets", "examples", "templates", "data"]);
const gh = promisify(execFile);

async function github(route: string, preferCli = false) {
  if (!preferCli) {
    const response = await fetch("https://api.github.com/" + route, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (response?.ok) return response.json();
  }
  const { stdout } = await gh("gh", ["api", "-X", "GET", route], { timeout: 25_000, maxBuffer: 12 * 1024 * 1024, windowsHide: true });
  return JSON.parse(stdout);
}

// platform/windows/stage-skills.mjs와 같은 규칙으로 고정 판본의 스킬 파일을 받는다. 그 파일은 설치 묶음 밖에 있어 여기서 가져다 쓸 수 없다.
export async function stageSkill(id: string, source: Source, destination: string): Promise<Staged> {
  if (!/^[a-z0-9][a-z0-9-]+$/.test(id) || source?.kind !== "skill" ||
      !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(source.repository) || !/^[a-f0-9]{40}$/.test(source.revision)) {
    return { state: "unsupported_source" };
  }
  const result = await github("repos/" + source.repository + "/git/trees/" + source.revision + "?recursive=1");
  if (result.truncated) return { state: "source_incomplete" };
  const tree = result.tree as { path: string; type: string; mode: string; size: number; sha: string }[];
  const entry = tree.find((item) => item.path === source.path && item.type === "blob");
  if (!entry) return { state: "source_missing" };
  const prefix = source.path.slice(0, source.path.lastIndexOf("/") + 1);
  const support = tree.flatMap((item) => {
    if (item === entry || item.type !== "blob" || !item.path.startsWith(prefix)) return [];
    const relative = item.path.slice(prefix.length);
    return supportFolders.has(relative.split("/")[0]) || (!relative.includes("/") && relative.endsWith(".md")) ? [[relative, item] as const] : [];
  });
  const files = [["SKILL.md", entry] as const, ...support];
  if (files.length > 180 || files.reduce((bytes, [, item]) => bytes + item.size, 0) > limit) return { state: "manual_review_size" };
  if (new Set(files.map(([name]) => name.toLowerCase())).size !== files.length || files.some(([name, item]) =>
    !/^100(?:644|755)$/.test(item.mode) || name.split("/").some((part) =>
      !/^[a-z0-9_+@=,()-][a-z0-9_. +@=,()-]*$/i.test(part) || /[. ]$/.test(part)
      || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)))) {
    return { state: "unsupported_path" };
  }
  const hashes: Record<string, string> = {};
  for (const [name, item] of files) {
    const url = "https://raw.githubusercontent.com/" + source.repository + "/" + source.revision + "/" + item.path.split("/").map(encodeURIComponent).join("/");
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    const bytes = response?.ok ? Buffer.from(await response.arrayBuffer())
      : Buffer.from((await github("repos/" + source.repository + "/git/blobs/" + item.sha, true)).content, "base64");
    const sha = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
    if (bytes.length !== item.size || sha !== item.sha) return { state: "source_bytes_differ" };
    if (name === "SKILL.md" && !/^﻿?---\r?\n/.test(bytes.toString("utf8"))) return { state: "frontmatter_missing" };
    const file = join(destination, id, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes, { flag: "wx" });
    hashes[name] = createHash("sha256").update(bytes).digest("hex");
  }
  return { state: "staged", revision: source.revision, files: hashes };
}

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
const present = (path: string) => { try { lstatSync(path); return true; } catch { return false; } };
const fileHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
// files는 Agent-One이 넣은 모든 파일의 해시. 앞선 판이 남긴 기록에는 없고, 그때는 SKILL.md만 넣은 것으로 본다.
type Record_ = { revision: string; sha256: string; files?: Record<string, string> };
const delivered = (record: Record_) => record.files ?? { "SKILL.md": record.sha256 };
// 파일이 없으면 undefined. 읽을 수 없는 것(폴더 등)은 어떤 해시와도 다른 값으로 본다.
const hashOf = (path: string) => {
  try { return fileHash(path); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable"; }
};

function writePrivate(path: string, data: unknown) {
  const temporary = join(dirname(path), ".agent-one-" + randomUUID());
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

// 역할의 모든 고정 스킬을 맞춘다. Windows 설치 스크립트가 처음 설치와 업데이트 때 하는 일과 같다.
// - 없는 스킬은 받아 넣고 .agents/skills·.claude/skills에 연결한다.
// - 앞서 Agent-One이 넣은 파일은 그대로면 새 고정 판본으로 바꾼다. 파일마다 기록한 해시와 비교하고, 소유자가 추가한 파일은 지우지 않는다.
// - 소유자가 고친 파일이 하나라도 있는 스킬이나 Agent-One이 넣지 않은 스킬 폴더는 그대로 두고 알린다.
// state는 봇별로 Agent-One이 넣은 판본과 파일별 해시를 적는 개인 파일이다.
export async function syncRoleSkills({ home, role, release, config, state, stage = stageSkill }:
  { home: string; role: string; release: string; config?: string; state: string; stage?: Stage }) {
  if (![home, release, state].every(isAbsolute)) throw Error("Use absolute bot, release and state paths");
  const wanted = ((readJson(join(release, "profiles", "roles.json"))[role]?.skills ?? []) as { source: string }[]).map((skill) => skill.source);
  const catalog = readJson(join(release, "skills", "catalog", "sources.json"));
  const records: Record<string, Record<string, Record_>> = existsSync(state) ? readJson(state) : {};
  const mine = records[home] ??= {};
  const skills: { id: string; state: string }[] = [];
  const pins: Record<string, { path: string; sha256: string }> = {};
  for (const id of wanted) {
    const source = catalog[id] as Source | undefined;
    const destination = join(home, "skills", id), entry = join(destination, "SKILL.md");
    if (!/^[a-z0-9][a-z0-9-]+$/.test(id) || !source) { skills.push({ id, state: "unsupported_source" }); continue; }
    const recorded = mine[id];
    const file = (name: string) => join(destination, ...name.split("/"));
    if (present(destination) && recorded) {
      const earlier = Object.entries(delivered(recorded));
      if (earlier.some(([name, hash]) => { const current = hashOf(file(name)); return current !== undefined && current !== hash; })) {
        skills.push({ id, state: "kept_owner_edit" });
        continue;
      }
      if (recorded.revision === source.revision && earlier.every(([name, hash]) => hashOf(file(name)) === hash)) {
        pins[id] = { path: entry, sha256: recorded.sha256 };
        skills.push({ id, state: "verified" });
        continue;
      }
    }
    const temporary = join(home, "skills", ".stage-" + randomUUID());
    let staged: Staged;
    try {
      mkdirSync(temporary, { recursive: true });
      staged = await stage(id, source, temporary);
    } catch { staged = { state: "download_failed" }; }
    if (staged.state !== "staged") {
      rmSync(temporary, { recursive: true, force: true });
      skills.push({ id, state: staged.state });
      continue;
    }
    const files = staged.files!;
    const sha256 = files["SKILL.md"];
    let result = "installed";
    try {
      if (present(destination)) {
        const prior: Record<string, string> = recorded ? delivered(recorded) : {};
        // 새 판본이 덮을 파일이 Agent-One이 넣은 것도 새 판본과 같은 것도 아니면 소유자의 파일이다.
        if (Object.entries(files).some(([name, hash]) => { const current = hashOf(file(name)); return current !== undefined && current !== hash && current !== prior[name]; })) {
          skills.push({ id, state: recorded ? "kept_owner_edit" : "kept_unrecorded" });
          continue;
        }
        const writes = Object.keys(files).filter((name) => hashOf(file(name)) !== files[name]);
        const removals = Object.keys(prior).filter((name) => !(name in files) && hashOf(file(name)) !== undefined);
        // 바꾸기 전 내용을 들고 있다가 실패하면 되돌린다. 소유자가 추가한 파일은 건드리지 않는다.
        const backups = new Map<string, Buffer | null>();
        try {
          for (const name of writes) {
            const target = file(name);
            backups.set(target, existsSync(target) ? readFileSync(target) : null);
            mkdirSync(dirname(target), { recursive: true });
            const next = join(dirname(target), ".agent-one-" + randomUUID());
            writeFileSync(next, readFileSync(join(temporary, id, ...name.split("/"))), { flag: "wx" });
            renameSync(next, target);
          }
          for (const name of removals) {
            backups.set(file(name), readFileSync(file(name)));
            rmSync(file(name), { force: true });
          }
        } catch (error) {
          for (const [target, bytes] of backups) { if (bytes) writeFileSync(target, bytes); else rmSync(target, { force: true }); }
          throw error;
        }
        result = writes.length || removals.length ? "updated" : "verified";
      } else renameSync(join(temporary, id), destination);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
    for (const folder of discovery) {
      const link = join(home, folder, id);
      if (present(link)) continue;
      mkdirSync(join(home, folder), { recursive: true });
      symlinkSync(destination, link, "junction");
    }
    mine[id] = { revision: source.revision, sha256, files };
    pins[id] = { path: entry, sha256 };
    skills.push({ id, state: result });
  }
  writePrivate(state, records);
  return { role, state: "synced", skills, config: config ? addToConfig(config, home, role, pins) : "not_given" };
}

// 이 봇의 역할 항목에 Agent-One이 넣은 스킬의 경로와 해시를 맞춘다. 다른 항목은 그대로 둔다.
function addToConfig(config: string, home: string, role: string, pins: Record<string, { path: string; sha256: string }>) {
  if (!Object.keys(pins).length) return "unchanged";
  const botId = existsSync(join(home, "bot.json")) ? readJson(join(home, "bot.json")).id : undefined;
  const data = readJson(config);
  const entry = (data.roleProfiles ?? []).find((profile: { roleId?: string; botId?: string }) => profile.roleId === role && profile.botId === botId);
  if (!entry?.skills || typeof entry.skills !== "object") return "no_role_profile";
  let changed = false;
  for (const [id, pin] of Object.entries(pins)) {
    if (entry.skills[id]?.path === pin.path && entry.skills[id]?.sha256 === pin.sha256) continue;
    entry.skills[id] = pin;
    changed = true;
  }
  if (!changed) return "unchanged";
  // 관리자 권한으로 도는 업데이트가 새 파일로 바꾸면 소유자가 Administrators로 바뀌어 런타임이 설정을 거부한다.
  // 원래 파일에 그대로 써서 소유자와 권한을 지키고, 쓰다 실패하면 사본으로 되돌린다.
  const original = readFileSync(config);
  const backup = join(dirname(config), ".agent-one-" + randomUUID());
  writeFileSync(backup, original, { mode: 0o600, flag: "wx" });
  try {
    try { writeFileSync(config, JSON.stringify(data, null, 2)); }
    catch (error) { writeFileSync(config, original); throw error; }
  } finally { rmSync(backup, { force: true }); }
  return "updated";
}
