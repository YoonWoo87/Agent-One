// 역할별 입력과 스킬 원전의 판본을 고정하고 합성 역할 시험 결과를 대조한다.
import { readFileSync } from "node:fs";
import { isSha256, type Candidate, type Sha256 } from "../../contracts/draft.mts";
import { sha256 } from "../../contracts/archive-v1.mts";
import { sameProfile, type CallerContext, type ProfileIdentity, type ProfilePortDraft } from "../../contracts/integration-draft.mts";
import { readRole, selectRoleSkills } from "./profile-ports.mts";

type SkillPin = { source: string; bytes: Uint8Array; sha256: Sha256 };
type RoleRun = {
  candidate: Candidate; identity: ProfileIdentity; projectRevision: string; permissionRef: string;
  primary?: SkillPin; supporting: readonly SkillPin[];
};

function sameCandidate(left: Candidate, right: Candidate) {
  return left.ownerId === right.ownerId && left.goalId === right.goalId
    && left.revision === right.revision && left.candidateSha256 === right.candidateSha256;
}

export async function prepareRoleRun(
  port: ProfilePortDraft, context: CallerContext, input: RoleRun, approved: ReadonlySet<string>,
) {
  const caller = { ...context };
  const run = structuredClone(input);
  const authorized = new Set(approved);
  if (run.candidate.ownerId !== caller.ownerId || run.identity.ownerId !== caller.ownerId
    || !run.projectRevision || !run.permissionRef || !isSha256(run.candidate.candidateSha256)
    || !Number.isSafeInteger(run.candidate.revision) || run.candidate.revision < 1) {
    throw new Error("Role run is outside its candidate or permission scope");
  }
  const result = await port.resolve(caller, run.identity);
  if (result.kind !== "ok" || !sameProfile(result.value, run.identity)) throw new Error("Role profile is unavailable");
  const role = readRole(run.identity.roleId);
  const pins = [...(run.primary ? [run.primary] : []), ...run.supporting];
  const byId = new Map(pins.map((pin) => [pin.source, pin.sha256]));
  if (byId.size !== pins.length || !pins.every((pin) => isSha256(pin.sha256) && sha256(pin.bytes) === pin.sha256)) {
    throw new Error("Each selected skill must have one exact content hash");
  }
  const selected = selectRoleSkills(role.roleId, [...byId.keys()], authorized).map((skill) => ({
    source: skill.source, usage: skill.source === run.primary?.source ? "primary" : "supporting",
    revision: skill.definition.revision, path: skill.definition.path,
    sha256: byId.get(skill.source)!, mode: skill.mode ?? null,
  }));
  const soul = readFileSync(new URL("../../profiles/roles/" + role.roleId + "/SOUL.template.md", import.meta.url));
  return {
    candidate: run.candidate, identity: run.identity, projectId: caller.projectId,
    projectRevision: run.projectRevision, permissionRef: run.permissionRef,
    requested: { provider: result.value.provider, model: result.value.model, effort: result.value.effort },
    memoryRef: result.value.memoryRef, soulSha256: sha256(soul), selected, requiredOutputs: role.requiredOutputs,
  };
}

export function checkRoleOutputs(
  expected: Pick<Awaited<ReturnType<typeof prepareRoleRun>>, "candidate" | "requiredOutputs">,
  candidate: Candidate, outputs: Readonly<Record<string, string>>,
) {
  if (!sameCandidate(expected.candidate, candidate)) return { state: "stale" as const };
  const missing = expected.requiredOutputs.filter((name) =>
    !Object.hasOwn(outputs, name) || typeof outputs[name] !== "string" || !outputs[name].trim());
  return missing.length === 0 ? { state: "present" as const } : { state: "missing" as const, fields: missing };
}

export type RolePilotSample = {
  variant: "without" | "existing" | "candidate";
  sample: "normal" | "defect";
  sampleRef: string;
  outcome: "accept" | "reject" | "unproven";
  evidenceReplayed: boolean;
  elapsedMs: number; tokens: number;
};

export function summarizeRolePilot(samples: readonly RolePilotSample[]) {
  const variants = ["without", "existing", "candidate"] as const;
  const conditions = ["normal", "defect"] as const;
  if (samples.length !== variants.length * conditions.length
    || samples.some((sample) => !Number.isSafeInteger(sample.elapsedMs) || sample.elapsedMs < 0
      || !Number.isSafeInteger(sample.tokens) || sample.tokens < 0)) throw new Error("Incomplete role pilot");
  for (const condition of conditions) {
    const refs = new Set(samples.filter((sample) => sample.sample === condition).map((sample) => sample.sampleRef));
    if (refs.size !== 1 || refs.has("")) throw new Error("Pilot variants need identical sample references");
  }
  return variants.map((variant) => {
    const observed = conditions.map((condition) => samples.filter((sample) => sample.variant === variant && sample.sample === condition));
    if (observed.some((matches) => matches.length !== 1)) throw new Error("Each pilot needs the same normal and defect samples");
    const [[normal], [defect]] = observed;
    return {
      variant, detectedDefect: defect.outcome === "reject",
      normalRejected: normal.outcome === "reject",
      unproven: normal.outcome === "unproven" || defect.outcome === "unproven",
      replayedEvidence: normal.evidenceReplayed && defect.evidenceReplayed,
      elapsedMs: normal.elapsedMs + defect.elapsedMs, tokens: normal.tokens + defect.tokens,
    };
  });
}
