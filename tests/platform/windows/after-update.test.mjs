// 업데이트 뒤 단계가 판본의 업데이트 스크립트로 바꾸고, 로컬에만 있는 스크립트를 기록하며, 팀 구간을 맞추는지 확인한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repo = join(import.meta.dirname, "..", "..", "..");
const windows = process.platform === "win32";

test("After-Update installs the release's updater, reports local-only scripts and syncs the team block", { skip: !windows }, () => {
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "after-update-"));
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
  writeFileSync(join(updater, "settings.json"), JSON.stringify({ installRoot: install, node: process.execPath, privateConfig: join(dir.path, "config", "config.json") }));
  writeFileSync(join(updater, "Update-AgentOne.ps1"), "# 이 PC에서 고친 옛 판\n");
  writeFileSync(join(updater, "Sync-AgentOneTeam.ps1"), "# 판본에 없는 로컬 스크립트\n");
  writeFileSync(join(bot, "SOUL.md"), "# 내 봇\n\nAgent-One 역할 ID: software_pm\n");

  // The scheduled task runs Windows PowerShell 5.1, which needs a BOM to read the Korean pattern.
  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const run = () => execFileSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(release, "platform", "windows", "updater", "After-Update.ps1"),
    "-UpdaterRoot", updater], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath")), USERPROFILE: home }, encoding: "utf8" });
  run();
  const read = name => JSON.parse(readFileSync(join(updater, name), "utf8").replace(/^﻿/u, ""));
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
  // A rolled-back release keeps the current scripts, because it may carry older trust keys.
  writeFileSync(join(updater, "last-applied.json"), JSON.stringify({ tag: "agent-one-windows-x64-v9.9.9", commit: "e".repeat(40) }));
  writeFileSync(join(updater, "Update-AgentOne.ps1"), "# 현재 판\n");
  run();
  assert.equal(readFileSync(join(updater, "Update-AgentOne.ps1"), "utf8"), "# 현재 판\n");
  assert.ok(read("drift-result.json").skipped);
});
