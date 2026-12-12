// Windows 업데이트 도구가 설치해도 되는 때가 된 뒤 설치 전에 실패해도 멈춘 대화를 풀어 주는지, 실제 스크립트의 해당 구간을 꺼내 시험한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repo = join(import.meta.dirname, "..", "..", "..");
const updater = join(repo, "platform", "windows", "updater", "Update-AgentOne.ps1");
const windows = process.platform === "win32";

// 스크립트를 통째로 돌리면 서명된 릴리스와 Orca가 필요하므로, 파서로 Complete-UpdateDrain 함수와 바깥 try의 finally 구간만 꺼내 실행한다.
const harness = String.raw`
param([string]$Updater, [string]$Node, [string]$Module, [string]$Case)
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Updater, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "parse: $($errors[0].Message)" }
$function = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Complete-UpdateDrain' }, $true)
$outer = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.TryStatementAst] -and $n.Finally }, $true))[-1]
if (!$function -or !$outer) { throw 'updater structure changed' }
. ([scriptblock]::Create($function.Extent.Text))
$settings = [pscustomobject]@{ node = $Node; orca = 'orca'; privateConfig = (Join-Path $PSScriptRoot 'private\config.json') }
$lock = [pscustomobject]@{}
$lock | Add-Member -MemberType ScriptMethod -Name Dispose -Value {}
$script:drainModule = $Module
$script:drainFinished = $false
$script:installCleared = $Case -ne 'before_gate'
if ($Case -eq 'installed') { Complete-UpdateDrain 'installed' }
& ([scriptblock]::Create($outer.Finally.Extent.Text.Trim().TrimStart('{').TrimEnd('}')))
`;

test("the updater's final step resumes stopped bots after a failure before the install attempt, but not twice or before the gate", { skip: !windows }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "update-drain-release-"));
  const log = join(dir.path, "finish.log"), module = join(dir.path, "fake-drain.mjs"), script = join(dir.path, "harness.ps1");
  writeFileSync(module, `import {appendFileSync} from "node:fs"; appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ").replace(/^.*?(installed|failed)$/u, "$1") + "\\n");\n`);
  writeFileSync(script, harness);
  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const run = name => {
    writeFileSync(log, "");
    execFileSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Updater", updater, "-Node", process.execPath, "-Module", module, "-Case", name], { encoding: "utf8" });
    return readFileSync(log, "utf8").split("\n").filter(Boolean);
  };
  // 포인터가 바뀌었거나 압축 해제·매니페스트 확인·백업에서 실패해도, 이미 풀지 않았다면 실패로 풀어 준다.
  assert.deepEqual(run("failed_after_gate"), ["failed"]);
  // 설치가 끝나 이미 풀었으면 같은 대화에 두 번 알리지 않는다.
  assert.deepEqual(run("installed"), ["installed"]);
  // 설치해도 되는 때가 되기 전(비우는 중, 서명 확인 실패 등)에는 멈춘 대화를 풀지 않는다.
  assert.deepEqual(run("before_gate"), []);
});
