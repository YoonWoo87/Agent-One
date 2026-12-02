// 승인된 카탈로그의 정확한 Git 원전으로 봇별 스킬 설치 자료를 준비한다.
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const gh = promisify(execFile);
const [release, destination] = process.argv.slice(2);
if (![release, destination].every((path) => path && isAbsolute(path))) {
  throw new Error("Use an installed release and an absolute skill staging path");
}
const readJson = async (name) => JSON.parse(await readFile(name, "utf8"));
const roles = await readJson(join(release, "profiles/roles.json"));
const catalog = await readJson(join(release, "skills/catalog/sources.json"));
const identifiers = [...new Set(Object.values(roles).flatMap((role) => role.skills.map((skill) => skill.source)))];
const trees = new Map();
const limit = 6 * 1024 * 1024;
const supportFolders = new Set(["references", "scripts", "assets", "examples", "templates", "data"]);

async function github(route, preferCli = false) {
  if (!preferCli) {
    const response = await fetch("https://api.github.com/" + route, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (response?.ok) return response.json();
  }
  const { stdout } = await gh("gh", ["api", "-X", "GET", route], {
    timeout: 25_000, maxBuffer: 12 * 1024 * 1024, windowsHide: true,
  });
  return JSON.parse(stdout);
}

async function getTree(source) {
  const route = "repos/" + source.repository + "/git/trees/" + source.revision + "?recursive=1";
  if (!trees.has(route)) trees.set(route, github(route));
  const result = await trees.get(route);
  if (result.truncated) throw new Error("The Git source tree is incomplete");
  return result.tree;
}

async function gitBytes(source, item) {
  let bytes;
  const relative = item.path.split("/").map(encodeURIComponent).join("/");
  const url = "https://raw.githubusercontent.com/" + source.repository + "/" + source.revision + "/" + relative;
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (response?.ok) {
    bytes = Buffer.from(await response.arrayBuffer());
  } else {
    const blob = await github("repos/" + source.repository + "/git/blobs/" + item.sha, true);
    bytes = Buffer.from(blob.content, "base64");
  }
  const hash = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  if (bytes.length !== item.size || hash !== item.sha) throw new Error("Git source bytes differ");
  return bytes;
}

async function stage(id, source) {
  if (!/^[a-z0-9][a-z0-9-]+$/.test(id) || !source ||
      !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(source.repository) || !/^[a-f0-9]{40}$/.test(source.revision)) {
    return { state: "unsupported_source" };
  }
  const tree = await getTree(source);
  const entry = tree.find((item) => item.path === source.path && item.type === "blob");
  if (!entry) return { state: "source_missing" };
  const prefix = source.path.slice(0, source.path.lastIndexOf("/") + 1);
  const support = source.kind === "skill" ? tree.flatMap((item) => {
    if (item === entry || item.type !== "blob" || !item.path.startsWith(prefix)) return [];
    const relative = item.path.slice(prefix.length);
    const first = relative.split("/")[0];
    return supportFolders.has(first) || (!relative.includes("/") && relative.endsWith(".md")) ? [[relative, item]] : [];
  }) : [];
  const files = [["SKILL.md", entry], ...support];
  if (files.length > 180 || files.reduce((bytes, [, item]) => bytes + item.size, 0) > limit) {
    return { state: "manual_review_size" };
  }
  const names = files.map(([name]) => name.toLowerCase());
  if (new Set(names).size !== files.length || files.some(([name, item]) =>
    !/^100(?:644|755)$/.test(item.mode) || name.split("/").some((part) =>
      !/^[a-z0-9_+@=,()-][a-z0-9_. +@=,()-]*$/i.test(part) || /[. ]$/.test(part)
      || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)))) {
    return { state: "unsupported_path" };
  }
  const contents = [];
  for (const [name, item] of files) contents.push([name, await gitBytes(source, item)]);
  if (source.kind !== "skill") {
    const [, bytes] = contents[0];
    contents[0] = ["reference.md", bytes];
    contents.unshift(["SKILL.md", Buffer.from(
      "---\nname: " + id + "\ndescription: Use the pinned Agent-One " + id
        + " reference when the assigned role calls for it.\n---\n\n"
        + "Read [the pinned reference](reference.md) only for the Agent-One task. "
        + "Use the currently installed runtime for CLI syntax and follow the author's prerequisite checks.\n",
    )]);
  } else if (!/^﻿?---\r?\n/.test(contents[0][1].toString("utf8"))) {
    return { state: "frontmatter_missing" };
  }
  const hashes = {};
  for (const [name, bytes] of contents) {
    const file = join(destination, id, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes, { flag: "wx" });
    hashes[name] = createHash("sha256").update(bytes).digest("hex");
  }
  return { state: "staged", revision: source.revision, files: hashes };
}

await mkdir(destination);
const output = {};
let next = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  while (next < identifiers.length) {
    const id = identifiers[next++];
    try {
      output[id] = await stage(id, catalog[id]);
    } catch {
      output[id] = { state: "download_failed" };
    }
  }
}));
const temporary = join(destination, randomUUID() + ".json");
await writeFile(temporary, JSON.stringify(output, null, 2));
await rename(temporary, join(destination, "manifest.json"));
