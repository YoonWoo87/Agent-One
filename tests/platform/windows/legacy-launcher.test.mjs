// setup.ps1이 저장소 밖 예전 도구 실행기를 공백 있는 경로와 따옴표 경로까지 알아보는지 확인한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repo = join(import.meta.dirname, "..", "..", "..");
const windows = process.platform === "win32";
const pwsh = windows ? (() => { try { return execFileSync("where.exe", ["pwsh.exe"], { encoding: "utf8" }).split(/\r?\n/u)[0]; } catch { return ""; } })() : "";

const launcher = "agent-one-launchers/operate.cjs";
const cases = [
  ["a node path without spaces", `C:/nodejs/node.exe C:/Users/owner/.orca/${launcher} producer`, "producer", false, true],
  ["a Program Files node path", `C:/Program Files/nodejs/node.exe C:/Users/owner/.orca/${launcher} producer`, "producer", false, true],
  ["backslash paths with spaces in both", `C:\\Program Files\\nodejs\\node.exe C:\\Users\\Jane Doe\\.orca\\agent-one-launchers\\operate.cjs evaluator`, "evaluator", false, true],
  ["double-quoted paths", `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Jane Doe\\.orca\\agent-one-launchers\\operate.cjs" producer`, "producer", false, true],
  ["single-quoted paths", `'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\owner\\.orca\\agent-one-launchers\\operate.cjs' librarian`, "librarian", false, true],
  ["another mode", `C:/Program Files/nodejs/node.exe C:/Users/owner/.orca/${launcher} evaluator`, "producer", false, false],
  ["another script", "C:/Program Files/nodejs/node.exe C:/Users/owner/evil.cjs producer", "producer", false, false],
  ["another launcher folder", "C:/Program Files/nodejs/node.exe C:/Users/owner/.orca/other-launchers/operate.cjs producer", "producer", false, false],
  ["another executable", `C:/Program Files/nodejs/nodemon.exe C:/Users/owner/.orca/${launcher} producer`, "producer", false, false],
  ["the installed binding", '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -File "C:\\x\\start-mcp.ps1" -Mode producer', "producer", false, false],
  ["a remote tool", `C:/nodejs/node.exe C:/Users/owner/.orca/${launcher} producer`, "producer", true, false],
];

test("the legacy launcher is recognised with spaces and quotes in its paths", { skip: !windows || !pwsh }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "legacy-launcher-"));
  const input = join(dir.path, "cases.json"), script = join(dir.path, "run.ps1");
  writeFileSync(input, JSON.stringify(cases.map(([, detail, mode, remote]) => ({ detail, mode, remote }))));
  writeFileSync(script, `param($Setup,$Cases)
$ast=[Management.Automation.Language.Parser]::ParseInput([IO.File]::ReadAllText($Setup),[ref]$null,[ref]$null)
$fn=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-LegacyLauncher'},$true)
. ([scriptblock]::Create($fn.Extent.Text))
$results=foreach($case in (Get-Content -LiteralPath $Cases -Raw | ConvertFrom-Json)){
    [bool](Test-LegacyLauncher ([pscustomobject]@{detail=$case.detail;remote=$case.remote}) $case.mode)
}
ConvertTo-Json -InputObject @($results) -Compress
`);
  const results = JSON.parse(execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-File", script, join(repo, "platform", "windows", "setup.ps1"), input], { encoding: "utf8" }));
  assert.deepEqual(results, cases.map(([, , , , expected]) => expected), cases.map(([name]) => name).join(", "));
});
