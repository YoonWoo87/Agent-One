// 설치·업그레이드 때 역할의 고정 스킬이 새로 설치한 것과 같게 봇과 개인 설정에 맞춰지는지 확인한다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { syncRoleSkills } from "../../packages/profile-binding/skill-sync.mts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const body = (id: string, revision: string) => `---\nname: ${id}\ndescription: test\n---\n\n${revision}\n`;
function release(root: string, skills: Record<string, string>) {
  mkdirSync(join(root, "profiles"), { recursive: true });
  mkdirSync(join(root, "skills", "catalog"), { recursive: true });
  writeFileSync(join(root, "profiles", "roles.json"), JSON.stringify({ wiki: { roleId: "wiki", skills: Object.keys(skills).map((source) => ({ source, when: "x" })) } }));
  writeFileSync(join(root, "skills", "catalog", "sources.json"), JSON.stringify(Object.fromEntries(Object.entries(skills).map(([id, revision]) =>
    [id, { kind: "skill", repository: "YoonWoo87/Agent-One", revision: revision.repeat(40), path: `skills/${id}/SKILL.md` }]))));
  return root;
}
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skill-sync-")));
  const home = join(root, "bot");
  mkdirSync(home);
  writeFileSync(join(home, "bot.json"), JSON.stringify({ id: "wiki-bot" }));
  const config = join(root, "private", "config.json");
  mkdirSync(dirname(config));
  writeFileSync(config, "﻿" + JSON.stringify({ ownerId: "owner:test", roleProfiles: [
    { roleId: "wiki", botId: "wiki-bot", skills: {} }, { roleId: "wiki", botId: "other-bot", skills: {} }] }));
  return { home, config, state: join(root, "private", "skill-sync.json") };
}
function stager(calls: string[] = []) {
  return async (id: string, source: { revision: string }, destination: string) => {
    calls.push(id);
    const text = body(id, source.revision[0]);
    const file = join(destination, id, "SKILL.md");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text, { flag: "wx" });
    return { state: "staged", files: { "SKILL.md": sha(text) } };
  };
}

test("a first install places every role skill, links it and records it in this bot's role profile", async () => {
  const { home, config, state } = setup();
  const next = release(join(dirname(home), "r1"), { "library-wiki": "a", "obsidian-markdown": "b" });
  const calls: string[] = [];
  const result = await syncRoleSkills({ home, role: "wiki", release: next, config, state, stage: stager(calls) });
  assert.deepEqual(result.skills, [{ id: "library-wiki", state: "installed" }, { id: "obsidian-markdown", state: "installed" }]);
  assert.equal(result.config, "updated");
  for (const folder of ["skills", ".agents/skills", ".claude/skills"]) {
    assert.equal(readFileSync(join(home, folder, "library-wiki", "SKILL.md"), "utf8"), body("library-wiki", "a"));
  }
  const saved = JSON.parse(readFileSync(config, "utf8"));
  assert.deepEqual(saved.roleProfiles[0].skills["library-wiki"], { path: join(home, "skills", "library-wiki", "SKILL.md"), sha256: sha(body("library-wiki", "a")) });
  assert.deepEqual(saved.roleProfiles[1].skills, {});
  // The same release again downloads nothing.
  calls.length = 0;
  const again = await syncRoleSkills({ home, role: "wiki", release: next, config, state, stage: stager(calls) });
  assert.deepEqual(calls, []);
  assert.deepEqual(again.skills.map((skill) => skill.state), ["verified", "verified"]);
  assert.equal(again.config, "unchanged");
});

test("an upgrade replaces an unedited earlier revision, adds a new skill and keeps owner edits", async () => {
  const { home, config, state } = setup();
  const root = dirname(home);
  await syncRoleSkills({ home, role: "wiki", release: release(join(root, "r1"), { "library-wiki": "a", "obsidian-markdown": "b" }), config, state, stage: stager() });
  writeFileSync(join(home, "skills", "obsidian-markdown", "SKILL.md"), "owner edit");
  const next = release(join(root, "r2"), { "library-wiki": "c", "obsidian-markdown": "d", qmd: "e" });
  const result = await syncRoleSkills({ home, role: "wiki", release: next, config, state, stage: stager() });
  assert.deepEqual(result.skills, [
    { id: "library-wiki", state: "updated" }, { id: "obsidian-markdown", state: "kept_owner_edit" }, { id: "qmd", state: "installed" }]);
  assert.equal(readFileSync(join(home, ".claude", "skills", "library-wiki", "SKILL.md"), "utf8"), body("library-wiki", "c"));
  assert.equal(readFileSync(join(home, "skills", "obsidian-markdown", "SKILL.md"), "utf8"), "owner edit");
  const pins = JSON.parse(readFileSync(config, "utf8")).roleProfiles[0].skills;
  assert.equal(pins["library-wiki"].sha256, sha(body("library-wiki", "c")));
  assert.equal(pins["obsidian-markdown"].sha256, sha(body("obsidian-markdown", "b")));
  assert.ok(pins.qmd);
});

test("a skill folder Agent-One did not place is kept unless it already matches, and a failed download leaves nothing", async () => {
  const { home, config, state } = setup();
  const next = release(join(dirname(home), "r1"), { "library-wiki": "a", "obsidian-markdown": "b" });
  mkdirSync(join(home, "skills", "library-wiki"), { recursive: true });
  writeFileSync(join(home, "skills", "library-wiki", "SKILL.md"), "hand placed");
  mkdirSync(join(home, "skills", "obsidian-markdown"), { recursive: true });
  writeFileSync(join(home, "skills", "obsidian-markdown", "SKILL.md"), body("obsidian-markdown", "b"));
  const result = await syncRoleSkills({ home, role: "wiki", release: next, config, state, stage: stager() });
  assert.deepEqual(result.skills, [{ id: "library-wiki", state: "kept_unrecorded" }, { id: "obsidian-markdown", state: "verified" }]);
  assert.equal(readFileSync(join(home, "skills", "library-wiki", "SKILL.md"), "utf8"), "hand placed");

  const other = setup();
  const before = readFileSync(other.config, "utf8");
  const failed = await syncRoleSkills({ home: other.home, role: "wiki", release: next, config: other.config, state: other.state,
    stage: async (id, _source, destination) => {
      mkdirSync(join(destination, id));
      writeFileSync(join(destination, id, "SKILL.md"), "partial");
      throw new Error("network");
    } });
  assert.deepEqual(failed.skills.map((skill) => skill.state), ["download_failed", "download_failed"]);
  assert.equal(existsSync(join(other.home, "skills", "library-wiki")), false);
  assert.equal(readFileSync(other.config, "utf8"), before);
});
