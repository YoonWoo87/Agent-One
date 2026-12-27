// 검증된 Windows 환경을 공통 운영 MCP와 사설 원문 뷰어에 연결한다.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { bindWindowsOwnerNas } from "./bind-owner-nas.mts";
import { startPcCleanup } from "./pc-cleanup.mjs";
import { openRuntime } from "../../packages/runtime/runtime.mjs";
import { serveTools, startWakeReconciliation } from "../../packages/runtime/mcp.mjs";
import { compatibleOrca, probeOrcaReportRoute, resolveOrcaCaller } from "../../packages/orca-adapter/cli.mts";
import { updateLocalSettings } from "../../packages/orca-adapter/windows-local-settings.mjs";
import { createViewerProof, installedViewerRelease } from "../../packages/runtime/viewer-proof.mjs";

const viewerMount = "/agent-one-i02";
const viewerModeHeader = "x-agent-one-viewer";
const viewerMode = "windows-tailscale-owner-v1";
const ownerReady = "/__agent_one_viewer_owner";

function publicOriginal(href) {
  const url = new URL(href);
  url.pathname = viewerMount + url.pathname;
  return url.href;
}

// 개인 설정 폴더에 이 파일이 있는 동안 자료실에 연결하지 않는다. 실행 중인 프로그램도 바로 따르도록 매번 확인한다.
export const libraryPause = (directory) => () => existsSync(join(directory, "library-paused"));

export async function confirmLibrary(archive, paused) {
  const library = archive.sink.kind === "owner-local" ? "local" : "nas";
  if (paused()) return { library, smb: "paused" };
  if ((await archive.probe()).state !== "ready") {
    throw new Error(library === "local" ? "Windows local library could not be verified" : "Windows owner SMB connection could not be verified");
  }
  return { library, smb: library === "nas" ? "matched" : "not_used" };
}

function viewerIdentity(config) {
  const login = typeof config.viewer?.login === "string" ? config.viewer.login.trim().toLowerCase() : "";
  if (!login) throw new Error("Configure the Tailscale owner login");
  return async (request) => request.headers.get("tailscale-user-login")?.toLowerCase() === login
    ? { ownerId: config.ownerId, projectId: config.projectId, principalId: config.producerId }
    : null;
}

export function createWindowsViewerServer(config, runtime, proof) {
  const authenticate = viewerIdentity(config);
  const view = runtime.viewer(authenticate);
  return createServer(async (request, response) => {
    try {
      if (proof?.answer(request,response)) return;
      if (request.method === "GET" && request.url === "/__agent_one_local_health") {
        response.writeHead(200, { "cache-control": "no-store", [viewerModeHeader]: viewerMode }).end("ready");
        return;
      }
      if (!request.url?.startsWith("/")) {
        response.writeHead(404, { "cache-control": "no-store" }).end();
        return;
      }
      const path = request.url.startsWith(viewerMount + "/") ? request.url.slice(viewerMount.length) : request.url;
      const input = new Request(config.origin + path, { method: request.method, headers: request.headers });
      if (path === ownerReady && request.method === "HEAD") {
        if (await authenticate(input)) {
          response.writeHead(204, { "cache-control": "no-store", [viewerModeHeader]: viewerMode }).end();
        } else {
          response.writeHead(401, { "cache-control": "no-store" }).end();
        }
        return;
      }
      const result = await view(input);
      response.writeHead(result.status, Object.fromEntries(result.headers)).end(Buffer.from(await result.arrayBuffer()));
    } catch {
      if (!response.headersSent) response.writeHead(503, { "cache-control": "no-store" });
      response.end();
    }
  });
}

async function runViewer(config, runtime, port, directory, configPath) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("A registered viewer port is required");
  const proof=createViewerProof(directory,port,installedViewerRelease(resolve(import.meta.dirname,"../..")));
  const server = createWindowsViewerServer(config, runtime, proof);
  let stopWakes;
  let stopCleanup;
  const stop = () => server.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await new Promise((resolve, reject) => {
      server.once("close", resolve);
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        stopWakes = startWakeReconciliation(runtime);
        // NAS 소유자가 설정으로 켠 경우에만 끝난 작업 사본과 작업물을 NAS에 보관하고 정리한다.
        if (configPath) { try { stopCleanup = startPcCleanup(config, configPath); } catch (error) { console.error(`PC cleanup not started: ${error?.message ?? error}`); } }
        try { proof?.publish(); } catch { /* The viewer can still serve originals. */ }
      });
    });
  } finally {
    await stopWakes?.();
    stopCleanup?.();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function operate(configPath, mode, orcaExecutable, extra) {
  if (process.platform !== "win32" || !isAbsolute(configPath ?? "") || !isAbsolute(orcaExecutable ?? "")) {
    throw new Error("Run the verified Windows manager with a private configuration");
  }
  const config = { ...JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/u, "")), orcaExecutable };
  const policy = new URL("../../profiles/orca-session-policy.md", import.meta.url);
  const updateSettings = () => updateLocalSettings({ configPath, config, policy,
    roles: new URL("../../profiles/roles.json", import.meta.url), installPath: import.meta.dirname });
  const libraryPaused = libraryPause(dirname(configPath));
  const archive = bindWindowsOwnerNas({ ownerId: config.ownerId, libraryId: config.libraryId }, config.nas, libraryPaused);
  if (archive.kind !== "ok") throw new Error("Windows owner NAS binding unavailable");
  const runtime = openRuntime(config, dirname(configPath), {
    archive: archive.value, environment: "windows-native", publicOriginal, libraryPaused,
    ...(["producer","evaluator"].includes(mode) && await resolveOrcaCaller(compatibleOrca(orcaExecutable))),
  });
  try {
    if (["producer", "evaluator", "librarian"].includes(mode)) {
      if (mode === "producer" && existsSync(policy)) void updateSettings().catch(() => {
        process.stderr.write("Agent-One local settings update is pending; check the doctor report.\n");
      });
      await serveTools(runtime, mode);
    } else if (mode === "item-turn-end") {
      await runtime.reconcileItemTurn({ background: process.env.AGENT_ONE_BACKGROUND_WORK === "1" });
    } else if (mode === "viewer") {
      await runViewer(config, runtime, Number(extra[0]), dirname(configPath), configPath);
    } else if (mode === "doctor") {
      viewerIdentity(config);
      const library = await confirmLibrary(archive.value, libraryPaused);
      await probeOrcaReportRoute(compatibleOrca(orcaExecutable), config.report.runId);
      const localSettings = existsSync(policy) ? await updateSettings().catch(() => ({ state: "unconfirmed" })) : undefined;
      console.log(JSON.stringify({ orca: "reachable", ...library, reportInbox: "readable", database: "open", viewerConfig: "valid", localSettings }));
    } else if (mode === "revoke") {
      const [goal, revision] = extra;
      console.log(JSON.stringify({ revoked: runtime.revoke(goal, Number(revision)) }));
    } else {
      throw new Error("Choose producer, evaluator, librarian, viewer, doctor or revoke");
    }
  } finally {
    runtime.close();
  }
}

if (import.meta.main) {
  try {
    const [configPath, mode, orca, ...extra] = process.argv.slice(2);
    await operate(configPath, mode, orca, extra);
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : "Windows operations failed") + "\n");
    process.exitCode = 1;
  }
}
