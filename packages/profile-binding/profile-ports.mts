// 프로필과 검증 경험을 인증된 소유자·역할·봇·프로젝트에 바인딩한다.
import { readFileSync } from "node:fs";
import type { ExperienceRecord, ProfileBinding } from "../../contracts/draft.mts";
import {
  matchesExperienceScope, resolveLegacyBot, sameProfile, type CallerContext, type ExperiencePortDraft,
  type LegacyBotAlias, type ProfileIdentity, type ProfilePortDraft,
} from "../../contracts/integration-draft.mts";

type RoleId = ProfileIdentity["roleId"];
type SkillSelection = { source: string; when: string; mode?: string };
type SkillSource = { kind: string; repository: string; revision: string; path: string; source_url: string };
type Role = { roleId: RoleId; displayName: string; skills: SkillSelection[]; requiredOutputs: string[] };
const roles = JSON.parse(readFileSync(new URL("../../profiles/roles.json", import.meta.url), "utf8")) as Record<RoleId, Role>;
const catalog = JSON.parse(readFileSync(new URL("../../skills/catalog/sources.json", import.meta.url), "utf8")) as Record<string, SkillSource>;
const denied = { kind: "denied", reason: "Profile or experience access denied" } as const;
const valid = (id: string) => typeof id === "string" && id.length > 0 && id.trim() === id && !/[\u0000-\u001f\u007f]/u.test(id);

export function readRole(roleId: RoleId) {
  if (!Object.hasOwn(roles, roleId)) throw new Error("Unknown Agent-One role");
  return structuredClone(roles[roleId]);
}

export function selectRoleSkills(roleId: RoleId, requested: readonly string[], approved: ReadonlySet<string>) {
  const role = readRole(roleId);
  const selected = new Set(requested);
  for (const id of selected) {
    if (!approved.has(id) || !role.skills.some((skill) => skill.source === id) || !Object.hasOwn(catalog, id)) {
      throw new Error("Skill is outside the authorized selection");
    }
  }
  return role.skills.filter((skill) => selected.has(skill.source)).map((skill) => ({
    ...skill, definition: structuredClone(catalog[skill.source]),
  }));
}

type ProfileDependencies = {
  bindings: readonly ProfileBinding[];
  aliases?: readonly LegacyBotAlias[];
  authorize(caller: CallerContext, identity: ProfileIdentity): Promise<{ roleReuse: boolean } | false>;
  readExperiences(caller: CallerContext, identity: ProfileIdentity, roleReuse: boolean): Promise<readonly ExperienceRecord[]>;
};

export function createProfilePorts(dependencies: ProfileDependencies): {
  profiles: ProfilePortDraft;
  experiences: ExperiencePortDraft;
  resolveAlias(caller: CallerContext, alias: string): ReturnType<ProfilePortDraft["resolve"]>;
} {
  const bindings = structuredClone(dependencies.bindings);
  const aliases = structuredClone(dependencies.aliases ?? []);
  const identities = new Set<string>();
  for (const binding of bindings) {
    const key = JSON.stringify([binding.ownerId, binding.roleId, binding.botId]);
    if (!Object.hasOwn(roles, binding.roleId) || identities.has(key)
      || ![binding.ownerId, binding.botId, binding.displayName, binding.provider,
        binding.model, binding.effort, binding.memoryRef].every(valid)) {
      throw new Error("Invalid or duplicate owner profile");
    }
    identities.add(key);
  }

  async function inspect(context: CallerContext, requested: ProfileIdentity) {
    const caller = structuredClone(context);
    const identity = structuredClone(requested);
    if (!valid(caller.projectId) || !valid(caller.principalId) || caller.ownerId !== identity.ownerId) return undefined;
    const binding = bindings.find((candidate) => sameProfile(candidate, identity));
    if (!binding) return undefined;
    const grant = await dependencies.authorize({ ...caller }, { ...identity });
    return grant ? { caller, identity, binding, grant } : undefined;
  }

  const profiles: ProfilePortDraft = {
    async resolve(caller, identity) {
      const access = await inspect(caller, identity);
      return access ? { kind: "ok", value: structuredClone(access.binding) } : denied;
    },
  };
  return {
    profiles,
    async resolveAlias(caller, alias) {
      const identity = resolveLegacyBot(caller.ownerId, alias, aliases);
      return identity ? profiles.resolve(caller, identity) : denied;
    },
    experiences: {
      async listVerified(caller, identity) {
        const access = await inspect(caller, identity);
        if (!access) return denied;
        // Until an independently authorized method source is available, OT receives no prior task results.
        if (access.binding.roleId === "ot") return { kind: "ok", value: [] };
        try {
          const roleReuse = access.grant.roleReuse === true;
          const records = await dependencies.readExperiences({ ...access.caller }, { ...access.identity }, roleReuse);
          return { kind: "ok", value: records.filter((record) =>
            matchesExperienceScope(record, access.caller, access.binding, roleReuse)).map(
            (record) => structuredClone(record),
          ) };
        } catch {
          return { kind: "unknown", reason: "Verified experience source is unavailable" };
        }
      },
    },
  };
}
