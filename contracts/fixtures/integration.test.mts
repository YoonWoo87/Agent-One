import assert from "node:assert/strict";
import test from "node:test";
import type { EvidenceId, ExperienceRecord, PrincipalId } from "../draft.mts";
import {
  matchesExperienceScope, resolveLegacyBot, sameProfile, type CallerContext, type ProfileIdentity,
} from "../integration-draft.mts";
import { isSyntheticOwner, manifest } from "./archive.mts";

function isFixturePrincipal(value: unknown): value is PrincipalId { return value === "fixture:principal"; }
function isFixtureEvidence(value: unknown): value is EvidenceId { return value === "fixture:evidence"; }

const otherOwner = "owner:other";
const principalId = "fixture:principal";
const evidenceId = "fixture:evidence";
assert.ok(isSyntheticOwner(otherOwner) && isFixturePrincipal(principalId) && isFixtureEvidence(evidenceId));
const identity: ProfileIdentity = { ownerId: manifest.ownerId, roleId: "secretary", botId: "bot:secretary" };
const caller: CallerContext = { ownerId: manifest.ownerId, principalId, projectId: "fixture:project" };

test("display names and legacy aliases cannot cross owner or change profile identity", () => {
  const old = { ...identity, displayName: "Shared Name" };
  const renamed = { ...identity, displayName: "New Name" };
  const other = { ...old, ownerId: otherOwner };
  const aliases = [
    { ownerId: identity.ownerId, alias: "legacy-bot", target: identity },
    { ownerId: otherOwner, alias: "legacy-bot", target: other },
  ];
  assert.equal(sameProfile(old, renamed), true);
  assert.equal(sameProfile(old, other), false);
  assert.equal(resolveLegacyBot(identity.ownerId, "legacy-bot", aliases), identity);
  assert.equal(resolveLegacyBot(otherOwner, "legacy-bot", aliases), other);
  assert.equal(resolveLegacyBot(identity.ownerId, "legacy-bot", [{ ...aliases[0], target: other }]), undefined);
  assert.equal(resolveLegacyBot(identity.ownerId, "legacy-bot", [...aliases, aliases[0]]), undefined);
});

test("verified experience still requires matching source owner, bot and current scope", () => {
  const record: ExperienceRecord = {
    ownerId: caller.ownerId, roleId: identity.roleId, botId: identity.botId, id: "synthetic", statement: "synthetic",
    scope: { kind: "project", projectId: caller.projectId }, source: manifest, state: "verified", evidenceId,
  };
  assert.equal(matchesExperienceScope(record, caller, identity, false), true);
  assert.equal(matchesExperienceScope({ ...record, source: { ...manifest, ownerId: otherOwner } }, caller, identity, false), false);
  assert.equal(matchesExperienceScope(record, { ...caller, projectId: "other" }, identity, true), false);
  assert.equal(matchesExperienceScope(record, caller, { ...identity, botId: "other" }, false), false);
  assert.equal(matchesExperienceScope({ ...record, state: "candidate" }, caller, identity, true), false);
  assert.equal(matchesExperienceScope({ ...record, scope: { kind: "role" } }, caller, identity, false), false);

  const otherRole: ProfileIdentity = { ...identity, roleId: "ot" };
  assert.equal(matchesExperienceScope(record, caller, otherRole, true), false);
  const roleScoped: ExperienceRecord = { ...record, scope: { kind: "role" } };
  assert.equal(matchesExperienceScope(roleScoped, caller, otherRole, true), false);
  assert.equal(matchesExperienceScope(roleScoped, { ...caller, projectId: "other" }, identity, true), true);
});
