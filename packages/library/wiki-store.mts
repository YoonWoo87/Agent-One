// 도서관 루트의 wiki 폴더에 컬렉션 단위 Markdown 노트를 버전 확인 후 원자적으로 기록한다.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256 } from "../../contracts/archive-v1.mts";

export type WikiFile = { readonly text: string; readonly sha256: string };
export type WikiWriteResult =
  | { readonly state: "written"; readonly sha256: string }
  | { readonly state: "conflict"; readonly currentSha256: string | null };
export type WikiStore = {
  /** Read a file under wiki/, or undefined when it does not exist. */
  read(path: string): Promise<WikiFile | undefined>;
  /** List Markdown files under a collection, relative to that collection. */
  list(collection: string): Promise<string[]>;
  /** Replace a file only when its current hash equals expectedSha256 (null: must not exist). */
  write(path: string, text: string, expectedSha256: string | null): Promise<WikiWriteResult>;
};

const segment = /^[a-z0-9][a-z0-9-]{0,79}$/;
const fileName = /^[a-z0-9][a-z0-9-]{0,99}\.md$/;
const encoder = new TextEncoder();
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const samePath = (left: string, right: string) =>
  process.platform === "win32" ? left.toUpperCase() === right.toUpperCase() : left === right;

/** A wiki path is lowercase kebab-case folders ending in one .md file; nothing else is addressable. */
export function validWikiPath(path: string): boolean {
  if (typeof path !== "string" || path.length > 300) return false;
  if (path === "SCHEMA.md") return true;
  const parts = path.split("/");
  return parts.length >= 1 && parts.length <= 6 && fileName.test(parts.at(-1)!)
    && parts.slice(0, -1).every((part) => segment.test(part));
}

export function validCollection(collection: string): boolean {
  if (typeof collection !== "string") return false;
  const parts = collection.split("/");
  return parts.length >= 2 && parts.length <= 3 && parts.every((part) => segment.test(part));
}

export function createWikiStore(libraryRoot: string): WikiStore {
  const root = join(libraryRoot, "wiki");

  async function plainDirectory(path: string, create: boolean): Promise<boolean> {
    const info = await lstat(path).catch((error: unknown) => {
      if (code(error) !== "ENOENT") throw error;
      return undefined;
    });
    if (!info) {
      if (!create) return false;
      await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
        if (code(error) !== "EEXIST") throw error;
      });
      return plainDirectory(path, false);
    }
    if (!info.isDirectory() || !samePath(await realpath(path), path)) throw new Error("Unsafe wiki directory");
    return true;
  }

  // Walk from the library root so no link or junction can redirect a wiki folder elsewhere.
  async function folder(relative: string, create: boolean): Promise<string | undefined> {
    if (!await plainDirectory(libraryRoot, false)) throw new Error("Library directory is missing");
    let current = root;
    if (!await plainDirectory(current, create)) return undefined;
    for (const part of relative ? relative.split("/") : []) {
      current = join(current, part);
      if (!await plainDirectory(current, create)) return undefined;
    }
    return current;
  }

  async function readAt(path: string): Promise<WikiFile | undefined> {
    const info = await lstat(path).catch((error: unknown) => {
      if (code(error) !== "ENOENT") throw error;
      return undefined;
    });
    if (!info) return undefined;
    if (!info.isFile() || info.nlink > 1 || !samePath(await realpath(path), path)) throw new Error("Unsafe wiki file");
    const bytes = await readFile(path);
    return { text: bytes.toString("utf8"), sha256: sha256(bytes) };
  }

  async function read(path: string): Promise<WikiFile | undefined> {
    if (!validWikiPath(path)) throw new Error("Invalid wiki path");
    const directory = await folder(dirname(path) === "." ? "" : dirname(path), false);
    return directory ? readAt(join(directory, path.split("/").at(-1)!)) : undefined;
  }

  async function list(collection: string): Promise<string[]> {
    if (!validCollection(collection)) throw new Error("Invalid wiki collection");
    const base = await folder(collection, false);
    if (!base) return [];
    const found: string[] = [];
    async function walk(directory: string, prefix: string, depth: number): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const name = entry.name.normalize("NFC");
        if (entry.isDirectory() && segment.test(name) && depth < 3) await walk(join(directory, name), prefix + name + "/", depth + 1);
        else if (entry.isFile() && fileName.test(name)) found.push(prefix + name);
      }
    }
    await walk(base, "", 0);
    return found.sort();
  }

  async function write(path: string, text: string, expectedSha256: string | null): Promise<WikiWriteResult> {
    if (!validWikiPath(path) || typeof text !== "string" || !text.isWellFormed()) throw new Error("Invalid wiki write");
    const name = path.split("/").at(-1)!;
    const directory = (await folder(dirname(path) === "." ? "" : dirname(path), true))!;
    const target = join(directory, name);
    const current = async () => (await readAt(target))?.sha256 ?? null;
    if (await current() !== expectedSha256) return { state: "conflict", currentSha256: await current() };
    const bytes = encoder.encode(text);
    const stage = join(directory, `.stage-${randomUUID()}.tmp`);
    const file = await open(stage, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      // Recheck just before the replace so a concurrent writer is reported instead of overwritten.
      const observed = await current();
      if (observed !== expectedSha256) return { state: "conflict", currentSha256: observed };
      await rename(stage, target);
    } finally {
      await rm(stage, { force: true });
    }
    return { state: "written", sha256: sha256(bytes) };
  }

  return { read, list, write };
}
