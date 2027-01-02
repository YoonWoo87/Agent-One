// 바뀐 파일과 관련된 시험만 고르고, 바탕 파일이 바뀌면 전체를 고르는지 확인한다.
import test from "node:test";
import assert from "node:assert/strict";
import { relatedTests } from "../../release/related-tests.mjs";

const files = new Map(Object.entries({
  "packages/a.mjs": "", "packages/b.mjs": 'import { a } from "./a.mjs";', "packages/c.mjs": "", "profiles/SOUL.md": "", "README.md": "",
  "tests/b.test.mjs": 'import { b } from "../packages/b.mjs";', "tests/c.test.mjs": 'const c = await import("../packages/c.mjs");',
  "tests/soul.test.mts": 'readFileSync("profiles/SOUL.md")',
}));

test("only tests that use or read a changed file are picked", () => {
  assert.deepEqual(relatedTests(["packages/a.mjs"], files), ["tests/b.test.mjs"]);
  assert.deepEqual(relatedTests(["packages/c.mjs", "profiles/SOUL.md"], files), ["tests/c.test.mjs", "tests/soul.test.mts"]);
  assert.deepEqual(relatedTests(["tests/b.test.mjs", "tests/gone.test.mjs"], files), ["tests/b.test.mjs"]);
  assert.deepEqual(relatedTests(["README.md", "changes/c.mjs"], files), []);
});

test("a change to the check itself asks for everything", () => {
  assert.equal(relatedTests([".github/workflows/verify.yml", "packages/a.mjs"], files), undefined);
});
