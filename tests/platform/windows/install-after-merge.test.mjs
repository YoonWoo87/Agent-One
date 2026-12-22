// dev에 병합한 직후 업데이트 작업을 시작하는지, 설치 스크립트가 Orca 조회 실패만 다시 시도하는지, 예약 작업의 낮은 기본 우선순위만 올리는지 실제 스크립트의 해당 구간을 꺼내 시험한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const windows = join(import.meta.dirname, "..", "..", "..", "platform", "windows");
const pwsh = (() => { try { execFileSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }); return "pwsh"; } catch { return null; } })();
const harness = String.raw`
param([string]$Script, [string]$Case, [string]$Text)
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Script, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "parse: $($errors[0].Message)" }
function Start-Sleep {}
$script:count = 0
if ($Case -in 'dev', 'stable') {
  function Start-ScheduledTask { $script:count++ }
  function Set-Content {}
  function Join-Path {}
  $settings = [pscustomobject]@{ channel = $Case }; $output = $Text
  $part = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.IfStatementAst] -and $n.Extent.Text -match 'Start-ScheduledTask' }, $true)
} elseif ($Case -eq 'priority') {
  function Set-ScheduledTask { $script:count++ }
  $part = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Set-NormalPriority' }, $true)
} else {
  # 처음 두 번은 실패하고 세 번째에 답하는 Orca.
  function Fake-Orca { $script:count++; if ($script:count -lt 3) { $global:LASTEXITCODE = 1; '{"ok":false,"error":{"message":"timed out"}}' } else { $global:LASTEXITCODE = 0; '{"ok":true,"result":{"own":[]}}' } }
  $OrcaPath = 'Fake-Orca'
  $part = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-Orca' }, $true)
}
if (!$part) { throw 'script structure changed' }
. ([scriptblock]::Create($part.Extent.Text))
$message = ''
if ($Case -eq 'priority') { $task = [pscustomobject]@{ TaskName = 'x'; TaskPath = '\\'; Settings = [pscustomobject]@{ Priority = [int]$Text } }; Set-NormalPriority $task; $message = "$($task.Settings.Priority)" }
if ($Case -eq 'read') { $null = Invoke-Orca @('bot', 'tools', '--bot', 'x') }
if ($Case -eq 'write') { try { $null = Invoke-Orca @('bot', 'tools', 'add', 'x') } catch { $message = $_.Exception.Message } }
[pscustomobject]@{ count = $script:count; message = $message } | ConvertTo-Json -Compress
`;

function run(dir, script, name, text = "") {
  const file = join(dir, "harness.ps1");
  writeFileSync(file, harness);
  return JSON.parse(execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-File", file, "-Script", join(windows, script), "-Case", name, "-Text", text], { encoding: "utf8" }).trim().split(/\r?\n/u).at(-1));
}

test("the update task starts right after a dev merge, only on the dev channel", { skip: !pwsh }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "install-after-merge-"));
  const starter = join("updater", "Start-AgentOne-Autopilot.ps1");
  const merged = JSON.stringify({ paused: null, actions: [{ type: "comment", target: 1, ok: true }, { type: "merge", target: 1, ok: true }] });
  assert.equal(run(dir.path, starter, "dev", merged).count, 1);
  assert.equal(run(dir.path, starter, "stable", merged).count, 0);
  assert.equal(run(dir.path, starter, "dev", JSON.stringify({ actions: [{ type: "merge", target: 1, error: "conflict" }] })).count, 0);
});

test("setup retries a failed Orca read but never a change, and says why it failed", { skip: !pwsh }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "install-after-merge-"));
  assert.equal(run(dir.path, "setup.ps1", "read").count, 3);
  assert.deepEqual(run(dir.path, "setup.ps1", "write"), { count: 1, message: "Orca rejected a local setup operation (bot tools): timed out" });
});

test("only a scheduled task left at the low default priority is raised to normal", { skip: !pwsh }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "install-after-merge-"));
  const script = join("updater", "After-Update.ps1");
  assert.deepEqual(run(dir.path, script, "priority", "7"), { count: 1, message: "4" });
  assert.deepEqual(run(dir.path, script, "priority", "8"), { count: 0, message: "8" });
});

test("a merge during an update run is installed by one more pass, not by the next schedule", { skip: !pwsh }, () => {
  for (const [merges, passes] of [[1, 2], [0, 1]]) {
    using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "install-after-merge-"));
    const source = readFileSync(join(windows, "updater", "Update-AgentOne-Auto.ps1"), "utf8");
    const real = /& "\$env:SystemRoot[^\n]+/u;
    assert.match(source, real);
    // 설치 대신 실행 횟수를 적고, 첫 실행 도중에 병합 표시가 생긴 것처럼 만든다.
    const script = join(dir.path, "auto.ps1");
    writeFileSync(script, source.replace(real, () => `Add-Content (Join-Path $PSScriptRoot 'passes') x; if (${merges} -and (Get-Content (Join-Path $PSScriptRoot 'passes')).Count -eq 1) { Start-Sleep -Milliseconds 50; Set-Content (Join-Path $PSScriptRoot 'dev-merged') x }; $global:LASTEXITCODE = 0`));
    writeFileSync(join(dir.path, "settings.json"), JSON.stringify({ installRoot: dir.path }));
    writeFileSync(join(dir.path, "installation.json"), JSON.stringify({ active: "a".repeat(64) }));
    execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-File", script]);
    assert.equal(readFileSync(join(dir.path, "passes"), "utf8").trim().split(/\r?\n/u).length, passes);
  }
});
