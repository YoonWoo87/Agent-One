import { spawn } from "node:child_process";

type Arguments = readonly string[];
export type CallOrca = (args: Arguments, bytes?: Uint8Array) => Promise<unknown>;

export function localOrca(executable: string, timeoutMs = 15_000): CallOrca {
  return (args, bytes) => new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Orca request timed out"));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdin.on("error", () => { /* Orca may close stdin on an early error. */ });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > 4 * 1024 * 1024) {
        child.kill();
        reject(new Error("Orca response exceeds the local read limit"));
      } else {
        chunks.push(chunk);
      }
    });
    child.once("close", () => {
      clearTimeout(timer);
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed);
      } catch {
        reject(new Error("Orca did not return a JSON receipt"));
      }
    });
    child.stdin.end(bytes);
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function result(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value) && value.ok === true && isRecord(value.result)) return value.result;
}

export async function lookupOrcaRequest(call: CallOrca, requestId: string): Promise<"completed" | "pending" | "unknown"> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestId)) throw new TypeError("Invalid Orca request ID");
  try {
    const state = result(await call(["orchestration", "request-show", "--environment", "local", "--request", requestId, "--json"]))?.state;
    if (state === "completed" || state === "pending") return state;
  } catch {
    // No authoritative response. Absence or failure does not prove non-delivery.
  }
  return "unknown";
}
