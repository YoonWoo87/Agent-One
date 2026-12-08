import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";

type Arguments = readonly string[];
export type CallOrca = ((args: Arguments, bytes?: Uint8Array) => Promise<unknown>) & {
  prepare?: (args: Arguments) => Promise<Arguments>;
};

export function localOrca(executable: string, timeoutMs = 15_000): CallOrca {
  return async (args, bytes) => {
    try {
      return JSON.parse(await runOrca(executable, args, timeoutMs, bytes));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error("Orca did not return a JSON receipt");
    }
  };
}

function runOrca(executable: string, args: Arguments, timeoutMs: number, bytes?: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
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
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end(bytes);
  });
}

// Select an equivalent supported invocation before sending any operation.
export function negotiateOrcaCommand(args: Arguments, help: string): string[] {
  const command = cliCommand(args).join(" ");
  const flags = new Set([...help.matchAll(/(?<![\w-])--[a-z][a-z-]*(?![\w-])/gu)].map(match => match[0]));
  const adapted = [...args];
  if (command === "agent read" && !adapted[2]?.startsWith("--") && flags.has("--id")) adapted.splice(2, 0, "--id");
  if (command === "orchestration inbox" && !flags.has("--terminal") && flags.has("--run")) {
    const index = adapted.indexOf("--terminal");
    if (index >= 0 && /^run_[a-z0-9]+$/i.test(adapted[index + 1]?.slice(4) ?? "")
      && adapted[index + 1]?.startsWith("run:") && !adapted.includes("--run")) {
      adapted.splice(index, 2, "--run", adapted[index + 1]!.slice(4));
    }
  }
  // The Agent-One caller already checked this wake. New hosts also check the structured ID.
  if (command === "bot item set" && !flags.has("--wake-id")) {
    const index = adapted.indexOf("--wake-id");
    if (index >= 0) adapted.splice(index, 2);
  }
  const missing = adapted.filter(arg => knownOptions.has(arg) && !flags.has(arg));
  if (help.split(/\r?\n/u, 1)[0]?.trim() !== "orca " + command || missing.length) {
    throw new Error(`Unsupported local Orca contract for ${command}${missing.length ? ": " + missing.join(", ") : ""}`);
  }
  return adapted;
}

const knownOptions = new Set([
  "--environment", "--json", "--full", "--limit", "--run", "--from", "--terminal",
  "--task-title", "--spec-file", "--bot", "--to", "--task-id", "--chat", "--type",
  "--subject", "--body-file", "--id", "--status", "--result", "--objective",
  "--after", "--expected-version", "--note-file", "--comment-file", "--wake-id", "--session", "--name",
]);

function cliCommand(args: Arguments): string[] {
  return args.slice(0, args[0] === "status" ? 1 : args[0] === "bot" && args[1] === "item" ? 3 : 2);
}

export function compatibleOrca(executable: string, timeoutMs = 15_000): CallOrca {
  const call = localOrca(executable, timeoutMs);
  let executableIdentity = "";
  const help = new Map<string, Promise<string>>();
  const prepare = async (args: Arguments) => {
    const file = await stat(executable);
    const identity = `${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`;
    if (identity !== executableIdentity) {
      executableIdentity = identity;
      help.clear();
    }
    const command = cliCommand(args);
    const key = command.join(" ");
    let contract = help.get(key);
    if (!contract) {
      contract = runOrca(executable, [...command, "--help"], timeoutMs);
      help.set(key, contract);
    }
    try {
      return negotiateOrcaCommand(args, await contract);
    } catch (error) {
      if (help.get(key) === contract) help.delete(key);
      throw error;
    }
  };
  return Object.assign(async (args: Arguments, bytes?: Uint8Array) => call(await prepare(args), bytes), { prepare });
}

export async function probeOrcaReportRoute(call: CallOrca, runId: string): Promise<void> {
  const status = result(await call(["status", "--environment", "local", "--json"]));
  if (!isRecord(status?.runtime) || status.runtime.reachable !== true) throw new Error("Local Orca runtime unavailable");
  const inbox = result(await call(["orchestration", "inbox", "--environment", "local", "--terminal",
    "run:" + runId, "--limit", "1", "--full", "--json"]));
  if (!Array.isArray(inbox?.messages)) throw new Error("Orca report inbox unavailable");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function result(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value) && value.ok === true && isRecord(value.result)) return value.result;
}

export async function resolveOrcaCaller(callOrca: CallOrca, env: NodeJS.ProcessEnv = process.env) {
  const nativeSession = env.ORCA_AGENT_SESSION_ID?.trim();
  const terminalHandle = env.ORCA_TERMINAL_HANDLE?.trim();
  if (nativeSession || terminalHandle) return {callOrca, nativeSession, terminalHandle};
  // Ask for this process's own coordinator. A supplied --from, chat list or goal ID cannot prove the caller.
  const current = result(await callOrca(["orchestration","run-current","--environment","local","--full","--json"]).catch(()=>undefined));
  const handle = isRecord(current?.run) ? current.run.coordinator_handle : undefined;
  const match = typeof handle==="string" && /^orca_session_id:([a-z0-9-]{12,128})$/i.exec(handle);
  return {callOrca, nativeSession:match ? match[1] : undefined, terminalHandle};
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
