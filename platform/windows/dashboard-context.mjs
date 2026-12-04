// Windows 운영 원장과 소유자 인증을 대시보드에 연결한다.
import { createHash, pbkdf2, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { bindWindowsOwnerNas } from "./bind-owner-nas.mts";
import { tailscaleViewerIdentity } from "../macos/work-reader.mts";

const derive = promisify(pbkdf2);
const hex32 = /^[a-f0-9]{64}$/u;

export function dashboardIdentity(config, credentialPath) {
  const tailnetIdentity = tailscaleViewerIdentity(config);
  const verified = new WeakMap();
  async function authenticate(request) {
    const identity = await tailnetIdentity(request);
    const header = request.headers.get("authorization") ?? "";
    if (!identity || !/^Basic [a-z0-9+/]+={0,2}$/iu.test(header) || header.length > 800) return null;
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 1) return null;
    const provided = decoded.slice(0, separator), password = decoded.slice(separator + 1);
    if (Buffer.byteLength(password, "utf8") > 512) return null;
    let credential;
    try {
      credential = JSON.parse(readFileSync(credentialPath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT" || provided !== "agent-one" || !hex32.test(config.viewer.passwordSha256 ?? "")) return null;
      return timingSafeEqual(Buffer.from(config.viewer.passwordSha256, "hex"), createHash("sha256").update(password).digest()) ? identity : null;
    }
    if (credential?.schema !== 1 || credential.username !== provided ||
      !hex32.test(credential.salt ?? "") || !hex32.test(credential.verifier ?? "")) return null;
    const digest = await derive(password, Buffer.from(credential.salt, "hex"), 600_000, 32, "sha256");
    return timingSafeEqual(Buffer.from(credential.verifier, "hex"), digest) ? identity : null;
  }
  return request => {
    if (!verified.has(request)) verified.set(request, authenticate(request));
    return verified.get(request);
  };
}

export function openWindowsDashboard(configPath, settingsPath) {
  const read = path => JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/u,""));
  const config = read(configPath);
  const settings = read(settingsPath);
  config.origin = settings.origin;
  config.viewer = { ...config.viewer, port:settings.port };
  config.orcaIntake = { ...config.report, secretaryBot:config.producerId,
    orcaExecutable:settings.orcaExecutable, workspaceBots:config.roleProfiles?.map(role=>role.botId) };
  const login = config.viewer.login.toLowerCase();
  return {
    config,
    credentialSchema:1,
    stateDirectory:dirname(settingsPath),
    orcaData:join(process.env.APPDATA,"orca"),
    binding:bindWindowsOwnerNas(config,config.nas),
    isOwner:request=>request.headers.get("tailscale-user-login")?.toLowerCase()===login,
    authenticate:dashboardIdentity(config,join(dirname(settingsPath),"credentials.json")),
    coreVersion() {
      const {active}=read(join(settings.coreInstall,"installation.json"));
      if (!/^[a-f0-9]{64}$/.test(active)) return undefined;
      const {handoff}=read(join(settings.coreInstall,"releases",active,"windows-release.json"));
      return {build:handoff.coreCommit?.slice(0,7)};
    },
  };
}
