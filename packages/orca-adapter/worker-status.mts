import type { ExecutionReceipt, ExecutionResult } from "../../contracts/integration-draft.mts";
import { result, type CallOrca } from "./cli.mts";

// Recover the status of an already recorded dispatch. Never create or reassign a worker here.
export async function lookupKnownWorker(call: CallOrca, known: ExecutionReceipt): Promise<ExecutionResult> {
  const receipt = structuredClone(known);
  const unresolved = { kind: "unknown", operationRef: receipt.operationRef,
    reason: "Original dispatch status could not be corroborated" } as const;
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(receipt.dispatchId)) return unresolved;
  try {
    const worker = result(await call(["orchestration", "worker-show", "--environment", "local",
      "--dispatch", receipt.dispatchId, "--json"]));
    if (worker?.dispatchId !== receipt.dispatchId || worker.runId !== receipt.runId || worker.taskId !== receipt.taskId) {
      return unresolved;
    }
    const state = worker.state;
    if (worker.stage === "settled" && (state === "succeeded" || state === "failed" || state === "cancelled")) {
      return { kind: "ok", value: { ...receipt, worker: { state: "settled", outcome: state } } };
    }
    if (worker.stage !== "settled" && state === "ready") {
      return { kind: "ok", value: { ...receipt, worker: { state: "active" } } };
    }
  } catch {
    // Keep the original reference when the runtime or response is unavailable.
  }
  return unresolved;
}
