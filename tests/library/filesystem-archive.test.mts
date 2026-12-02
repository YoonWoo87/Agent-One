// W02 파일시스템 보관의 재조회, 충돌, 권한과 불완전 기록 처리를 확인한다.
import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildArchiveManifest, confirmOwnerArchive, sha256 } from "../../contracts/archive-v1.mts";
import { isSyntheticOwner, manifest, originals, request, syntheticSink } from "../../contracts/fixtures/archive.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";

async function scratch(t: TestContext) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "agent-one-w02-"));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true });
  });
  return root;
}

const binding = (root: string) => ({ ...syntheticSink, root });
const portAt = (root: string) => createFilesystemArchivePort(binding(root), syntheticSink.ownerId);

async function oneDirectory(parent: string): Promise<string> {
  const entries = await readdir(parent);
  assert.equal(entries.length, 1);
  return join(parent, entries[0]);
}

async function onlySlot(root: string): Promise<string> {
  return oneDirectory(await oneDirectory(join(root, ".agent-one-archive-v1")));
}

test("lookup before capture is read-only; fresh ports verify exact originals and one receipt", async (t) => {
  const root = await scratch(t);
  assert.equal((await portAt(root).lookup(request)).state, "unknown");
  assert.deepEqual(await readdir(root), []);

  const initial = await portAt(root).capture(request, originals);
  assert.equal(initial.state, "verified");
  assert.deepEqual(await portAt(root).lookup(request), initial);
  assert.deepEqual(await portAt(root).capture(request, originals), initial);
  assert.equal(await confirmOwnerArchive(portAt(root), request, initial.receipt), false);
  const stored = join(await onlySlot(root), "revision", "originals");
  for (const [name, bytes] of originals) {
    assert.deepEqual(await readFile(join(stored, ...name.split("/"))), Buffer.from(bytes));
  }
});

test("authorization and complete preflight reject other owners or missing originals without allocating storage", async (t) => {
  const root = await scratch(t);
  const otherOwner = "owner:other";
  assert.ok(isSyntheticOwner(otherOwner));
  assert.throws(() => createFilesystemArchivePort(binding(root), otherOwner), /unauthorized/i);

  const foreign = { ...request, manifest: buildArchiveManifest({ ...manifest, ownerId: otherOwner }) };
  assert.equal((await portAt(root).capture(foreign, originals)).state, "denied");
  assert.equal((await portAt(root).lookup(foreign)).state, "denied");
  const missingAttachment = new Map([...originals].slice(0, 1));
  assert.equal((await portAt(root).capture(request, missingAttachment)).state, "denied");
  assert.deepEqual(await readdir(root), []);
});

test("same key and different request, manifest, or originals keeps the existing revision", async (t) => {
  const root = await scratch(t);
  const port = portAt(root);
  const before = await port.capture(request, originals);
  assert.equal(before.state, "verified");
  const changed = new Map(originals);
  const bytes = new TextEncoder().encode("changed\r\n");
  changed.set("보고서.txt", bytes);
  assert.equal((await port.capture({ ...request, requestRef: "fixture:other" }, originals)).state, "conflict");
  assert.equal((await port.capture(request, changed)).state, "conflict");
  const modified = buildArchiveManifest({
    ...manifest,
    files: manifest.files.map((file) => file.path === "보고서.txt"
      ? { ...file, size: bytes.byteLength, sha256: sha256(bytes) } : file),
  });
  assert.equal((await port.lookup({ ...request, manifest: modified })).state, "conflict");
  assert.deepEqual(await port.lookup(request), before);
});

test("concurrent identical captures publish a single immutable receipt", async (t) => {
  const root = await scratch(t);
  const [left, right] = await Promise.all([
    portAt(root).capture(request, originals),
    portAt(root).capture(request, originals),
  ]);
  assert.equal(left.state, "verified");
  assert.deepEqual(right, left);
  assert.deepEqual((await readdir(await onlySlot(root))).sort(), ["request.json", "revision"]);
});

test("concurrent different requests for the same key elect one request identity", async (t) => {
  const root = await scratch(t);
  const other = { ...request, requestRef: "fixture:other-request" };
  const results = await Promise.all([request, other].map((candidate) => portAt(root).capture(candidate, originals)));
  assert.deepEqual(results.map((outcome) => outcome.state).sort(), ["conflict", "verified"]);
  const accepted = results[0].state === "verified" ? request : other;
  const rejected = accepted === request ? other : request;
  assert.equal((await portAt(root).lookup(accepted)).state, "verified");
  assert.equal((await portAt(root).lookup(rejected)).state, "conflict");
});

test("a recorded but unpublished request remains pending and only the same request can recover it", async (t) => {
  const root = await scratch(t);
  const port = portAt(root);
  assert.equal((await port.capture(request, originals)).state, "verified");
  const slot = await onlySlot(root);
  // Place the fixture back at the durable-request boundary before revision publication.
  await rename(join(slot, "revision"), join(slot, ".test-unpublished"));
  assert.equal((await portAt(root).lookup(request)).state, "pending");
  assert.deepEqual((await readdir(slot)).sort(), [".test-unpublished", "request.json"]);
  assert.equal((await portAt(root).capture({ ...request, requestRef: "fixture:another" }, originals)).state, "conflict");
  const recovered = await portAt(root).capture(request, originals);
  assert.equal(recovered.state, "verified");
  assert.deepEqual(await portAt(root).lookup(request), recovered);
});

test("unexpected or corrupted originals prevent corroboration and leave the published data alone", async (t) => {
  const root = await scratch(t);
  const port = portAt(root);
  assert.equal((await port.capture(request, originals)).state, "verified");
  const data = join(await onlySlot(root), "revision", "originals");
  const extra = join(data, "unexpected.txt");
  await writeFile(extra, "extra");
  assert.equal((await portAt(root).lookup(request)).state, "unknown");
  await rm(extra);
  assert.equal((await portAt(root).lookup(request)).state, "verified");
  const stored = join(data, "첨부", "원본.txt");
  await writeFile(stored, "tampered");
  assert.equal((await portAt(root).lookup(request)).state, "unknown");
  assert.equal((await portAt(root).capture(request, originals)).state, "unknown");
  assert.equal(await readFile(stored, "utf8"), "tampered");
});

test("a redirected storage directory is denied without writing in its target", async (t) => {
  const root = await scratch(t);
  const unrelated = join(root, "unrelated");
  await mkdir(unrelated);
  await symlink(unrelated, join(root, ".agent-one-archive-v1"), "junction");
  assert.equal((await portAt(root).lookup(request)).state, "denied");
  assert.equal((await portAt(root).capture(request, originals)).state, "denied");
  assert.deepEqual(await readdir(unrelated), []);
});

test("long archive paths can stage and publish an exact revision", async (t) => {
  const sandbox = await scratch(t);
  const root = join(sandbox, "archive-" + "x".repeat(90), "owner-data");
  await mkdir(root, { recursive: true });
  const result = await portAt(root).capture(request, originals);
  assert.equal(result.state, "verified");
  const slot = await onlySlot(root);
  assert.ok(join(slot, "revision", "originals", "첨부", "원본.txt").length > 260);
  assert.deepEqual(await portAt(root).lookup(request), result);
});


test("a transient claim read failure does not verify different submitted bytes", async (t) => {
  const root = await scratch(t);
  const port = portAt(root);
  const initial = await port.capture(request, originals);
  assert.equal(initial.state, "verified");
  const changed = new Map(originals);
  changed.set("보고서.txt", new TextEncoder().encode("different bytes"));

  const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const stat = fs.lstat;
  let reads = 0;
  const stub = t.mock.method(fs, "lstat", async (path: string) => {
    if (path === root && ++reads === 1) throw Object.assign(new Error("injected read failure"), { code: "EIO" });
    return stat(path);
  });
  syncBuiltinESMExports();
  try {
    const replay = await port.capture(request, changed);
    assert.ok(reads >= 2, "the original request was read again");
    assert.equal(replay.state, "conflict");
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await portAt(root).lookup(request), initial);
});

test("Mac SMB decomposed listings work but canonically duplicate entries are rejected", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const root = await scratch(t);
  const port = portAt(root);
  const list = fsPromises.readdir;
  let duplicate = false;
  const stub = t.mock.method(fsPromises, "readdir", async (path: string, options?: { withFileTypes: true }) => {
    if (!options?.withFileTypes) return list(path);
    const entries = await list(path, options);
    return entries.flatMap((entry) => {
      if (entry.name !== "보고서.txt") return [entry];
      const decomposed = Object.assign(Object.create(Object.getPrototypeOf(entry)), entry,
        { name: entry.name.normalize("NFD") });
      return duplicate ? [decomposed, entry] : [decomposed];
    });
  });
  syncBuiltinESMExports();
  try {
    const stored = await port.capture(request, originals);
    assert.ok(stored.state === "verified");
    assert.deepEqual(await port.lookup(request), stored);
    duplicate = true;
    assert.equal((await port.lookup(request)).state, "unknown");
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }
});
