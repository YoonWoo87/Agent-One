import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { confirmOwnerArchive, sha256, validArchiveReference, type ArchivePort } from "../../contracts/archive-v1.mts";
import { isSha256, type Candidate, type Evidence, type EvidenceId, type GoalContract, type GoalId, type OtVerdict } from "../../contracts/draft.mts";
import type { AcceptanceDecision, AcceptanceInput, CallerContext, FixedReport } from "../../contracts/integration-draft.mts";
import { assessmentBlock, currentEvidenceProjection, hasDocumentedOtCitations, isDocumentedPass, isOtEvidence, sameCandidate } from "./assessment.mts";
import { schema } from "./schema.mts";

type Permission = "manage" | "produce" | "evaluate" | "accept" | "read";
export type CoreActor = CallerContext & { permissions: readonly Permission[] };
type Row = Record<string, SQLOutputValue>;
type ArchiveProof = NonNullable<AcceptanceInput["archive"]>;
export type CoreDecision = AcceptanceDecision | (Candidate & { state: "blocked"; reason: "blocking-defects" });
export type ReportDispatch = { report: FixedReport; bytes: Uint8Array; operationRef: string };
export type ReportClaim = ReportDispatch & (
  | { action: "send" | "lookup" }
  | { action: "done"; receiptRef: string }
);

function isPrincipal(value: unknown): value is CoreActor["principalId"] {
  return typeof value === "string" && validArchiveReference(value);
}

export function goalBaselineValue(goal: GoalContract): string {
  if (!Array.isArray(goal.requiredTestIds) || ![goal.goalId, goal.objective, ...goal.requiredTestIds].every(validArchiveReference)
    || !Number.isSafeInteger(goal.revision) || goal.revision < 1
    || !goal.requiredTestIds.length || new Set(goal.requiredTestIds).size !== goal.requiredTestIds.length
    || typeof goal.archiveRequired !== "boolean") {
    throw new TypeError("Invalid goal baseline");
  }
  return JSON.stringify({
    ownerId: goal.ownerId, goalId: goal.goalId, revision: goal.revision, objective: goal.objective,
    requiredTestIds: goal.requiredTestIds, archiveRequired: goal.archiveRequired,
  });
}

export class CoreConflict extends Error {}
export class CoreDenied extends Error {}

// This ledger is internal. The integration supplies an authenticated actor and keeps its DB on local storage.
export class GoalLedger {
  readonly #db: DatabaseSync;

  constructor(path: string | DatabaseSync) {
    this.#db = typeof path === "string" ? new DatabaseSync(path) : path;
    try {
      this.#db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      this.#db.exec(schema);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void { this.#db.close(); }

  recordGoal(actor: CoreActor, goal: GoalContract, expectedRevision: number): void {
    this.#authorize(actor, goal.ownerId, "manage");
    const value = goalBaselineValue(goal);
    this.#write(() => {
      const prior = this.#goal(actor, goal.goalId);
      if (prior?.value === value) return;
      if ((prior?.revision ?? 0) !== expectedRevision || goal.revision !== expectedRevision + 1) {
        throw new CoreConflict("Goal revision changed");
      }
      if (prior && !this.#db.prepare(`SELECT 1 FROM core_goal_revision_receipt
        WHERE owner=? AND project=? AND goal=? AND revision=? AND previous_value=? AND approved_value=?`)
        .get(actor.ownerId, actor.projectId, goal.goalId, goal.revision, prior.value, value))
        throw new CoreConflict("A new baseline requires verified owner approval from the original Item");
      this.#db.prepare("INSERT INTO core_goal VALUES (?,?,?,?,?)")
        .run(actor.ownerId, actor.projectId, goal.goalId, goal.revision, value);
    });
  }

  recordCandidate(actor: CoreActor, candidate: Candidate, environment: string): void {
    this.#authorize(actor, candidate.ownerId, "produce");
    if (!isSha256(candidate.candidateSha256) || !validArchiveReference(environment)) throw new TypeError("Invalid candidate");
    this.#write(() => {
      this.#requireGoal(actor, candidate);
      const current = this.#candidate(actor, candidate);
      if (current?.hash === candidate.candidateSha256) {
        if (current.producer === actor.principalId && current.environment === environment) return;
        throw new CoreConflict("Candidate identity has changed");
      }
      if (current && this.#acceptance(current.sequence)) throw new CoreConflict("Accepted revision is immutable");
      const prior = this.#db.prepare(`SELECT sequence FROM core_candidate
        WHERE owner=? AND project=? AND goal=? AND revision=? AND hash=?`)
        .get(actor.ownerId, actor.projectId, candidate.goalId, candidate.revision, candidate.candidateSha256);
      if (prior) throw new CoreConflict("Candidate has been superseded");
      this.#db.prepare(`INSERT INTO core_candidate (owner,project,goal,revision,hash,producer,environment)
        VALUES (?,?,?,?,?,?,?)`).run(actor.ownerId, actor.projectId, candidate.goalId, candidate.revision,
        candidate.candidateSha256, actor.principalId, environment);
    });
  }

  isCurrentArchiveCandidate(actor: CoreActor, candidate: Candidate): boolean {
    this.#authorize(actor, candidate.ownerId, "produce");
    if (this.#goal(actor, candidate.goalId)?.revision !== candidate.revision) return false;
    const current = this.#candidate(actor, candidate);
    return current?.producer === actor.principalId && current.hash === candidate.candidateSha256;
  }

  recordEvidence(actor: CoreActor, evidence: Evidence): void {
    const permission = evidence.testId.startsWith("ot:") ? "evaluate" : "produce";
    this.#authorize(actor, evidence.ownerId, permission);
    if (actor.principalId !== evidence.submittedBy) throw new CoreDenied("Evidence author does not match caller");
    if (![evidence.id, evidence.testId, evidence.sourceRef].every(validArchiveReference)
      || typeof evidence.expected !== "string" || typeof evidence.observed !== "string"
      || (evidence.supersedesEvidenceId !== undefined && !validArchiveReference(evidence.supersedesEvidenceId))
      || !["PASS", "FAIL", "UNPROVEN", "NOT_RUN"].includes(evidence.verdict)) throw new TypeError("Invalid evidence");
    this.#write(() => {
      const current = this.#requireCurrent(actor, evidence);
      if (current.environment !== evidence.environment) throw new CoreConflict("Evidence environment differs");
      if (permission === "evaluate" && current.producer === actor.principalId) {
        throw new CoreDenied("Producer cannot submit independent OT evidence");
      }
      const prior = this.#db.prepare("SELECT value FROM core_evidence WHERE candidate=? AND id=?")
        .get(current.sequence, evidence.id);
      const value = JSON.stringify(evidence);
      if (prior?.value === value) return;
      this.#requireOpen(current.sequence);
      if (prior) throw new CoreConflict("Evidence ID already belongs to different evidence");
      if (evidence.verdict === "PASS" && !isDocumentedPass(evidence)) {
        throw new TypeError("PASS evidence requires an expected and observed outcome");
      }
      if (evidence.supersedesEvidenceId !== undefined) {
        if (evidence.verdict !== "PASS" || !isDocumentedPass(evidence)) {
          throw new TypeError("Only documented PASS evidence can supersede an earlier UNPROVEN or NOT_RUN record");
        }
        const target = this.#db.prepare("SELECT value FROM core_evidence WHERE candidate=? AND id=?")
          .get(current.sequence, evidence.supersedesEvidenceId);
        if (!target) throw new CoreConflict("Follow-up evidence must cite a prior UNPROVEN or NOT_RUN record on this candidate");
        const previous = this.#json<Evidence>(target);
        if (previous.submittedBy === actor.principalId) {
          throw new CoreConflict("Follow-up evidence must be submitted by a different principal");
        }
        if ((previous.verdict !== "UNPROVEN" && previous.verdict !== "NOT_RUN")
          || previous.testId !== evidence.testId || previous.expected !== evidence.expected) {
          throw new CoreConflict("Follow-up evidence must match the prior UNPROVEN or NOT_RUN record's testId and expected outcome");
        }
      }
      this.#db.prepare("INSERT INTO core_evidence VALUES (?,?,?)").run(current.sequence, evidence.id, value);
    });
  }

  #authorizeOt(actor: CoreActor, ot: OtVerdict): void {
    this.#authorize(actor, ot.ownerId, "evaluate");
    if (actor.principalId !== ot.evaluatorId) throw new CoreDenied("OT evaluator does not match caller");
    if (!ot.evidenceIds.length || !ot.evidenceIds.every(validArchiveReference)
      || !["PASS", "FAIL", "UNPROVEN", "NOT_RUN"].includes(ot.verdict)) throw new TypeError("Invalid OT verdict");
  }

  #evidenceFor(sequence: number): Evidence[] {
    return this.#db.prepare("SELECT value FROM core_evidence WHERE candidate=? ORDER BY id")
      .all(sequence).map(row => this.#json<Evidence>(row));
  }

  #checkOtPass(actor: CoreActor, ot: OtVerdict, evidence: Evidence[]): void {
    if (ot.verdict !== "PASS") return;
    if (!hasDocumentedOtCitations(ot, evidence)) {
      throw new CoreConflict("A PASS verdict requires documented independent OT evidence");
    }
    if (this.#openFailedTests(actor, ot, evidence, ot.evidenceIds).length) {
      throw new CoreConflict("Failed tests require current, cited retest evidence before OT passes");
    }
  }

  checkOt(actor: CoreActor, ot: OtVerdict): void {
    this.#authorizeOt(actor, ot);
    const current = this.#requireCurrent(actor, ot);
    if (current.producer === actor.principalId) throw new CoreDenied("Producer cannot act as independent evaluator");
    this.#requireOpen(current.sequence);
    this.#checkOtPass(actor, ot, this.#evidenceFor(current.sequence));
  }

  recordOt(actor: CoreActor, ot: OtVerdict): void {
    this.#authorizeOt(actor, ot);
    this.#write(() => {
      const current = this.#requireCurrent(actor, ot);
      if (current.producer === actor.principalId) throw new CoreDenied("Producer cannot act as independent evaluator");
      const prior = this.#db.prepare("SELECT value FROM core_ot WHERE candidate=?").get(current.sequence);
      const value = JSON.stringify(ot);
      if (prior?.value === value) return;
      this.#requireOpen(current.sequence);
      const evidence = this.#evidenceFor(current.sequence);
      if (prior) {
        const previous = this.#json<OtVerdict>(prior);
        const correctsBlankPass = ot.verdict === "PASS" && previous.verdict === "PASS"
          && previous.evaluatorId === ot.evaluatorId && evidence.some(entry =>
            previous.evidenceIds.includes(entry.id) && isOtEvidence(entry, previous)
            && entry.verdict === "PASS" && !isDocumentedPass(entry));
        if (!correctsBlankPass) throw new CoreConflict("Independent verdict already exists for this candidate");
      }
      this.#checkOtPass(actor, ot, evidence);
      this.#db.prepare(`INSERT INTO core_ot VALUES (?,?)
        ON CONFLICT(candidate) DO UPDATE SET value=excluded.value`).run(current.sequence, value);
    });
  }

  #openFailedTests(actor: CoreActor, candidate: Candidate, current: Evidence[], citations?: readonly EvidenceId[]) {
    const previous = this.#db.prepare(`SELECT DISTINCT json_extract(e.value,'$.testId') AS test
      FROM core_evidence e JOIN core_candidate c ON c.sequence=e.candidate
      WHERE c.owner=? AND c.project=? AND c.goal=? AND c.revision=?
      AND json_extract(e.value,'$.verdict')='FAIL'`).all(actor.ownerId,actor.projectId,candidate.goalId,candidate.revision);
    const projected = currentEvidenceProjection(current);
    return previous.filter(({test}) => !projected.some(e=>e.testId===test && isDocumentedPass(e)
        && (!e.testId.startsWith("ot:") || citations?.includes(e.id)))
      || projected.some(e=>e.testId===test && e.verdict!=="PASS"));
  }

  recordDefectReview(actor: CoreActor, candidate: Candidate, unresolved: number): void {
    this.#authorize(actor, candidate.ownerId, "manage");
    if (!Number.isSafeInteger(unresolved) || unresolved < 0) throw new TypeError("Invalid unresolved defect count");
    this.#write(() => {
      const current = this.#requireCurrent(actor, candidate);
      this.#requireOpen(current.sequence);
      this.#db.prepare(`INSERT INTO core_defect_review VALUES (?,?)
        ON CONFLICT(candidate) DO UPDATE SET unresolved=excluded.unresolved`).run(current.sequence, unresolved);
    });
  }

  async evaluate(
    caller: CoreActor, target: Candidate, archive?: ArchiveProof & { port: ArchivePort },
    originals?: readonly string[], readyForAcceptance?: () => boolean, preparedOt?: () => OtVerdict | undefined,
  ): Promise<CoreDecision> {
    const actor = structuredClone(caller);
    const candidate = { ...target };
    this.#authorize(actor, candidate.ownerId, "accept");
    const goal = this.#requireGoal(actor, candidate);
    const initial = this.#requireCurrent(actor, candidate);
    const alreadyAccepted = this.#acceptance(initial.sequence);
    if (alreadyAccepted) {
      return { ...candidate, state: "accepted", acceptanceRef: this.#text(alreadyAccepted, "reference") };
    }
    const proofSnapshot = archive && structuredClone({ request: archive.request, receipt: archive.receipt });
    const archiveVerified = Boolean(goal.archiveRequired && archive && proofSnapshot
      && sameCandidate(candidate, proofSnapshot.request.manifest)
      && await confirmOwnerArchive(archive.port, proofSnapshot.request, proofSnapshot.receipt));
    return this.#write(() => {
      const goal = this.#requireGoal(actor, candidate);
      const current = this.#requireCurrent(actor, candidate);
      const prior = this.#acceptance(current.sequence);
      if (prior) return { ...candidate, state: "accepted", acceptanceRef: this.#text(prior, "reference") };
      const evidence = this.#evidenceFor(current.sequence);
      const otRow = this.#db.prepare("SELECT value FROM core_ot WHERE candidate=?").get(current.sequence);
      const ot = preparedOt ? preparedOt() : otRow ? this.#json<OtVerdict>(otRow) : undefined;
      const blocked = assessmentBlock({ goal, candidate, producerId: current.producer, evidence, ot }, archiveVerified);
      if (blocked) return blocked;
      // A failed test on a superseded build still needs its own passing rerun.
      if (this.#openFailedTests(actor,candidate,evidence,ot?.evidenceIds).length) {
        return { ...candidate, state: "blocked", reason: "blocking-defects" };
      }
      const defects = this.#db.prepare("SELECT unresolved FROM core_defect_review WHERE candidate=?")
        .get(current.sequence);
      if (defects?.unresolved !== 0 || (readyForAcceptance && !readyForAcceptance())) return { ...candidate, state: "blocked", reason: "blocking-defects" };

      const acceptanceRef = randomUUID();
      const proof = JSON.stringify({ evidenceIds: evidence.map(({ id }) => id), ot,
        archive: archiveVerified ? proofSnapshot?.receipt : null, acceptedBy: actor.principalId });
      const report = JSON.stringify({
        goalId: candidate.goalId, revision: candidate.revision, candidateSha256: candidate.candidateSha256,
        objective: goal.objective, acceptanceRef, verdict: "PASS", ...(originals ? { originals } : {}),
      });
      const digest = sha256(new TextEncoder().encode(report));
      if (preparedOt && ot) this.#db.prepare(`INSERT INTO core_ot VALUES (?,?)
        ON CONFLICT(candidate) DO UPDATE SET value=excluded.value`).run(current.sequence, JSON.stringify(ot));
      this.#db.prepare("INSERT INTO core_acceptance VALUES (?,?,?,?,?)")
        .run(current.sequence, acceptanceRef, proof, report, digest);
      this.#db.prepare("INSERT INTO core_report_outbox (candidate, operation_ref, state) VALUES (?,?,'pending')")
        .run(current.sequence, `report:${acceptanceRef}`);
      return { ...candidate, state: "accepted", acceptanceRef };
    });
  }

  readReport(actor: CoreActor, candidate: Candidate): { report: FixedReport; bytes: Uint8Array } | undefined {
    this.#authorize(actor, candidate.ownerId, "read");
    const current = this.#requireCurrent(actor, candidate);
    const accepted = this.#acceptance(current.sequence);
    if (!accepted) return undefined;
    return this.#report(candidate, accepted);
  }

  hasAcceptedEvidence(actor: CoreActor, candidate: Candidate, evidenceId: EvidenceId): boolean {
    this.#authorize(actor, candidate.ownerId, "evaluate");
    const row = this.#db.prepare(`SELECT evidence.value
      FROM core_candidate AS source JOIN core_acceptance AS acceptance ON source.sequence=acceptance.candidate
      JOIN core_evidence AS evidence ON evidence.candidate=source.sequence
      WHERE source.owner=? AND source.project=? AND source.goal=? AND source.revision=? AND source.hash=?
        AND evidence.id=?`).get(actor.ownerId, actor.projectId, candidate.goalId, candidate.revision,
      candidate.candidateSha256, evidenceId);
    return !!row && this.#json<Evidence>(row).verdict === "PASS";
  }

  reportDeliveryState(actor: CoreActor, candidate: Candidate): unknown {
    this.#authorize(actor, candidate.ownerId, "accept");
    const current = this.#requireCurrent(actor, candidate);
    return this.#db.prepare("SELECT state FROM core_report_outbox WHERE candidate=?").get(current.sequence)?.state;
  }

  reportDeliveryRoute(actor: CoreActor, candidate: Candidate): string | undefined {
    this.#authorize(actor, candidate.ownerId, "accept");
    const current = this.#requireCurrent(actor, candidate);
    const route = this.#db.prepare("SELECT route FROM core_report_outbox WHERE candidate=?").get(current.sequence)?.route;
    return typeof route === "string" ? route : undefined;
  }

  claimReport(actor: CoreActor, candidate: Candidate, route: string): ReportClaim {
    this.#authorize(actor, candidate.ownerId, "accept");
    if (!validArchiveReference(route)) throw new TypeError("Invalid report route");
    return this.#write(() => {
      const current = this.#requireCurrent(actor, candidate);
      const accepted = this.#acceptance(current.sequence);
      const row = this.#db.prepare("SELECT operation_ref, route, state, receipt FROM core_report_outbox WHERE candidate=?")
        .get(current.sequence);
      if (!accepted || !row) throw new CoreConflict("No accepted report");
      const dispatch = { ...this.#report(candidate, accepted), operationRef: this.#text(row, "operation_ref") };
      if (row.state === "pending") {
        // Reserve the only send before any external effect. After a crash, lookup is the only safe action.
        this.#db.prepare("UPDATE core_report_outbox SET route=?, state='unknown' WHERE candidate=?")
          .run(route, current.sequence);
        return { ...dispatch, action: "send" };
      }
      if (row.route !== route) throw new CoreConflict("Report already belongs to a different route");
      if (row.state === "unknown") return { ...dispatch, action: "lookup" };
      if (row.state === "verified") return { ...dispatch, action: "done", receiptRef: this.#text(row, "receipt") };
      throw new Error("Invalid report outbox state");
    });
  }

  confirmReport(actor: CoreActor, operationRef: string, route: string, receiptRef: string): void {
    this.#authorize(actor, actor.ownerId, "accept");
    if (![operationRef, route, receiptRef].every(validArchiveReference)) throw new TypeError("Invalid report receipt");
    this.#write(() => {
      const row = this.#db.prepare(`SELECT outbox.state, outbox.receipt
        FROM core_report_outbox AS outbox JOIN core_candidate AS target ON target.sequence=outbox.candidate
        WHERE target.owner=? AND target.project=? AND outbox.operation_ref=? AND outbox.route=?`)
        .get(actor.ownerId, actor.projectId, operationRef, route);
      if (row?.state === "verified" && row.receipt === receiptRef) return;
      if (row?.state !== "unknown") throw new CoreConflict("Report receipt does not match its reservation");
      this.#db.prepare("UPDATE core_report_outbox SET state='verified', receipt=? WHERE operation_ref=?")
        .run(receiptRef, operationRef);
    });
  }

  #report(candidate: Candidate, accepted: Row): { report: FixedReport; bytes: Uint8Array } {
    const bytes = new TextEncoder().encode(this.#text(accepted, "report"));
    const reportSha256 = sha256(bytes);
    if (reportSha256 !== accepted.report_hash) throw new Error("Stored report hash differs");
    return { report: { ...candidate, acceptanceRef: this.#text(accepted, "reference"),
      reportSha256, delivery: "pending" }, bytes };
  }

  #authorize(actor: CoreActor, owner: CoreActor["ownerId"], permission: Permission): void {
    if (actor.ownerId !== owner || !actor.permissions.includes(permission)
      || ![owner, actor.projectId, actor.principalId].every(validArchiveReference)) {
      throw new CoreDenied("Caller is not authorized for this operation");
    }
  }

  #goal(actor: CoreActor, goalId: GoalId) {
    return this.#db.prepare(`SELECT revision,value FROM core_goal WHERE owner=? AND project=? AND goal=?
      ORDER BY revision DESC LIMIT 1`).get(actor.ownerId, actor.projectId, goalId);
  }

  #requireGoal(actor: CoreActor, candidate: Candidate): GoalContract {
    const row = this.#goal(actor, candidate.goalId);
    if (!row || row.revision !== candidate.revision) throw new CoreConflict("Goal is missing or revision is stale");
    return this.#json<GoalContract>(row);
  }

  #candidate(actor: CoreActor, candidate: Candidate) {
    const row = this.#db.prepare(`SELECT sequence, hash, producer, environment FROM core_candidate
      WHERE owner=? AND project=? AND goal=? AND revision=? ORDER BY sequence DESC LIMIT 1`)
      .get(actor.ownerId, actor.projectId, candidate.goalId, candidate.revision);
    if (!row) return undefined;
    if (typeof row.sequence !== "number" || !isPrincipal(row.producer)) throw new Error("Invalid candidate row");
    return { sequence: row.sequence, hash: row.hash, environment: row.environment, producer: row.producer };
  }

  #requireCurrent(actor: CoreActor, candidate: Candidate) {
    this.#requireGoal(actor, candidate);
    const current = this.#candidate(actor, candidate);
    if (!current || current.hash !== candidate.candidateSha256) throw new CoreConflict("Candidate is missing or stale");
    return current;
  }

  #acceptance(sequence: number) {
    return this.#db.prepare("SELECT reference, report, report_hash FROM core_acceptance WHERE candidate=?").get(sequence);
  }

  #requireOpen(sequence: number): void {
    if (this.#acceptance(sequence)) throw new CoreConflict("Accepted candidate is immutable");
  }

  #text(row: Row, column: string): string {
    const value = row[column];
    if (typeof value !== "string") throw new Error("Invalid ledger text");
    return value;
  }

  // These values are written exclusively by this ledger and are not an external JSON API.
  #json<T>(row: Row): T { return JSON.parse(this.#text(row, "value")); }

  #write<T>(operation: () => T): T {
    if (this.#db.isTransaction) return operation();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
