import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test("macOS local SQLite WAL and a Unicode artifact path survive close and reopen", () => {
  assert.equal(process.platform, "darwin");
  const root = mkdtempSync(join(tmpdir(), "agent-one-storage-"));
  const filename = "합성 판본 café.txt";
  const file = join(root, filename);
  const content = "synthetic v1\n";
  const expectedHash = createHash("sha256").update(content).digest("hex");
  writeFileSync(file, content, { flag: "wx", mode: 0o600 });
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const path = join(root, "ledger.sqlite");
  const writer = new DatabaseSync(path);
  try {
    assert.equal(writer.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal");
    writer.exec("CREATE TABLE artifacts (name TEXT NOT NULL, sha256 TEXT NOT NULL)");
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("INSERT INTO artifacts VALUES (?, ?)").run(filename, expectedHash);
    writer.exec("COMMIT");
  } finally {
    writer.close();
  }

  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    const artifact = reader.prepare("SELECT name, sha256 FROM artifacts").get();
    assert.equal(artifact.name, filename);
    assert.equal(artifact.sha256, expectedHash);
    assert.equal(createHash("sha256").update(readFileSync(join(root, artifact.name))).digest("hex"), artifact.sha256);
  } finally {
    reader.close();
  }
});
