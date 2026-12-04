// Windows 운영 원장과 소유자 인증을 대시보드에 연결한다.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bindWindowsOwnerNas } from "./bind-owner-nas.mts";
import { tailscaleViewerIdentity } from "../macos/work-reader.mts";

export function openWindowsDashboard(configPath, settingsPath) {
  const read = path => JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/u,""));
  const config = read(configPath);
  const settings = read(settingsPath);
  config.origin = settings.origin;
  config.viewer = { ...config.viewer, port:settings.port };
  config.orcaIntake = { ...config.report, secretaryBot:config.producerId,
    orcaExecutable:settings.orcaExecutable, workspaceBots:config.roleProfiles?.map(role=>role.botId) };
  const tailnetIdentity = tailscaleViewerIdentity(config);
  const login = config.viewer.login.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(config.viewer.passwordSha256)) throw Error("Invalid Windows viewer password digest");
  const expected = Buffer.from(config.viewer.passwordSha256,"hex");
  return {
    config,
    stateDirectory:dirname(settingsPath),
    orcaData:join(process.env.APPDATA,"orca"),
    binding:bindWindowsOwnerNas(config,config.nas),
    isOwner:request=>request.headers.get("tailscale-user-login")?.toLowerCase()===login,
    async authenticate(request) {
      const identity=await tailnetIdentity(request);
      const header=request.headers.get("authorization") ?? "";
      if (!identity || !header.startsWith("Basic ")) return null;
      const provided=Buffer.from(header.slice(6),"base64").toString("utf8");
      if (!provided.startsWith("agent-one:")) return null;
      return timingSafeEqual(expected,createHash("sha256").update(provided.slice(10)).digest()) ? identity : null;
    },
    coreVersion() {
      const {active}=read(join(settings.coreInstall,"installation.json"));
      if (!/^[a-f0-9]{64}$/.test(active)) return undefined;
      const {handoff}=read(join(settings.coreInstall,"releases",active,"windows-release.json"));
      return {build:handoff.coreCommit?.slice(0,7)};
    },
  };
}
