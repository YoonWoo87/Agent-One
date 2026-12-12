// 업데이트로 새 판본이 역할에 추가한 스킬을 이미 설치된 봇에 넣고, 개인 설정의 역할 스킬 목록에 더한다.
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

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
const roleSkills = (release: string, role: string) =>
  ((readJson(join(release, "profiles", "roles.json"))[role]?.skills ?? []) as { source: string }[]).map((skill) => skill.source);
const present = (path: string) => { try { lstatSync(path); return true; } catch { return false; } };

// 직전 판본에 없던 스킬만 넣는다. 소유자가 지운 스킬은 되살리지 않고, 이미 있는 스킬 폴더와 연결은 건드리지 않는다.
export async function syncRoleSkills({ home, role, release, baseline, config, stage = stageSkill }:
  { home: string; role: string; release: string; baseline?: string; config?: string; stage?: Stage }) {
  if (![home, release].every(isAbsolute)) throw Error("Use absolute bot and release paths");
  if (!baseline || !existsSync(join(baseline, "profiles", "roles.json"))) return { role, state: "no_baseline", skills: [] };
  const before = new Set(roleSkills(baseline, role));
  const added = roleSkills(release, role).filter((id) => !before.has(id));
  if (!added.length) return { role, state: "verified", skills: [] };
  const catalog = readJson(join(release, "skills", "catalog", "sources.json"));
  const skills: { id: string; state: string }[] = [];
  const installed: Record<string, { path: string; sha256: string }> = {};
  for (const id of added) {
    const destination = join(home, "skills", id);
    if (!/^[a-z0-9][a-z0-9-]+$/.test(id) || !catalog[id]) { skills.push({ id, state: "unsupported_source" }); continue; }
    if (present(destination)) { skills.push({ id, state: "kept" }); continue; }
    const temporary = join(home, "skills", ".stage-" + randomUUID());
    let staged: Staged;
    try {
      mkdirSync(temporary, { recursive: true });
      staged = await stage(id, catalog[id], temporary);
      if (staged.state === "staged") renameSync(join(temporary, id), destination);
    } catch { staged = { state: "download_failed" }; }
    finally { rmSync(temporary, { recursive: true, force: true }); }
    if (staged.state !== "staged") { skills.push({ id, state: staged.state }); continue; }
    for (const folder of discovery) {
      const link = join(home, folder, id);
      if (present(link)) continue;
      mkdirSync(join(home, folder), { recursive: true });
      symlinkSync(destination, link, "junction");
    }
    installed[id] = { path: join(destination, "SKILL.md"), sha256: staged.files!["SKILL.md"] };
    skills.push({ id, state: "installed" });
  }
  return { role, state: "synced", skills, config: config ? addToConfig(config, home, role, installed) : "not_given" };
}

// 이 봇의 역할 항목에 새 스킬을 더한다. 소유자가 같은 이름으로 넣은 항목은 그대로 둔다.
function addToConfig(config: string, home: string, role: string, installed: Record<string, { path: string; sha256: string }>) {
  if (!Object.keys(installed).length) return "unchanged";
  const botId = existsSync(join(home, "bot.json")) ? readJson(join(home, "bot.json")).id : undefined;
  const data = readJson(config);
  const entry = (data.roleProfiles ?? []).find((profile: { roleId?: string; botId?: string }) => profile.roleId === role && profile.botId === botId);
  if (!entry?.skills || typeof entry.skills !== "object") return "no_role_profile";
  const fresh = Object.entries(installed).filter(([id]) => !Object.hasOwn(entry.skills, id));
  if (!fresh.length) return "unchanged";
  for (const [id, pin] of fresh) entry.skills[id] = pin;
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
