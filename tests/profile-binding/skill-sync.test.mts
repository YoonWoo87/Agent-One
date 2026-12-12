// 업데이트 때 새 판본이 역할에 더한 스킬만 설치된 봇과 개인 설정에 들어가는지 확인한다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { syncRoleSkills } from "../../packages/profile-binding/skill-sync.mts";

const skillText = "---\nname: library-wiki\ndescription: test\n---\n\nbody\n";
function release(root: string, skills: string[]) {
  mkdirSync(join(root, "profiles"), { recursive: true });
  mkdirSync(join(root, "skills", "catalog"), { recursive: true });
  writeFileSync(join(root, "profiles", "roles.json"), JSON.stringify({ wiki: { roleId: "wiki", skills: skills.map((source) => ({ source, when: "x" })) } }));
  writeFileSync(join(root, "skills", "catalog", "sources.json"), JSON.stringify(Object.fromEntries(skills.map((id) =>
    [id, { kind: "skill", repository: "YoonWoo87/Agent-One", revision: "a".repeat(40), path: `skills/${id}/SKILL.md` }]))));
  return root;
}
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skill-sync-")));
  const home = join(root, "bot");
  mkdirSync(join(home, "skills", "obsidian-markdown"), { recursive: true });
  writeFileSync(join(home, "bot.json"), JSON.stringify({ id: "wiki-bot" }));
  const config = join(root, "private", "config.json");
  mkdirSync(dirname(config));
  writeFileSync(config, "﻿" + JSON.stringify({ ownerId: "owner:test", roleProfiles: [
    { roleId: "wiki", botId: "wiki-bot", skills: { "obsidian-markdown": { path: "old", sha256: "b".repeat(64) } } },
    { roleId: "wiki", botId: "other-bot", skills: {} },
  ] }));
  return { root, home, config,
    baseline: release(join(root, "old"), ["obsidian-markdown", "qmd"]),
    next: release(join(root, "new"), ["library-wiki", "obsidian-markdown"]) };
}
const stage = async (id: string, _source: unknown, destination: string) => {
  const file = join(destination, id, "SKILL.md");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, skillText, { flag: "wx" });
  return { state: "staged", files: { "SKILL.md": createHash("sha256").update(skillText).digest("hex") } };
};

test("a skill the new release adds is installed, linked and added to this bot's role profile", async () => {
  const { home, config, baseline, next } = setup();
  const calls: string[] = [];
  const before = statSync(config, { bigint: true }).ino;
  const result = await syncRoleSkills({ home, role: "wiki", release: next, baseline, config,
    stage: (id, source, destination) => { calls.push(id); return stage(id, source, destination); } });
  assert.deepEqual(calls, ["library-wiki"]);
  assert.deepEqual(result.skills, [{ id: "library-wiki", state: "installed" }]);
  assert.equal(result.config, "updated");
  // 설정 파일을 새 파일로 바꾸지 않고 그 자리에 써서 소유자와 권한이 그대로 남는다.
  assert.equal(statSync(config, { bigint: true }).ino, before);
  assert.deepEqual(readdirSync(dirname(config)), ["config.json"]);
  assert.equal(readFileSync(join(home, "skills", "library-wiki", "SKILL.md"), "utf8"), skillText);
  for (const folder of [".agents/skills", ".claude/skills"]) assert.equal(readFileSync(join(home, folder, "library-wiki", "SKILL.md"), "utf8"), skillText);
  const saved = JSON.parse(readFileSync(config, "utf8"));
  assert.deepEqual(saved.roleProfiles[0].skills["library-wiki"],
    { path: join(home, "skills", "library-wiki", "SKILL.md"), sha256: createHash("sha256").update(skillText).digest("hex") });
  assert.deepEqual(saved.roleProfiles[0].skills["obsidian-markdown"], { path: "old", sha256: "b".repeat(64) });
  assert.deepEqual(saved.roleProfiles[1].skills, {});
  // A second run with the same releases changes nothing.
  const again = await syncRoleSkills({ home, role: "wiki", release: next, baseline, config, stage });
  assert.deepEqual(again.skills, [{ id: "library-wiki", state: "kept" }]);
});

test("existing skill folders, removed skills and installs without a baseline are left alone", async () => {
  const { home, config, baseline, next } = setup();
  mkdirSync(join(home, "skills", "library-wiki"));
  writeFileSync(join(home, "skills", "library-wiki", "SKILL.md"), "owner edit");
  const before = readFileSync(config, "utf8");
  const kept = await syncRoleSkills({ home, role: "wiki", release: next, baseline, config, stage });
  assert.deepEqual(kept.skills, [{ id: "library-wiki", state: "kept" }]);
  assert.equal(readFileSync(join(home, "skills", "library-wiki", "SKILL.md"), "utf8"), "owner edit");
  assert.equal(readFileSync(config, "utf8"), before);
  // obsidian-markdown was already in the baseline: an owner who removed it does not get it back.
  assert.equal((await syncRoleSkills({ home, role: "wiki", release: baseline, baseline: next, config, stage })).skills.length, 1);
  assert.equal(existsSync(join(home, ".agents", "skills", "obsidian-markdown")), false);
  assert.equal((await syncRoleSkills({ home, role: "wiki", release: next, config, stage })).state, "no_baseline");
});

test("a failed download leaves no partial skill and no config change", async () => {
  const { home, config, baseline, next } = setup();
  const before = readFileSync(config, "utf8");
  const result = await syncRoleSkills({ home, role: "wiki", release: next, baseline, config,
    stage: async (id, _source, destination) => {
      mkdirSync(join(destination, id));
      writeFileSync(join(destination, id, "SKILL.md"), "partial");
      throw new Error("network");
    } });
  assert.deepEqual(result.skills, [{ id: "library-wiki", state: "download_failed" }]);
  assert.equal(existsSync(join(home, "skills", "library-wiki")), false);
  assert.equal(readFileSync(config, "utf8"), before);
});
