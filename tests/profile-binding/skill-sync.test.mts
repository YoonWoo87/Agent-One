// 설치·업그레이드 때 역할의 고정 스킬이 새로 설치한 것과 같게 봇과 개인 설정에 맞춰지는지 확인한다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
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
  const before = statSync(config, { bigint: true }).ino;
  const result = await syncRoleSkills({ home, role: "wiki", release: next, config, state, stage: stager(calls) });
  assert.deepEqual(result.skills, [{ id: "library-wiki", state: "installed" }, { id: "obsidian-markdown", state: "installed" }]);
  assert.equal(result.config, "updated");
  // 설정 파일을 새 파일로 바꾸지 않고 그 자리에 써서 소유자와 권한이 그대로 남는다.
  assert.equal(statSync(config, { bigint: true }).ino, before);
  assert.deepEqual(readdirSync(dirname(config)).filter((name) => name.startsWith(".agent-one-")), []);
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

// 지원 파일(references)까지 내려주는 시험용 받기. old가 있으면 그 판본에만 references/old.md가 있다.
function stagerWithReferences(files: (revision: string) => Record<string, string>) {
  return async (id: string, source: { revision: string }, destination: string) => {
    const texts: Record<string, string> = { "SKILL.md": body(id, source.revision[0]), ...files(source.revision[0]) };
    const hashes: Record<string, string> = {};
    for (const [name, text] of Object.entries(texts)) {
      const file = join(destination, id, ...name.split("/"));
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, text, { flag: "wx" });
      hashes[name] = sha(text);
    }
    return { state: "staged", files: hashes };
  };
}
const references = (revision: string) => ({ "references/a.md": `ref ${revision}`, ...(revision === "a" ? { "references/old.md": "old" } : {}) });

test("an owner edit of a support file keeps the whole skill and an owner-added file survives an upgrade", async () => {
  const { home, config, state } = setup();
  const root = dirname(home);
  const stage = stagerWithReferences(references);
  await syncRoleSkills({ home, role: "wiki", release: release(join(root, "r1"), { "library-wiki": "a" }), config, state, stage });
  const skill = join(home, "skills", "library-wiki");
  writeFileSync(join(skill, "references", "a.md"), "OWNER EDIT");
  writeFileSync(join(skill, "references", "mine.md"), "mine");
  const next = release(join(root, "r2"), { "library-wiki": "c" });
  const calls: string[] = [];
  const kept = await syncRoleSkills({ home, role: "wiki", release: next, config, state,
    stage: async (...args) => { calls.push(args[0]); return stage(...args); } });
  assert.deepEqual(kept.skills, [{ id: "library-wiki", state: "kept_owner_edit" }]);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(join(skill, "references", "a.md"), "utf8"), "OWNER EDIT");
  assert.equal(readFileSync(join(skill, "references", "mine.md"), "utf8"), "mine");
  assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), body("library-wiki", "a"));
  // The same revision again must not call an edited support file verified.
  const again = await syncRoleSkills({ home, role: "wiki", release: release(join(root, "r1"), { "library-wiki": "a" }), config, state, stage });
  assert.deepEqual(again.skills, [{ id: "library-wiki", state: "kept_owner_edit" }]);

  // When the owner only adds a file, the upgrade replaces delivered files, drops delivered files the new revision no longer has and keeps the added file.
  const added = setup();
  await syncRoleSkills({ home: added.home, role: "wiki", release: release(join(dirname(added.home), "r1"), { "library-wiki": "a" }), config: added.config, state: added.state, stage });
  const addedSkill = join(added.home, "skills", "library-wiki");
  writeFileSync(join(addedSkill, "references", "mine.md"), "mine");
  const updated = await syncRoleSkills({ home: added.home, role: "wiki", release: release(join(dirname(added.home), "r2"), { "library-wiki": "c" }), config: added.config, state: added.state, stage });
  assert.deepEqual(updated.skills, [{ id: "library-wiki", state: "updated" }]);
  assert.equal(readFileSync(join(addedSkill, "SKILL.md"), "utf8"), body("library-wiki", "c"));
  assert.equal(readFileSync(join(addedSkill, "references", "a.md"), "utf8"), "ref c");
  assert.equal(existsSync(join(addedSkill, "references", "old.md")), false);
  assert.equal(readFileSync(join(addedSkill, "references", "mine.md"), "utf8"), "mine");
  assert.equal(readFileSync(join(added.home, ".claude", "skills", "library-wiki", "references", "mine.md"), "utf8"), "mine");
});

test("a record from before per-file hashes treats only SKILL.md as delivered, so a different support file stays as the owner's", async () => {
  const { home, config, state } = setup();
  const root = dirname(home);
  const stage = stagerWithReferences(references);
  await syncRoleSkills({ home, role: "wiki", release: release(join(root, "r1"), { "library-wiki": "a" }), config, state, stage });
  const saved = JSON.parse(readFileSync(state, "utf8"));
  delete saved[home]["library-wiki"].files;
  writeFileSync(state, JSON.stringify(saved));
  const skill = join(home, "skills", "library-wiki");
  writeFileSync(join(skill, "references", "a.md"), "OWNER EDIT");
  const result = await syncRoleSkills({ home, role: "wiki", release: release(join(root, "r2"), { "library-wiki": "c" }), config, state, stage });
  assert.deepEqual(result.skills, [{ id: "library-wiki", state: "kept_owner_edit" }]);
  assert.equal(readFileSync(join(skill, "references", "a.md"), "utf8"), "OWNER EDIT");
  assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), body("library-wiki", "a"));
});
