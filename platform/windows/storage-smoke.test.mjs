// Windows 로컬 파일과 SQLite의 판본 보존 및 경로 차이를 검증한다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

function makeScratch(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, "agent-one-w01-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), parent);
    rmSync(root, { recursive: true });
  });
  return root;
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("a committed SQLite WAL row and raw UTF-8 CRLF bytes survive reopening", (t) => {
  assert.equal(process.platform, "win32");
  const root = makeScratch(t);
  const filename = "합성 판본 café.txt";
  const artifact = join(root, filename);
  const bytes = Buffer.from("합성 v1\r\nsecond line\r\n", "utf8");
  const expected = hash(bytes);
  assert.notEqual(expected, hash(Buffer.from(bytes.toString().replaceAll("\r\n", "\n"))));

  const stage = join(root, "staged.txt");
  writeFileSync(stage, bytes, { flag: "wx" });
  renameSync(stage, artifact);
  assert.deepEqual(readFileSync(artifact), bytes);

  const database = join(root, "ledger.sqlite");
  const writer = new DatabaseSync(database);
  try {
    assert.equal(writer.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal");
    writer.exec("CREATE TABLE artifacts (name TEXT NOT NULL, sha256 TEXT NOT NULL)");
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("INSERT INTO artifacts VALUES (?, ?)").run(filename, expected);
    writer.exec("COMMIT");
  } finally {
    writer.close();
  }

  const reader = new DatabaseSync(database, { readOnly: true });
  try {
    const row = reader.prepare("SELECT name, sha256 FROM artifacts").get();
    assert.equal(row.name, filename);
    assert.equal(row.sha256, expected);
    assert.equal(hash(readFileSync(join(root, row.name))), expected);
  } finally {
    reader.close();
  }
});

test("same-directory rename can replace an existing Windows target", (t) => {
  assert.equal(process.platform, "win32");
  const root = makeScratch(t);
  const target = join(root, "판본 대상.txt");
  const stage = join(root, "판본 준비.txt");
  writeFileSync(target, "old", { flag: "wx" });
  writeFileSync(stage, "new", { flag: "wx" });
  renameSync(stage, target);
  assert.equal(readFileSync(target, "utf8"), "new");
  assert.throws(() => readFileSync(stage), { code: "ENOENT" });
});

test("Windows path aliases and long paths are visible on the local filesystem", (t) => {
  assert.equal(process.platform, "win32");
  const root = makeScratch(t);
  const exact = join(root, "Report.txt");
  const dotted = join(root, "Report.txt.");
  writeFileSync(exact, "primary", { flag: "wx" });
  assert.equal(readFileSync(join(root, "report.txt"), "utf8"), "primary");
  assert.throws(() => writeFileSync(join(root, "report.txt"), "collision", { flag: "wx" }),
    { code: "EEXIST" });
  assert.throws(() => readFileSync(dotted), { code: "ENOENT" });
  writeFileSync(dotted, "distinct trailing dot", { flag: "wx" });
  assert.equal(readFileSync(dotted, "utf8"), "distinct trailing dot");
  const stream = join(root, "Report.txt:synthetic");
  writeFileSync(stream, "alternate");
  assert.equal(readFileSync(stream, "utf8"), "alternate");
  assert.equal(readFileSync(exact, "utf8"), "primary");

  const composedName = "café.txt";
  const decomposedName = composedName.normalize("NFD");
  assert.notEqual(composedName, decomposedName);
  writeFileSync(join(root, composedName), "composed", { flag: "wx" });
  writeFileSync(join(root, decomposedName), "decomposed", { flag: "wx" });
  assert.equal(readFileSync(join(root, composedName), "utf8"), "composed");
  assert.equal(readFileSync(join(root, decomposedName), "utf8"), "decomposed");

  const deep = join(root, ...Array(4).fill("합성 폴더" + "x".repeat(65)));
  const longFile = join(deep, "최종 판본.txt");
  assert.ok(longFile.length > 260);
  mkdirSync(deep, { recursive: true });
  writeFileSync(longFile, "long path", { flag: "wx" });
  assert.equal(readFileSync(longFile, "utf8"), "long path");
});
