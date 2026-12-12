import { DatabaseSync } from "node:sqlite";
import { validArchiveReference } from "../../contracts/archive-v1.mts";
import { isSha256, type EvidenceId, type ExperienceRecord } from "../../contracts/draft.mts";
import { matchesExperienceScope, sameProfile, type ProfileIdentity } from "../../contracts/integration-draft.mts";
import { CoreConflict, CoreDenied, type CoreActor, type GoalLedger } from "./goal-ledger.mts";

type CandidateExperience = Extract<ExperienceRecord, { state: "candidate" }>;
type ExperienceKey = ProfileIdentity & Pick<ExperienceRecord, "id">;

export class ExperienceLedger {
  readonly #db: DatabaseSync;
  readonly #goals: GoalLedger;

  constructor(path: string, goals: GoalLedger) {
    this.#goals = goals;
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS experience_revision (
          owner TEXT NOT NULL, role TEXT NOT NULL, bot TEXT NOT NULL, id TEXT NOT NULL,
          revision INTEGER NOT NULL, origin_project TEXT NOT NULL, proposed_by TEXT NOT NULL,
          value TEXT NOT NULL, PRIMARY KEY (owner, role, bot, id, revision)
        ) STRICT;
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void { this.#db.close(); }

  propose(actor: CoreActor, profile: ProfileIdentity, proposal: CandidateExperience): void {
    this.#authorize(actor, profile, "produce");
    if (!sameProfile(proposal, profile) || proposal.source.ownerId !== actor.ownerId || proposal.state !== "candidate"
      || ![proposal.id, proposal.statement, proposal.source.goalId].every(validArchiveReference)
      || !isSha256(proposal.source.candidateSha256) || !Number.isSafeInteger(proposal.source.revision)
      || proposal.source.revision < 1 || (proposal.scope.kind !== "project" && proposal.scope.kind !== "role")
      || (proposal.scope.kind === "project" && proposal.scope.projectId !== actor.projectId)) {
      throw new CoreDenied("Invalid experience proposal scope");
    }
    const inserted = this.#db.prepare(`INSERT INTO experience_revision VALUES (?,?,?,?,1,?,?,?)
      ON CONFLICT DO NOTHING`).run(proposal.ownerId, proposal.roleId, proposal.botId, proposal.id,
      actor.projectId, actor.principalId, JSON.stringify(proposal));
    if (inserted.changes === 0) {
      const first = this.#db.prepare(`SELECT value,origin_project,proposed_by FROM experience_revision
        WHERE owner=? AND role=? AND bot=? AND id=? AND revision=1`)
        .get(proposal.ownerId, proposal.roleId, proposal.botId, proposal.id);
      if (first?.value !== JSON.stringify(proposal) || first.origin_project !== actor.projectId
        || first.proposed_by !== actor.principalId) throw new CoreConflict("Experience ID already used");
    }
  }

  verify(actor: CoreActor, key: ExperienceKey, evidenceId: EvidenceId): void {
    this.#authorize(actor, key, "evaluate");
    const prior = this.#current(actor, key);
    if (prior.record.state === "verified" && prior.record.evidenceId === evidenceId) return;
    if (prior.record.state !== "candidate" || prior.proposedBy === actor.principalId
      || !this.#goals.hasAcceptedEvidence(actor, prior.record.source, evidenceId)) {
      throw new CoreDenied("Independent verified evidence is required");
    }
    this.#append(key, prior, { ...prior.record, state: "verified", evidenceId });
  }

  withdraw(actor: CoreActor, key: ExperienceKey, reason: string): void {
    this.#authorize(actor, key, "manage");
    if (!validArchiveReference(reason)) throw new TypeError("Withdrawal reason required");
    const prior = this.#current(actor, key);
    if (prior.record.state === "withdrawn") {
      if (prior.record.reason !== reason) throw new CoreConflict("Experience was already withdrawn");
      return;
    }
    const { id, ownerId, roleId, botId, scope, statement, source } = prior.record;
    this.#append(key, prior, { id, ownerId, roleId, botId, scope, statement, source, state: "withdrawn", reason });
  }

  listVerified(actor: CoreActor, profile: ProfileIdentity, roleReuse = false): readonly ExperienceRecord[] {
    this.#authorize(actor, profile, "read");
    if (profile.roleId === "ot") return [];
    return this.#db.prepare(`SELECT entry.value FROM experience_revision AS entry
      WHERE entry.owner=? AND entry.role=? AND entry.bot=? AND entry.revision=(
        SELECT max(newer.revision) FROM experience_revision AS newer
        WHERE newer.owner=entry.owner AND newer.role=entry.role AND newer.bot=entry.bot AND newer.id=entry.id
      ) ORDER BY entry.id`).all(profile.ownerId, profile.roleId, profile.botId)
      .map(({ value }) => this.#read(value))
      .filter((record) => matchesExperienceScope(record, actor, profile, roleReuse));
  }

  // 소유자가 기억을 열람·정정·사용 금지할 수 있도록 이 프로젝트에서 만든 경험의 최신 상태를 모두 돌려준다.
  listCurrent(actor: CoreActor, profile: ProfileIdentity): readonly ExperienceRecord[] {
    this.#authorize(actor, profile, "read");
    return this.#db.prepare(`SELECT entry.value FROM experience_revision AS entry
      WHERE entry.owner=? AND entry.role=? AND entry.bot=? AND entry.origin_project=? AND entry.revision=(
        SELECT max(newer.revision) FROM experience_revision AS newer
        WHERE newer.owner=entry.owner AND newer.role=entry.role AND newer.bot=entry.bot AND newer.id=entry.id
      ) ORDER BY entry.id`).all(profile.ownerId, profile.roleId, profile.botId, actor.projectId)
      .map(({ value }) => this.#read(value));
  }

  #current(actor: CoreActor, key: ExperienceKey) {
    const row = this.#db.prepare(`SELECT revision,origin_project,proposed_by,value FROM experience_revision
      WHERE owner=? AND role=? AND bot=? AND id=? ORDER BY revision DESC LIMIT 1`)
      .get(key.ownerId, key.roleId, key.botId, key.id);
    if (!row || row.origin_project !== actor.projectId || typeof row.revision !== "number"
      || typeof row.proposed_by !== "string") throw new CoreDenied("Experience does not belong to this project");
    return { revision: row.revision, origin: actor.projectId, proposedBy: row.proposed_by, record: this.#read(row.value) };
  }

  #append(key: ExperienceKey, prior: { revision: number; origin: string; proposedBy: string }, record: ExperienceRecord): void {
    const inserted = this.#db.prepare(`INSERT INTO experience_revision VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(key.ownerId, key.roleId, key.botId, key.id, prior.revision + 1,
      prior.origin, prior.proposedBy, JSON.stringify(record));
    if (inserted.changes === 0) throw new CoreConflict("Experience was updated by another caller");
  }

  #authorize(actor: CoreActor, profile: ProfileIdentity, permission: "produce" | "evaluate" | "manage" | "read"): void {
    if (actor.ownerId !== profile.ownerId || !actor.permissions.includes(permission)
      || ![actor.ownerId, actor.projectId, actor.principalId, profile.botId].every(validArchiveReference)) {
      throw new CoreDenied("Caller cannot access this experience");
    }
  }

  // This is an internal SQLite representation written exclusively by the ledger.
  #read(value: unknown): ExperienceRecord {
    if (typeof value !== "string") throw new Error("Invalid experience row");
    return JSON.parse(value);
  }
}
