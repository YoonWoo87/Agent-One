// 검증된 Windows 환경을 공통 운영 MCP와 사설 원문 뷰어에 연결한다.
import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute } from "node:path";
import { bindWindowsOwnerNas } from "./bind-owner-nas.mts";
import { openRuntime } from "../../packages/runtime/runtime.mjs";
import { serveTools } from "../../packages/runtime/mcp.mjs";

const viewerMount = "/agent-one-i02";

function publicOriginal(href) {
  const url = new URL(href);
  url.pathname = viewerMount + url.pathname;
  return url.href;
}

function viewerIdentity(config) {
  const { login, passwordSha256 } = config.viewer ?? {};
  if (typeof login !== "string" || !login.trim() || !/^[a-f0-9]{64}$/.test(passwordSha256)) {
    throw new Error("Use a private viewer login and password digest");
  }
  const expected = Buffer.from(passwordSha256, "hex");
  const isOwner = (value) => typeof value === "string" && value.toLowerCase() === login.toLowerCase();
  return {
    isOwner,
    async authenticate(request) {
      if (!isOwner(request.headers.get("tailscale-user-login"))) return null;
      const header = request.headers.get("authorization") ?? "";
      if (!header.startsWith("Basic ")) return null;
      const presented = Buffer.from(header.slice(6), "base64").toString("utf8");
      if (!presented.startsWith("agent-one:")
          || !timingSafeEqual(expected, createHash("sha256").update(presented.slice(10)).digest())) return null;
      return { ownerId: config.ownerId, projectId: config.projectId, principalId: config.producerId };
    },
  };
}

async function runViewer(config, runtime, port) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("A registered viewer port is required");
  const { authenticate, isOwner } = viewerIdentity(config);
  const view = runtime.viewer(authenticate);
  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/__agent_one_local_health") {
        response.writeHead(200, { "cache-control": "no-store" }).end("ready");
        return;
      }
      if (!request.url?.startsWith("/")) {
        response.writeHead(404, { "cache-control": "no-store" }).end();
        return;
      }
      const path = request.url.startsWith(viewerMount + "/") ? request.url.slice(viewerMount.length) : request.url;
      const result = await view(new Request(config.origin + path, { method: request.method, headers: request.headers }));
      const headers = Object.fromEntries(result.headers);
      if (result.status === 401 && isOwner(request.headers["tailscale-user-login"])) {
        headers["www-authenticate"] = 'Basic realm="Agent-One"';
      }
      response.writeHead(result.status, headers).end(Buffer.from(await result.arrayBuffer()));
    } catch {
      if (!response.headersSent) response.writeHead(503, { "cache-control": "no-store" });
      response.end();
    }
  });
  const stop = () => server.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await new Promise((resolve, reject) => {
      server.once("close", resolve);
      server.once("error", reject);
      server.listen(port, "127.0.0.1");
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function operate(configPath, mode, orcaExecutable, extra) {
  if (process.platform !== "win32" || !isAbsolute(configPath ?? "") || !isAbsolute(orcaExecutable ?? "")) {
    throw new Error("Run the verified Windows manager with a private configuration");
  }
  const config = { ...JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/u, "")), orcaExecutable };
  const archive = bindWindowsOwnerNas({ ownerId: config.ownerId, libraryId: config.libraryId }, config.nas);
  if (archive.kind !== "ok") throw new Error("Windows owner NAS binding unavailable");
  const runtime = openRuntime(config, dirname(configPath), { archive: archive.value, environment: "windows-native" });
  try {
    if (mode === "producer" || mode === "evaluator") {
      await serveTools({ async execute(...args) {
        const result = await runtime.execute(...args);
        return Array.isArray(result.links) ? { ...result, links: result.links.map(publicOriginal) } : result;
      } }, mode);
    } else if (mode === "viewer") {
      await runViewer(config, runtime, Number(extra[0]));
    } else if (mode === "doctor") {
      viewerIdentity(config);
      if ((await archive.value.probe()).state !== "ready") throw new Error("Windows owner SMB connection could not be verified");
      const orca = (...args) => JSON.parse(execFileSync(orcaExecutable, [...args, "--environment", "local", "--json"], {
        encoding: "utf8", timeout: 15000, windowsHide: true,
      }));
      if (!orca("status").ok) throw new Error("Local Orca runtime unavailable");
      const report = orca("orchestration", "inbox", "--terminal", "run:" + config.report.runId, "--limit", "1");
      if (!report.ok || !Array.isArray(report.result?.messages)) throw new Error("Orca report inbox unavailable");
      console.log(JSON.stringify({ orca: "reachable", smb: "matched", reportInbox: "readable", database: "open", viewerConfig: "valid" }));
    } else if (mode === "revoke") {
      const [goal, revision] = extra;
      console.log(JSON.stringify({ revoked: runtime.revoke(goal, Number(revision)) }));
    } else {
      throw new Error("Choose producer, evaluator, viewer, doctor or revoke");
    }
  } finally {
    runtime.close();
  }
}

try {
  const [configPath, mode, orca, ...extra] = process.argv.slice(2);
  await operate(configPath, mode, orca, extra);
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : "Windows operations failed") + "\n");
  process.exitCode = 1;
}
