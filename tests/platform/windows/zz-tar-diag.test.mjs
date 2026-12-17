// 임시 진단: CI의 Windows tar가 어떤 조건에서 죽는지 본다. 확인 뒤 지운다.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("tar diagnostics", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "ao-diag-"));
  const lines = [];
  const make = (cwdName, fileName) => {
    const dir = join(root, cwdName); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, fileName), "x"); return dir;
  };
  const tryTar = (label, cwd, mode) => {
    let result;
    try {
      if (mode === "fd") { const fd = openSync(join(root, "o.tgz"), "w"); try { execFileSync("tar", ["-czf", "-", "."], { cwd, stdio: ["ignore", fd, "pipe"] }); } finally { closeSync(fd); } }
      else execFileSync("tar", ["-czf", "-", "."], { cwd, stdio: ["ignore", "pipe", "pipe"] });
      result = "ok";
    } catch (error) { result = `FAIL status=${error.status} stderr=${String(error.stderr).slice(0, 120)}`; }
    lines.push(`${label} [${mode}] ${result}`);
  };
  lines.push("version: " + execFileSync("tar", ["--version"], { encoding: "utf8" }).trim());
  lines.push("acp: " + execFileSync("cmd.exe", ["/d", "/c", "chcp"], { encoding: "utf8" }).trim());
  const cases = [["ascii cwd, ascii file", make("plain", "a.txt")], ["ascii cwd, korean file", make("plain2", "결과.log")],
    ["korean cwd, ascii file", make("프로젝트", "a.txt")], ["korean cwd, korean file", make("프로젝트2", "결과.log")],
    ["thai cwd, ascii file", make("ผลลัพธ์", "a.txt")], ["thai cwd, thai file", make("ผลลัพธ์2", "ผล.log")]];
  for (const [label, dir] of cases) for (const mode of ["fd", "pipe"]) tryTar(label, dir, mode);
  rmSync(root, { recursive: true, force: true });
  assert.fail("\n" + lines.join("\n"));
});
