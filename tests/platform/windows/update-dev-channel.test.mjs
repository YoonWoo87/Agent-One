// Windows 업데이트 도구의 dev 채널이 Windows 빌드가 통과한 최신 dev 푸시의 CI 산출물만 고르고 기록과 대조하는지, 실제 스크립트의 해당 구간을 꺼내 시험한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repo = join(import.meta.dirname, "..", "..", "..");
const updater = join(repo, "platform", "windows", "updater", "Update-AgentOne.ps1");
const pwsh = (() => { try { execFileSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }); return "pwsh"; } catch { return null; } })();
const NEW = "a".repeat(40), BROKEN = "b".repeat(40), CURRENT = "c".repeat(40);

// gh 대신 쓰는 PowerShell 스크립트. 실행 목록, 실행별 Windows 작업 결과, dev 이력 확인, 산출물 내려받기를 흉내 낸다.
const fakeGh = String.raw`
$joined = $args -join ' '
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
$devDrainAfter = [TimeSpan]::FromHours(2)
function Write-Json([string]$path, $data) { $data | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $path -Encoding utf8 }
function Write-Result([string]$status, [hashtable]$details) { $script:result = $status }
function Get-AgentOneProcesses { @() }
$script:result = $null
# 꺼낸 구간에서는 $PSScriptRoot가 비므로 업데이트 폴더 자리를 시험 폴더로 바꾼다.
$body = $branch.Clauses[0].Item2.Extent.Text.Trim().Replace('$PSScriptRoot', '$Root')
. ([scriptblock]::Create($body.Substring(1, $body.Length - 2)))
[pscustomobject]@{ result = $script:result; tag = $tag; commit = $commit; archive = $archive; overdue = $devOverdue } | ConvertTo-Json -Compress
`;

function setup(dir, { placement = "ahead", record } = {}) {
  const artifact = join(dir, "artifact");
  mkdirSync(artifact);
  const zip = Buffer.from("dev package");
  writeFileSync(join(artifact, `Agent-One-windows-x64-${NEW.slice(0, 7)}.zip`), zip);
  writeFileSync(join(artifact, "windows-core.json"), JSON.stringify(record ?? { commit: NEW, sha256: createHash("sha256").update(zip).digest("hex") }));
  // 가장 최근 실행(9)은 Windows 빌드가 실패해 건너뛰고, 그다음(8)을 고른다. 아직 도는 실행(10)도 건너뛴다.
  writeFileSync(join(dir, "fixture.json"), JSON.stringify({
    runs: [{ databaseId: 10, headSha: "d".repeat(40), status: "in_progress" }, { databaseId: 9, headSha: BROKEN, status: "completed" }, { databaseId: 8, headSha: NEW, status: "completed" }],
    jobs: { 9: "failure", 8: "success" }, placement,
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
  assert.equal(picked.overdue, false);
  const log = readFileSync(join(dir.path, "gh.log"), "utf8");
  assert.match(log, /run list --repo YoonWoo87\/Agent-One --workflow release-assets\.yml --branch dev --event push/u);
  assert.match(log, /run download 8 .*--name agent-one-windows-a{40}/u);
  assert.doesNotMatch(log, /runs\/10\/jobs/u);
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
