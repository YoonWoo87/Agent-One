// 역할 실행 스냅샷과 동일 표본의 역할 방법론 평가를 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import { sha256 } from "../../contracts/archive-v1.mts";
import { caller, executionRequest, fixtureProfiles } from "../../contracts/fixtures/i01.mts";
import { readRole } from "../../packages/profile-binding/profile-ports.mts";
import { checkRoleOutputs, prepareRoleRun, summarizeRolePilot, type RolePilotSample } from "../../packages/profile-binding/role-run.mts";

test("only approved picked skills and the exact current role are pinned", async () => {
  const role = readRole(executionRequest.profile.roleId);
  const source = role.skills[0].source;
  const bytes = new TextEncoder().encode("synthetic approved content");
  const skill = { source, bytes, sha256: sha256(bytes) };
  const run = { candidate: executionRequest.candidate, identity: executionRequest.profile,
    projectRevision: "fixture:project:5", permissionRef: "fixture:grant", primary: skill, supporting: [] };
  const pinned = await prepareRoleRun(fixtureProfiles, caller, run, new Set([source]));
  assert.equal(pinned.selected.length, 1);
  assert.equal(pinned.selected[0].usage, "primary");
  assert.equal(pinned.selected[0].sha256, skill.sha256);
  assert.equal(pinned.requested.provider, "synthetic");
  await assert.rejects(prepareRoleRun(fixtureProfiles, caller, run, new Set()), /authorized selection/);
  await assert.rejects(prepareRoleRun(fixtureProfiles, caller, { ...run, supporting: [skill] }, new Set([source])), /one exact/);
  await assert.rejects(prepareRoleRun(fixtureProfiles, { ...caller, projectId: "private" }, run, new Set([source])), /unavailable/);
  const altered = { ...skill, bytes: new Uint8Array() };
  await assert.rejects(prepareRoleRun(fixtureProfiles, caller, { ...run, primary: altered }, new Set([source])), /one exact/);
  assert.equal(checkRoleOutputs(pinned, { ...run.candidate, revision: 2 }, {}).state, "stale");
  assert.equal(checkRoleOutputs(pinned, run.candidate, {}).state, "missing");
  const declared = Object.fromEntries(pinned.requiredOutputs.map((key) => [key, "synthetic report field"]));
  assert.deepEqual(checkRoleOutputs(pinned, run.candidate, declared), { state: "present" });
});

test("pilot reports measured outcomes and keeps unproven evidence distinct", () => {
  const variants = ["without", "existing", "candidate"] as const;
  const cases: RolePilotSample[] = variants.flatMap((variant) => [
    { variant, sample: "normal", sampleRef: "fixture:normal", outcome: "accept", evidenceReplayed: true, elapsedMs: 2, tokens: 3 },
    { variant, sample: "defect", sampleRef: "fixture:defect", outcome: variant === "candidate" ? "reject" : "unproven",
      evidenceReplayed: variant === "candidate", elapsedMs: 4, tokens: 5 },
  ]);
  const observed = summarizeRolePilot(cases);
  assert.equal(observed[0].unproven, true);
  assert.deepEqual(observed[2], {
    variant: "candidate", detectedDefect: true, normalRejected: false,
    unproven: false, replayedEvidence: true, elapsedMs: 6, tokens: 8,
  });
  assert.throws(() => summarizeRolePilot(cases.slice(1)), /Incomplete/);
  assert.throws(() => summarizeRolePilot([{ ...cases[0], sampleRef: "changed" }, ...cases.slice(1)]), /identical sample/);
});
