// 공유 역할 카탈로그와 실제 W03 포트의 인증·격리·비서 별칭을 검증한다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ExperienceRecord } from "../../contracts/draft.mts";
import { caller, executionRequest, fixtureExperiences, profile } from "../../contracts/fixtures/i01.mts";
import { isSyntheticOwner } from "../../contracts/fixtures/archive.mts";
import { createProfilePorts, readRole, selectRoleSkills } from "../../packages/profile-binding/profile-ports.mts";

const roles = ["secretary", "software_pm", "ui_ux_pm", "audit_pm", "quant_pm", "ot", "wiki", "technical_research"] as const;
const found = await fixtureExperiences.listVerified(caller, executionRequest.profile);
assert.equal(found.kind, "ok");
const original = found.value[0];

test("eight stable roles and versioned source metadata require explicit task approval", () => {
  const sources = new Set<string>();
  for (const roleId of roles) {
    const role = readRole(roleId);
    assert.equal(role.roleId, roleId);
    assert.ok(readFileSync(new URL("../../profiles/roles/" + roleId + "/SOUL.template.md", import.meta.url), "utf8").includes(roleId));
    const requested = role.skills.map(({ source }) => source);
    const definitions = selectRoleSkills(roleId, requested, new Set(requested));
    for (const skill of definitions) {
      assert.ok(skill.definition.revision && skill.definition.path);
      sources.add(skill.source);
    }
    assert.deepEqual(selectRoleSkills(roleId, [], new Set(requested)), []);
  }
  assert.equal(sources.size, 33);
  assert.throws(() => selectRoleSkills("secretary", ["orchestration"], new Set()), /authorized/);
  assert.throws(() => selectRoleSkills("secretary", ["not-a-skill"], new Set(["not-a-skill"])), /authorized/);
});

test("personal secretary display name and legacy alias are resolved within authorized owner and project", async () => {
  const personal = { ...profile, roleId: "secretary" as const, displayName: "My own test name" };
  const other = "owner:other";
  assert.ok(isSyntheticOwner(other));
  const ports = createProfilePorts({
    bindings: [personal, { ...personal, ownerId: other }],
    aliases: [
      { ownerId: caller.ownerId, alias: "biseo", target: personal },
      { ownerId: other, alias: "biseo", target: { ...personal, ownerId: other } },
    ],
    async authorize(context) { return context.projectId === caller.projectId && { roleReuse: false }; },
    async readExperiences() { return []; },
  });
  const bound = await ports.resolveAlias(caller, "biseo");
  assert.equal(bound.kind, "ok");
  assert.equal(bound.value.displayName, personal.displayName);
  assert.equal((await ports.profiles.resolve(caller, { ...personal, ownerId: other })).kind, "denied");
  assert.equal((await ports.resolveAlias({ ...caller, projectId: "elsewhere" }, "biseo")).kind, "denied");
});

test("only scoped verified records reach authorized callers; OT never loads prior task results", async () => {
  const ot = { ...profile, roleId: "ot" as const };
  const records: ExperienceRecord[] = [
    original,
    { ...original, roleId: "ot" },
    { ...original, state: "candidate" },
    { ...original, scope: { kind: "role" } },
    { ...original, scope: { kind: "project", projectId: "elsewhere" } },
  ];
  let reads = 0;
  const ports = createProfilePorts({
    bindings: [profile, ot],
    async authorize(context) { return context.principalId === caller.principalId && { roleReuse: false }; },
    async readExperiences() { reads++; return records; },
  });
  assert.deepEqual(await ports.experiences.listVerified(caller, profile), { kind: "ok", value: [original] });
  assert.deepEqual(await ports.experiences.listVerified(caller, ot), { kind: "ok", value: [] });
  assert.equal((await ports.experiences.listVerified({ ...caller, projectId: "" }, profile)).kind, "denied");
  assert.equal(reads, 1);
});

test("authorized same-role reuse is explicit and stored records are not mutable through ports", async () => {
  const record: ExperienceRecord = { ...original, scope: { kind: "role" } };
  const ports = createProfilePorts({
    bindings: [profile],
    async authorize(context) { return { roleReuse: context.projectId === "allowed-other" }; },
    async readExperiences(_caller, _profile, roleReuse) { return roleReuse ? [record] : []; },
  });
  const result = await ports.experiences.listVerified({ ...caller, projectId: "allowed-other" }, profile);
  assert.equal(result.kind, "ok");
  assert.deepEqual(await ports.experiences.listVerified({ ...caller, projectId: "unapproved-other" }, profile),
    { kind: "ok", value: [] });
  result.value[0].statement = "attempted client edit";
  assert.notEqual(record.statement, "attempted client edit");
  const emitted = await ports.profiles.resolve(caller, profile);
  assert.equal(emitted.kind, "ok");
  emitted.value.displayName = "attempted client edit";
  assert.deepEqual(await ports.profiles.resolve(caller, profile), { kind: "ok", value: profile });
});
