import { DatabaseSync } from "node:sqlite";
import { isAbsolute } from "node:path";
import { sha256, validArchiveReference } from "../../contracts/archive-v1.mts";
import { isSha256 } from "../../contracts/draft.mts";
import {
  sameProfile, type CallerContext, type ExecutionPortDraft, type ExecutionReceipt, type ExecutionRequest,
  type ExecutionResult, type ProfileIdentity,
} from "../../contracts/integration-draft.mts";
import { isRecord, result, type CallOrca } from "./cli.mts";
import { lookupKnownWorker } from "./worker-status.mts";

export type WorkerLaunchBinding = {
  caller: CallerContext;
  profile: ProfileIdentity;
  runId: string;
  taskId: string;
  senderHandle: string;
  workspacePath: string;
  agent: string;
  model?: string;
  effort?: string;
};

function nativeId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
}

function launchOption(value: unknown): value is string | undefined {
  return value === undefined
    || (typeof value === "string" && value.length > 0 && value.length <= 128 && !value.startsWith("-")
      && !/[\s\u0000-\u001f\u007f]/.test(value));
}

export class WorkerLaunchStore implements ExecutionPortDraft {
  readonly #db: DatabaseSync;
  readonly #binding: WorkerLaunchBinding;
  readonly #call: CallOrca;

  constructor(path: string, binding: WorkerLaunchBinding, call: CallOrca) {
    if (binding.effort !== undefined && binding.model === undefined) {
      throw new TypeError("Invalid Orca binding: --effort requires --model");
    }
    if (![binding.runId, binding.taskId, binding.senderHandle, binding.agent].every(nativeId)
      || !launchOption(binding.model) || !launchOption(binding.effort)
      || !validArchiveReference(binding.workspacePath) || !isAbsolute(binding.workspacePath)) {
      throw new TypeError("Invalid Orca binding");
    }
    this.#binding = structuredClone(binding);
    this.#call = call;
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS orca_launch (
          owner TEXT NOT NULL, project TEXT NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
          run TEXT NOT NULL, task TEXT NOT NULL, dispatch TEXT, model TEXT, effort TEXT,
          PRIMARY KEY(owner, project, operation), UNIQUE(run, task)
        ) STRICT;
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void { this.#db.close(); }

  async start(context: CallerContext, request: ExecutionRequest): Promise<ExecutionResult> {
    const caller = structuredClone(context);
    if (!this.#authorized(caller, request)) return { kind: "denied", reason: "Unauthorized launch binding" };
    const snapshot = structuredClone(request);
    const { runId, taskId, senderHandle, workspacePath, agent } = this.#binding;
    const reserved = this.#db.prepare(`INSERT INTO orca_launch (owner,project,operation,fingerprint,run,task)
      VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(caller.ownerId, caller.projectId,
      snapshot.operationRef, this.#fingerprint(snapshot), runId, taskId);
    if (reserved.changes === 0) return this.lookup(caller, snapshot);
    try {
      const args = ["orchestration", "worker-start", "--environment", "local",
        "--from", senderHandle, "--run", runId, "--task", taskId, "--worktree", `path:${workspacePath}`,
        "--agent", agent];
      if (this.#binding.model !== undefined) args.push("--model", this.#binding.model);
      if (this.#binding.effort !== undefined) args.push("--effort", this.#binding.effort);
      args.push("--timeout-ms", "35000", "--json");
      const observed = result(await this.#call(args));
      if (observed?.runId === runId && observed.taskId === taskId && nativeId(observed.dispatchId)) {
        this.#record(caller, snapshot, observed.dispatchId, observed.model, observed.effort);
      }
    } catch {
      // The reservation persists across process exit and no retry uses a new native launch.
    }
    return this.lookup(caller, snapshot);
  }

  async lookup(context: CallerContext, request: ExecutionRequest): Promise<ExecutionResult> {
    const caller = structuredClone(context);
    if (!this.#authorized(caller, request)) return { kind: "denied", reason: "Unauthorized launch binding" };
    const snapshot = structuredClone(request);
    const pending = { kind: "unknown", operationRef: snapshot.operationRef, reason: "Original launch is unresolved" } as const;
    const row = this.#db.prepare(`SELECT * FROM orca_launch WHERE owner=? AND project=? AND operation=?`)
      .get(caller.ownerId, caller.projectId, snapshot.operationRef);
    if (!row) {
      const reserved = this.#db.prepare("SELECT operation FROM orca_launch WHERE run=? AND task=?")
        .get(this.#binding.runId, this.#binding.taskId);
      return reserved ? { kind: "conflict", reason: "Task belongs to another operation" } : pending;
    }
    if (row.fingerprint !== this.#fingerprint(snapshot)) return { kind: "conflict", reason: "Launch binding has changed" };
    const { runId, taskId, senderHandle } = this.#binding;
    let dispatchId = row.dispatch;
    if (!nativeId(dispatchId)) {
      try {
        const dispatch = result(await this.#call(["orchestration", "dispatch-show", "--environment", "local",
          "--from", senderHandle, "--task", taskId, "--json"]))?.dispatch;
        if (!isRecord(dispatch) || dispatch.run_id !== runId || dispatch.task_id !== taskId
          || dispatch.creator_handle !== senderHandle || dispatch.retry_of_dispatch_id !== null
          || !nativeId(dispatch.id)) return pending;
        dispatchId = dispatch.id;
        this.#record(caller, snapshot, dispatchId);
      } catch {
        return pending;
      }
    }
    const receipt: ExecutionReceipt = {
      operationRef: snapshot.operationRef, runId, taskId, dispatchId,
      effective: typeof row.model === "string" && typeof row.effort === "string"
        ? { kind: "observed", model: row.model, effort: row.effort } : { kind: "unproven" },
      worker: { state: "active" },
    };
    return lookupKnownWorker(this.#call, receipt);
  }

  #authorized(caller: CallerContext, request: ExecutionRequest): boolean {
    const bound = this.#binding.caller;
    return caller.ownerId === bound.ownerId && caller.projectId === bound.projectId
      && caller.principalId === bound.principalId && request.candidate.ownerId === bound.ownerId
      && Number.isSafeInteger(request.candidate.revision) && request.candidate.revision > 0
      && isSha256(request.candidate.candidateSha256) && validArchiveReference(request.candidate.goalId)
      && validArchiveReference(request.operationRef) && sameProfile(request.profile, this.#binding.profile)
      && request.profile.ownerId === bound.ownerId;
  }

  #fingerprint(request: ExecutionRequest): string {
    const { runId, taskId, senderHandle, workspacePath, agent, model, effort } = this.#binding;
    const { goalId, revision, candidateSha256 } = request.candidate;
    const { roleId, botId } = request.profile;
    const options = model === undefined && effort === undefined ? [] : [model ?? "", effort ?? ""];
    return sha256(new TextEncoder().encode(JSON.stringify([runId, taskId, senderHandle, workspacePath, agent,
      ...options,
      this.#binding.caller.principalId, goalId, revision, candidateSha256, roleId, botId])));
  }

  #record(caller: CallerContext, request: ExecutionRequest, dispatchId: string, model?: unknown, effort?: unknown): void {
    const observed = typeof model === "string" && typeof effort === "string";
    this.#db.prepare(`UPDATE orca_launch SET dispatch=?, model=coalesce(?,model), effort=coalesce(?,effort)
      WHERE owner=? AND project=? AND operation=? AND (dispatch IS NULL OR dispatch=?)`)
      .run(dispatchId, observed ? model : null, observed ? effort : null,
        caller.ownerId, caller.projectId, request.operationRef, dispatchId);
  }
}
