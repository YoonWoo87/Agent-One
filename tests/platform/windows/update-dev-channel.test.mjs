// Windows 업데이트 도구의 dev 채널이 Windows 빌드가 통과한 최신 dev 푸시의 CI 산출물만 고르고 기록과 대조하는지, 실제 스크립트의 해당 구간을 꺼내 시험한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const repo = join(import.meta.dirname, "..", "..", "..");
const updater = join(repo, "platform", "windows", "updater", "Update-AgentOne.ps1");
const pwsh = (() => { try { execFileSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }); return "pwsh"; } catch { return null; } })();
const NEW = "a".repeat(40), BROKEN = "b".repeat(40), CURRENT = "c".repeat(40);

// gh 대신 쓰는 PowerShell 스크립트. 실행 목록, 실행별 Windows 작업 결과, dev 이력 확인, 산출물 내려받기를 흉내 낸다.
const fakeGh = String.raw`
$joined = $args -join ' '
# drops.txt에 적힌 횟수만큼 연결 실패를 흉내 낸다.
$drops = Join-Path (Split-Path -Parent $env:FAKE_GH_FIXTURE) 'drops.txt'
if (Test-Path -LiteralPath $drops) { $left = [int](Get-Content -LiteralPath $drops -Raw); if ($left -gt 0) { Set-Content -LiteralPath $drops -Value ($left - 1); exit 1 } }
$fixture = Get-Content -LiteralPath $env:FAKE_GH_FIXTURE -Raw | ConvertFrom-Json
Add-Content -LiteralPath $env:FAKE_GH_LOG -Value $joined
if ($args[0] -eq 'run' -and $args[1] -eq 'list') { $fixture.runs | ConvertTo-Json -Compress -AsArray; exit 0 }
if ($args[0] -eq 'api' -and $args[1] -match '/actions/runs/(\d+)/jobs') { $fixture.jobs.($Matches[1]); exit 0 }
if ($args[0] -eq 'api' -and $args[1] -match '/compare/') { $fixture.placement; exit 0 }
if ($args[0] -eq 'run' -and $args[1] -eq 'download') {
  $dir = $args[[array]::IndexOf($args, '--dir') + 1]
  Copy-Item -Path (Join-Path $env:FAKE_GH_ARTIFACT '*') -Destination $dir
  exit 0
}
exit 1
`;

const harness = String.raw`
param([string]$Updater, [string]$Root, [string]$Gh, [string]$InstalledCommit)
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Updater, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "parse: $($errors[0].Message)" }
$branch = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.IfStatementAst] -and $n.Clauses[0].Item1.Extent.Text -ceq '$devChannel' }, $true)
if (!$branch) { throw 'updater structure changed' }
$repo = 'YoonWoo87/Agent-One'
$settings = [pscustomobject]@{ gh = $Gh }
$current = [pscustomobject]@{ commit = $InstalledCommit }
$attemptPath = Join-Path $Root 'last-attempt.json'
$devPendingPath = Join-Path $Root 'dev-pending.json'
function Write-Json([string]$path, $data) { $data | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $path -Encoding utf8 }
function Write-Result([string]$status, [hashtable]$details) { $script:result = $status }
function Get-AgentOneProcesses { @() }
function Start-Sleep {}
. ([scriptblock]::Create($ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-GhRead' }, $true).Extent.Text))
$script:result = $null
# 꺼낸 구간에서는 $PSScriptRoot가 비므로 업데이트 폴더 자리를 시험 폴더로 바꾼다.
$body = $branch.Clauses[0].Item2.Extent.Text.Trim().Replace('$PSScriptRoot', '$Root')
. ([scriptblock]::Create($body.Substring(1, $body.Length - 2)))
[pscustomobject]@{ result = $script:result; tag = $tag; commit = $commit; archive = $archive } | ConvertTo-Json -Compress
`;

function setup(dir, { placement = "ahead", record } = {}) {
  const artifact = join(dir, "artifact");
  mkdirSync(artifact);
  const zip = Buffer.from("dev package");
  writeFileSync(join(artifact, `Agent-One-windows-x64-${NEW.slice(0, 7)}.zip`), zip);
  writeFileSync(join(artifact, "windows-core.json"), JSON.stringify(record ?? { commit: NEW, sha256: createHash("sha256").update(zip).digest("hex") }));
  // 가장 최근 실행(9)은 Windows 빌드가 실패해 건너뛰고, 그다음(8)을 고른다. Windows 작업이 아직 도는 실행(10)도 건너뛴다.
  // 8은 Windows 작업만 끝났고 Mac 작업을 기다리느라 실행 전체는 끝나지 않았다.
  writeFileSync(join(dir, "fixture.json"), JSON.stringify({
    runs: [{ databaseId: 10, headSha: "d".repeat(40), status: "in_progress" }, { databaseId: 9, headSha: BROKEN, status: "completed" }, { databaseId: 8, headSha: NEW, status: "queued" }],
    jobs: { 10: "", 9: "failure", 8: "success" }, placement,
  }));
  writeFileSync(join(dir, "gh.ps1"), fakeGh);
  writeFileSync(join(dir, "harness.ps1"), harness);
  mkdirSync(join(dir, "root"));
}

function run(dir, current = CURRENT) {
  const env = { ...process.env, FAKE_GH_FIXTURE: join(dir, "fixture.json"), FAKE_GH_LOG: join(dir, "gh.log"), FAKE_GH_ARTIFACT: join(dir, "artifact") };
  const out = execFileSync(pwsh, ["-NoProfile", "-NonInteractive", "-File", join(dir, "harness.ps1"), "-Updater", updater, "-Root", join(dir, "root"), "-Gh", join(dir, "gh.ps1"), "-InstalledCommit", current],
    { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(out.trim().split(/\r?\n/u).at(-1));
}

test("the dev channel installs the newest dev push whose Windows build passed, checked against its build record", { skip: !pwsh }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "update-dev-"));
  setup(dir.path);
  const picked = run(dir.path);
  assert.equal(picked.result, null);
  assert.equal(picked.commit, NEW);
  assert.equal(picked.tag, `dev-${NEW.slice(0, 7)}`);
  assert.match(picked.archive, /Agent-One-windows-x64-aaaaaaa\.zip$/u);
  const log = readFileSync(join(dir.path, "gh.log"), "utf8");
  assert.match(log, /run list --repo YoonWoo87\/Agent-One --workflow release-assets\.yml --branch dev --event push/u);
  assert.match(log, /run download 8 .*--name agent-one-windows-a{40}/u);
  // 연결이 두 번 끊겨도 같은 확인 안에서 다시 시도한다. 세 번 모두 실패하면 이번 확인은 실패로 끝난다.
  writeFileSync(join(dir.path, "drops.txt"), "2");
  assert.equal(run(dir.path).commit, NEW);
  writeFileSync(join(dir.path, "drops.txt"), "3");
  assert.throws(() => run(dir.path), /Dev build listing failed/u);
  // 이미 그 커밋이 설치돼 있으면 아무것도 받지 않는다.
  assert.equal(run(dir.path, NEW).result, "dev_current");
});

test("the dev channel refuses a build that is not on dev or does not match its build record", { skip: !pwsh }, () => {
  using outside = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "update-dev-"));
  setup(outside.path, { placement: "diverged" });
  assert.throws(() => run(outside.path), /not on the dev branch/u);
  using altered = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "update-dev-"));
  setup(altered.path, { record: { commit: NEW, sha256: "0".repeat(64) } });
  assert.throws(() => run(altered.path), /differs from its build record/u);
});

// 일하는 봇이 있을 때의 판단 구간만 꺼내, 비우기를 부르지 않고 바로 설치로 넘어가는지 본다.
const gateHarness = String.raw`
param([string]$Updater, [string]$Node, [string]$Module, [string]$Private, [string]$Channel)
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Updater, [ref]$tokens, [ref]$errors)
$busy = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-NasBusy' }, $true)
$gate = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.IfStatementAst] -and $n.Clauses[0].Item1.Extent.Text -ceq '!$StageOnly -and (Test-InUse)' }, $true)
if (!$busy -or !$gate) { throw 'updater structure changed' }
. ([scriptblock]::Create($busy.Extent.Text))
function Test-InUse { $true }
function Invoke-UpdateDrain { $script:drained = $true; $false }
function Write-Result([string]$status, [hashtable]$details) { $script:result = $status }
$settings = [pscustomobject]@{ node = $Node; privateConfig = (Join-Path $Private 'config.json') }
$current = [pscustomobject]@{ commit = 'c' }; $pending = [pscustomobject]@{ since = 'now' }
$tag = 'dev-a'; $commit = 'a'; $StageOnly = $false; $devChannel = $Channel -ceq 'dev'
$script:drainModule = $Module; $script:drainReady = $false; $script:drained = $false; $script:result = $null
& ([scriptblock]::Create($gate.Extent.Text))
[pscustomobject]@{ result = $script:result; ready = $script:drainReady; drained = $script:drained } | ConvertTo-Json -Compress | Write-Host
`;

test("a dev build installs while bots work without stopping them, and waits only for a NAS deployment", { skip: !pwsh }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "update-dev-"));
  const script = join(dir.path, "gate.ps1");
  writeFileSync(script, gateHarness);
  const gate = (channel, module = join(repo, "packages", "runtime", "update-drain.mjs")) => JSON.parse(execFileSync(pwsh,
    ["-NoProfile", "-NonInteractive", "-File", script, "-Updater", updater, "-Node", process.execPath, "-Module", module, "-Private", dir.path, "-Channel", channel],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split(/\r?\n/u).at(-1));
  assert.deepEqual(gate("dev"), { result: null, ready: true, drained: false });
  // 정식판은 지금처럼 일하는 대화를 먼저 멈추게 한다.
  assert.deepEqual(gate("stable"), { result: null, ready: false, drained: true });
  const db = new DatabaseSync(join(dir.path, "runtime.sqlite"));
  db.exec("CREATE TABLE runtime_nas_request(last_state TEXT, updated_at INTEGER)");
  db.prepare("INSERT INTO runtime_nas_request VALUES('deploying',?)").run(Date.now());
  db.close();
  assert.deepEqual(gate("dev"), { result: "dev_held_for_nas", ready: false, drained: false });
  // NAS 확인 기능이 없는 예전 활성판에서는 조용할 때까지 기다린다.
  const old = join(dir.path, "old.mjs");
  writeFileSync(old, "process.exit(2);\n");
  assert.equal(gate("dev", old).result, "dev_held_for_nas");
});
