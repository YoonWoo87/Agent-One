// 위키 저장소의 경로 제한, 버전 확인 쓰기, 충돌 보고를 확인한다.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWikiStore, validCollection, validWikiPath } from "../../packages/library/wiki-store.mts";

async function library(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "agent-one-wiki-"));
  t.after(() => rm(root, { recursive: true }));
  return root;
}

test("wiki paths are lowercase kebab-case Markdown inside wiki/", () => {
  for (const path of ["index.md", "projects/travel/decisions/2026-12-12-login.md", "personal/health/index.md"]) {
    assert.equal(validWikiPath(path), true, path);
  }
  for (const path of ["../x.md", "projects/../x.md", "Index.md", "a/b.txt", "a//b.md", "/abs.md", "a\\b.md", ".hidden.md", "a/.stage.md"]) {
    assert.equal(validWikiPath(path), false, path);
  }
  assert.equal(validCollection("projects/travel"), true);
  assert.equal(validCollection("work/acme/sales"), true);
  assert.equal(validCollection("projects"), false);
  assert.equal(validCollection("projects/../x"), false);
});

test("writes replace a note only at the expected version and keep the archive untouched", async (t) => {
  const root = await library(t);
  await mkdir(join(root, ".agent-one-archive-v1"));
  const wiki = createWikiStore(root);
  const path = "projects/travel/decisions/2026-12-12-login.md";

  assert.equal(await wiki.read(path), undefined);
  const created = await wiki.write(path, "첫 판\n", null);
  assert.equal(created.state, "written");
  assert.deepEqual(await wiki.write(path, "덮어쓰기\n", null), { state: "conflict", currentSha256: created.state === "written" ? created.sha256 : "" });
  const stale = "0".repeat(64);
  assert.equal((await wiki.write(path, "오래된 판\n", stale)).state, "conflict");
  const updated = await wiki.write(path, "둘째 판\n", created.state === "written" ? created.sha256 : null);
  assert.equal(updated.state, "written");
  assert.equal((await wiki.read(path))?.text, "둘째 판\n");
  assert.equal(await readFile(join(root, "wiki", ...path.split("/")), "utf8"), "둘째 판\n");
  assert.deepEqual(await wiki.list("projects/travel"), ["decisions/2026-12-12-login.md"]);
  assert.deepEqual(await readdir(join(root, "wiki", "projects", "travel", "decisions")), ["2026-12-12-login.md"]);
  assert.deepEqual(await readdir(join(root, ".agent-one-archive-v1")), []);
  await assert.rejects(wiki.write("../escape.md", "x", null), /Invalid wiki write/);
});

test("a linked wiki folder is refused", async (t) => {
  const root = await library(t);
  const elsewhere = await library(t);
  await mkdir(join(root, "wiki"));
  await symlink(elsewhere, join(root, "wiki", "projects"), process.platform === "win32" ? "junction" : "dir");
  const wiki = createWikiStore(root);
  await assert.rejects(wiki.write("projects/travel/index.md", "x", null), /Unsafe wiki directory/);
  assert.deepEqual(await readdir(elsewhere), []);
});
