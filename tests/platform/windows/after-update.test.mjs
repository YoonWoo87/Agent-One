// 업데이트 뒤 단계가 판본의 업데이트 스크립트로 바꾸고, 로컬에만 있는 스크립트를 기록하며, 팀 구간을 맞추는지 확인한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repo = join(import.meta.dirname, "..", "..", "..");
const windows = process.platform === "win32";

// 업데이트 뒤 단계가 돌 수 있는 최소 설치 모양을 만든다.
function fixture(dir) {
  const active = "c".repeat(64), install = join(dir.path, "install"), release = join(install, "releases", active);
  const updater = join(dir.path, "Updater"), home = join(dir.path, "profile"), bot = join(home, ".orca", "bots", "bot");
  for (const folder of [updater, bot, join(release, "platform", "windows", "updater"), join(release, "packages", "profile-binding"),
    join(release, "profiles", "roles", "software_pm")]) mkdirSync(folder, { recursive: true });
  for (const name of ["After-Update.ps1", "Update-AgentOne.ps1", "Update-AgentOne-Auto.ps1"])
    copyFileSync(join(repo, "platform", "windows", "updater", name), join(release, "platform", "windows", "updater", name));
  for (const name of ["team-sync.mts", "team-agents.mts", "skill-sync.mts"])
    copyFileSync(join(repo, "packages", "profile-binding", name), join(release, "packages", "profile-binding", name));
  writeFileSync(join(release, "profiles", "roles", "software_pm", "SOUL.template.md"), "# PM\n\n## 인계 카드\n\n카드를 쓴다.\n");
  writeFileSync(join(install, "installation.json"), JSON.stringify({ active }));
  writeFileSync(join(release, "windows-release.json"), JSON.stringify({ handoff: { coreCommit: "d".repeat(40) } }));
  writeFileSync(join(updater, "last-applied.json"), JSON.stringify({ tag: "agent-one-windows-x64-v9.9.9", commit: "d".repeat(40) }));
  writeFileSync(join(updater, "settings.json"), JSON.stringify({ installRoot: install, node: process.execPath, orca: join(dir.path, "orca.cmd"), privateConfig: join(dir.path, "config", "config.json") }));
  writeFileSync(join(bot, "SOUL.md"), "# 내 봇\n\nAgent-One 역할 ID: software_pm\n");
  return { active, install, release, updater, home, bot };
}
// The scheduled task runs Windows PowerShell 5.1, which needs a BOM to read the Korean pattern.
const shell = windows ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "";
const runAfterUpdate = ({ release, updater, home }, extra = {}) => execFileSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(release, "platform", "windows", "updater", "After-Update.ps1"),
  "-UpdaterRoot", updater], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath")), USERPROFILE: home, ...extra }, encoding: "utf8", stdio: "pipe" });
const readReceipt = ({ updater }, name) => JSON.parse(readFileSync(join(updater, name), "utf8").replace(/^﻿/u, ""));

test("After-Update installs the release's updater, reports local-only scripts and syncs the team block", { skip: !windows }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "after-update-"));
  const setup = fixture(dir);
  const { active, release, updater, bot } = setup;
  writeFileSync(join(updater, "Update-AgentOne.ps1"), "# 이 PC에서 고친 옛 판\n");
  writeFileSync(join(updater, "Sync-AgentOneTeam.ps1"), "# 판본에 없는 로컬 스크립트\n");
  const run = () => runAfterUpdate(setup);
  run();
  const read = name => readReceipt(setup, name);
  assert.deepEqual(readFileSync(join(updater, "Update-AgentOne.ps1")), readFileSync(join(release, "platform", "windows", "updater", "Update-AgentOne.ps1")));
  const drift = read("drift-result.json");
  assert.deepEqual([drift.replaced].flat().sort(), ["Update-AgentOne-Auto.ps1", "Update-AgentOne.ps1"]);
  assert.deepEqual([drift.localOnly].flat(), ["Sync-AgentOneTeam.ps1"]);
  assert.equal(read("team-result.json").active, active);
  assert.match(readFileSync(join(bot, "SOUL.md"), "utf8"), /^# 내 봇\n\nAgent-One 역할 ID: software_pm\n\n<!-- Agent-One team role software_pm [a-f0-9]{64} -->\n[\s\S]*## 인계 카드/u);
  assert.ok(readFileSync(join(bot, ".claude", "agents", "dev-builder.md"), "utf8").includes("dev-builder"));
  // 판본에 브리핑 도구가 없거나 비서 봇이 없으면 브리핑을 건너뛰고 이유를 남긴다.
  assert.deepEqual([read("briefing-result.json").state, read("briefing-result.json").reason], ["skipped", "release has no briefing"]);

  mkdirSync(join(release, "packages", "runtime"));
  copyFileSync(join(repo, "packages", "runtime", "update-briefing.mjs"), join(release, "packages", "runtime", "update-briefing.mjs"));
  run();
  assert.deepEqual([read("drift-result.json").replaced].flat(), []);
  assert.equal(read("briefing-result.json").reason, "secretary bot is not found");
  // 비서 봇이 없으면 Item 점검도 돌지 않고 결과 파일도 남기지 않는다.
  copyFileSync(join(repo, "packages", "runtime", "item-health.mjs"), join(release, "packages", "runtime", "item-health.mjs"));
  run();
  assert.equal(existsSync(join(updater, "item-health-result.json")), false);
  // A rolled-back release keeps the current scripts, because it may carry older trust keys.
  writeFileSync(join(updater, "last-applied.json"), JSON.stringify({ tag: "agent-one-windows-x64-v9.9.9", commit: "e".repeat(40) }));
  writeFileSync(join(updater, "Update-AgentOne.ps1"), "# 현재 판\n");
  run();
  assert.equal(readFileSync(join(updater, "Update-AgentOne.ps1"), "utf8"), "# 현재 판\n");
  assert.ok(read("drift-result.json").skipped);
  // dev 채널이 설치한 판본이면 그 판본의 스크립트로 바꾼다. 채널을 끄면 바꾸지 않는다.
  writeFileSync(join(updater, "dev-applied.json"), JSON.stringify({ tag: "dev-ddddddd", commit: "d".repeat(40) }));
  run();
  assert.ok(read("drift-result.json").skipped);
  const settings = JSON.parse(readFileSync(join(updater, "settings.json"), "utf8"));
  writeFileSync(join(updater, "settings.json"), JSON.stringify({ ...settings, channel: "dev" }));
  run();
  assert.deepEqual([read("drift-result.json").replaced].flat(), ["Update-AgentOne.ps1"]);
});

test("After-Update does not record a reconcile with pending skills as done and retries it on the next run", { skip: !windows }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "after-update-"));
  const setup = fixture(dir);
  const { active, updater } = setup;
  // 관리자 폴더의 설치 스크립트 자리에 시험용 스크립트를 둔다. 상태는 mode.txt가 정하고 실행 횟수는 calls.txt에 쌓인다.
  const managers = join(dir.path, "Distribution", "managers", active);
  mkdirSync(managers, { recursive: true });
  writeFileSync(join(managers, "stage-skills.mjs"), "// 시험용\n");
  writeFileSync(join(managers, "setup.ps1"), `param($Root,$ConfigPath,$NodePath,$OrcaPath,$Manager,[switch]$Reconcile)
Add-Content -LiteralPath (Join-Path $PSScriptRoot 'calls.txt') -Value 'run'
$mode=(Get-Content -LiteralPath (Join-Path $PSScriptRoot 'mode.txt') -Raw).Trim()
$names=if($mode -eq 'skills_pending'){'"tdd"'}else{''}
Write-Output ('{"status":"'+$mode+'","roles":[{"role":"software_pm","unavailableSkills":['+$names+']}],"kept":[]}')
`);
  // After-Update는 PATH의 pwsh.exe를 쓴다. 이 PC의 Windows PowerShell 5.1을 같은 이름으로 복사해 둔다.
  const bin = join(dir.path, "bin");
  mkdirSync(bin);
  copyFileSync(shell, join(bin, "pwsh.exe"));
  const extra = { PATH: bin + ";" + process.env.PATH };
  const calls = () => (existsSync(join(managers, "calls.txt")) ? readFileSync(join(managers, "calls.txt"), "utf8").trim().split(/\r?\n/u).length : 0);
  const result = () => readReceipt(setup, "setup-result.json");

  writeFileSync(join(managers, "mode.txt"), "skills_pending");
  assert.throws(() => runAfterUpdate(setup, extra), /skills/iu);
  assert.deepEqual([result().state, calls()], ["skills_pending", 1]);
  // 아직 받지 못했으면 다음 실행에서 다시 한다.
  assert.throws(() => runAfterUpdate(setup, extra), /skills/iu);
  assert.deepEqual([result().state, calls()], ["skills_pending", 2]);
  // 실패하면 이유를 남기고 다음 실행에서 다시 한다.
  const script = readFileSync(join(managers, "setup.ps1"), "utf8");
  writeFileSync(join(managers, "setup.ps1"), "[Console]::Error.WriteLine('Orca rejected a local setup operation'); exit 1\n");
  assert.throws(() => runAfterUpdate(setup, extra), /Setup reconcile failed/u);
  assert.equal(result().state, "failed");
  assert.match(result().reason, /Orca rejected a local setup operation/u);
  writeFileSync(join(managers, "setup.ps1"), script);
  // 받기가 되면 기록하고, 그 뒤 실행은 건너뛴다.
  writeFileSync(join(managers, "mode.txt"), "waiting_for_viewer_verification");
  runAfterUpdate(setup, extra);
  assert.deepEqual([result().state, calls()], ["reconciled", 3]);
  runAfterUpdate(setup, extra);
  assert.equal(calls(), 3);
});

test("After-Update reads a reconcile result with Korean text as UTF-8", { skip: !windows }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "after-update-"));
  const setup = fixture(dir);
  const managers = join(dir.path, "Distribution", "managers", setup.active);
  mkdirSync(managers, { recursive: true });
  writeFileSync(join(managers, "stage-skills.mjs"), "// 시험용\n");
  // 결과를 UTF-8 바이트로 직접 쓴다. 이 스크립트가 콘솔 출력 인코딩을 바꾸면 같은 콘솔을 쓰는 After-Update의 읽기 방식도 함께 바뀌어,
  // After-Update가 UTF-8로 읽도록 고치지 않은 판본도 통과한다. 한글은 코드로 만들어 스크립트 파일의 인코딩에 기대지 않는다.
  writeFileSync(join(managers, "setup.ps1"), `param($Root,$ConfigPath,$NodePath,$OrcaPath,$Manager,[switch]$Reconcile)
$kept=[string]::new([char[]]@(0xD55C,0xAE00,0x20,0xC5F0,0xACB0))
$bytes=[Text.UTF8Encoding]::new($false).GetBytes('{"status":"waiting_for_viewer_verification","roles":[],"kept":["'+$kept+'"]}'+[Environment]::NewLine)
$stdout=[Console]::OpenStandardOutput()
$stdout.Write($bytes,0,$bytes.Length)
$stdout.Flush()
`);
  const bin = join(dir.path, "bin");
  mkdirSync(bin);
  copyFileSync(shell, join(bin, "pwsh.exe"));
  runAfterUpdate(setup, { PATH: bin + ";" + process.env.PATH });
  const result = readReceipt(setup, "setup-result.json");
  assert.deepEqual([result.state, result.kept], ["reconciled", ["한글 연결"]]);
});
