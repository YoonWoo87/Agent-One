// 검증한 설치판의 공통 재사용 지침을 연결된 로컬 Orca 봇에 적용한다.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

function localEntry(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function setupOrcaSessionPolicy({ botsRoot, config, inventory, roles, policy, prepareOnly = false }) {
  const bound = new Map();
  for (const profile of config.roleProfiles ?? []) {
    if (profile.ownerId !== config.ownerId || !Object.hasOwn(roles, profile.roleId)
      || typeof profile.botId !== "string" || !profile.botId || bound.has(profile.roleId)) {
      throw new Error("Invalid owner role binding for the Orca session policy");
    }
    bound.set(profile.roleId, profile.botId);
  }
  for (const [role, id] of [["secretary", config.producerId], ["ot", config.evaluatorId], ["wiki", config.librarianId]]) {
    if (id && !bound.has(role)) bound.set(role, id);
  }
  const unbound = ["secretary", "ot"].filter(role => !bound.has(role));
  if (unbound.length) return { state: "waiting_for_local_bots", roles: unbound };
  const botIds = new Set(bound.values());
  if (botIds.size !== bound.size) throw new Error("Orca role bindings require distinct local bots");

  const unavailable = [...bound].filter(([, id]) => inventory.filter(bot => bot.id === id && !bot.paused).length !== 1);
  if (unavailable.length) return { state: "waiting_for_local_bots", roles: unavailable.map(([role]) => role) };
  const homes = new Map();
  if (localEntry(botsRoot)) {
    if (!lstatSync(botsRoot).isDirectory() || realpathSync(botsRoot) !== botsRoot) throw new Error("Orca bot root is redirected");
    for (const dir of readdirSync(botsRoot, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const home = join(botsRoot, dir.name);
      const metadataPath = join(home, "bot.json");
      if (!localEntry(metadataPath)?.isFile() || realpathSync(metadataPath) !== metadataPath) continue;
      const { id } = JSON.parse(readFileSync(metadataPath, "utf8"));
      if (!botIds.has(id)) continue;
      if (homes.has(id)) throw new Error("Multiple Orca homes claim the selected bot ID");
      homes.set(id, home);
    }
  }
  const missing = [...bound].filter(([, id]) => !homes.has(id));
  if (missing.length) return { state: "waiting_for_local_bots", roles: missing.map(([role]) => role) };

  const heading = policy.split(/\r?\n/u, 1)[0];
  const hash = text => createHash("sha256").update(text.replace(/\r\n/gu, "\n")).digest("hex");
  const managedStart = "<!-- agent-one:orca-session-policy sha256=";
  const managedEnd = "<!-- /agent-one:orca-session-policy -->";
  const changes = [...bound].map(([role, id]) => {
    const path = join(homes.get(id), "SOUL.md");
    const stat = localEntry(path);
    if (stat && (!stat.isFile() || realpathSync(path) !== path)) throw new Error("Orca SOUL.md is redirected");
    const original = stat ? readFileSync(path) : null;
    // 지원하지 않는 인코딩은 지침의 원본 바이트를 바꾸지 않는다.
    let text = "";
    if (original) {
      try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original); }
      catch { throw new Error("Orca SOUL.md is not valid UTF-8"); }
    }
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    const block = policy.trimEnd().replace(/\r?\n/gu, newline);
    const managed = [managedStart + hash(block) + " -->", block, managedEnd].join(newline);
    const start = text.indexOf(managedStart);
    const end = text.indexOf(managedEnd);
    let updated;
    if (start >= 0 || end >= 0) {
      const headerEnd = text.indexOf(newline, start);
      const body = text.slice(headerEnd + newline.length, end - newline.length);
      if (start < 0 || end <= headerEnd || text.indexOf(managedStart, start + 1) >= 0 ||
        text.indexOf(managedEnd, end + 1) >= 0 || text.slice(start, headerEnd) !== managedStart + hash(body) + " -->") {
        return { role, path, original, customized: true };
      }
      updated = text.slice(0, start) + managed + text.slice(end + managedEnd.length);
    } else if (text.replace(/^\uFEFF/u, "").split(/\r?\n/u).includes(heading)) {
      const startOfBlock = text.indexOf(block);
      const afterBlock = startOfBlock + block.length;
      if (startOfBlock < 0 || text.indexOf(block, startOfBlock + 1) >= 0 ||
        (startOfBlock > 0 && !text.slice(0, startOfBlock).endsWith(newline)) ||
        (afterBlock < text.length && !text.startsWith(newline, afterBlock))) {
        return { role, path, original, customized: true };
      }
      updated = text.slice(0, startOfBlock) + managed + text.slice(afterBlock);
    } else {
      updated = text + (text ? newline.repeat(2) : "") + managed + newline;
    }
    return { role, path, original, bytes: updated === text ? null : Buffer.from(updated) };
  });
  function verifyOriginal(path, expected) {
    const current = localEntry(path);
    if ((current && (!current.isFile() || realpathSync(path) !== path || !expected?.equals(readFileSync(path)))) ||
        (!current && expected)) throw new Error("Orca SOUL.md changed during setup");
  }
  function replacePolicy(path, expected, bytes, onWrite) {
    const temporary = join(dirname(path), ".agent-one-soul-" + randomUUID());
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
    try {
      verifyOriginal(path, expected);
      renameSync(temporary, path);
      onWrite?.();
    } finally {
      if (localEntry(temporary)) unlinkSync(temporary);
    }
    if (!readFileSync(path).equals(bytes)) throw new Error("Orca session policy readback failed");
  }
  function apply() {
    const pending = changes.filter(change => change.bytes);
    for (const { path, original } of pending) verifyOriginal(path, original);
    const applied = [];
    try {
      for (const change of pending)
        replacePolicy(change.path, change.original, change.bytes, () => applied.push(change));
    } catch (error) {
      const rollbackErrors = [];
      for (const { path, original, bytes } of applied.reverse()) {
        try {
          if (original) replacePolicy(path, bytes, original);
          else { verifyOriginal(path, bytes); unlinkSync(path); }
        } catch (failure) {
          rollbackErrors.push(failure);
        }
      }
      if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors],
        "Orca session policy rollback could not confirm all original files");
      throw error;
    }
  }
  if (!prepareOnly) apply();
  return { state: "verified", botHomes: [...homes.values()], roles: changes.filter(change => !change.customized).map(({ role }) => role),
    preservedCustom: changes.filter(change => change.customized).map(({ role }) => role), ...(prepareOnly && { apply }) };
}

export async function applyLocalOrcaSessionPolicy({ botsRoot, config, inventory, rolesURL, policyURL, prepareOnly }) {
  const reply = inventory ? null : JSON.parse((await run(config.orcaExecutable, ["bot", "list", "--environment", "local", "--json"],
    { encoding: "utf8", timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })).stdout);
  const bots = inventory ?? reply?.result?.bots;
  if ((!inventory && !reply?.ok) || !Array.isArray(bots)) throw new Error("Cannot verify the local Orca bot list");
  return setupOrcaSessionPolicy({ botsRoot, config, inventory: bots, prepareOnly, roles: JSON.parse(readFileSync(rolesURL, "utf8")),
    policy: readFileSync(policyURL, "utf8") });
}
