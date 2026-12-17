// 폴더 확인 캐시가 폴더를 지우고 정션으로 다시 만든 흐름의 재검사를 건너뛰지 않는지 확인한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repo = join(import.meta.dirname, "..", "..", "..");
const windows = process.platform === "win32";
// 설치와 운영은 Windows PowerShell 5.1로 돌므로 시험도 같은 셸을 쓴다.
const shell = windows ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "";

// 폴더를 확인한 뒤 지우고 같은 경로에 정션을 만들어 다시 확인한 결과를 돌려준다.
const script = `param([string]$ReleaseFiles,[string]$Root,[string]$Cache)
$ErrorActionPreference='Stop'
. $ReleaseFiles
if($Cache -eq 'on'){Enable-PlainTreeCache}
$stage=Join-Path $Root 'stage'
$outside=Join-Path $Root 'outside'
$null=New-Item -ItemType Directory -Path $outside
Confirm-PlainTree (Join-Path $stage 'sub') -Create
Remove-Item -LiteralPath (Join-Path $stage 'sub') -Recurse
$null=New-Item -ItemType Junction -Path (Join-Path $stage 'sub') -Target $outside
function Attempt([scriptblock]$Body){ try { & $Body; 'accepted' } catch { 'rejected' } }
[pscustomobject]@{
    confirm=Attempt { Confirm-PlainTree (Join-Path $stage 'sub') }
    resolve=Attempt { $null=Resolve-PackageFile $stage 'sub/file.txt' }
}|ConvertTo-Json -Compress`;

function swappedFolder(cache) {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "plain-tree-"));
  const file = join(dir.path, "swap.ps1");
  writeFileSync(file, `\uFEFF${script}`);
  const root = join(dir.path, "work");
  const output = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file,
    "-ReleaseFiles", join(repo, "platform", "windows", "release-files.ps1"), "-Root", root, "-Cache", cache], { encoding: "utf8", stdio: "pipe" });
  return JSON.parse(output.trim().split(/\r?\n/u).at(-1));
}

test("a confirmed folder that is deleted and recreated as a junction is rejected again by default", { skip: !windows }, () => {
  // 설치·준비·패키징 흐름이 쓰는 기본 상태다.
  assert.deepEqual(swappedFolder("off"), { confirm: "rejected", resolve: "rejected" });
});

test("the read-only Operate path may keep a confirmed folder for the rest of its short process", { skip: !windows }, () => {
  // Operate의 시작 시간을 줄이려고 Enable-PlainTreeCache로만 켠다.
  assert.deepEqual(swappedFolder("on"), { confirm: "accepted", resolve: "accepted" });
});
