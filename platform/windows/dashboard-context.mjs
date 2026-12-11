// Windows 운영 원장과 소유자 인증을 대시보드에 연결한다.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bindWindowsOwnerNas } from "./bind-owner-nas.mts";
import { windowsServeGate } from "./serve-gate.mjs";
import { tailscaleViewerIdentity } from "../macos/work-reader.mts";
import { observeCoreBuilds } from "../macos/work-versions.mjs";

export { loopbackPeerPid, tailscaleServicePid, windowsServeGate } from "./serve-gate.mjs";

const read = path => JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/u,""));

export function windowsDashboardSelection(directory) {
  const {active}=read(join(directory,"active.json"));
  if (typeof active?.directory!=="string" || !/^dashboard-(?:v|local-)[a-z0-9.-]+$/u.test(active.directory))
    return null;
  const manifest=read(join(directory,"releases",active.directory,"packages/viewer/workspace/version.json"));
  return manifest.version===active.version && manifest.build===active.build ? manifest : null;
}

export function openWindowsDashboard(configPath, settingsPath) {
  const config = read(configPath);
  const settings = read(settingsPath);
  config.origin = settings.origin;
  config.viewer = { ...config.viewer, port:settings.port };
  config.orcaIntake = { ...config.report, secretaryBot:config.producerId,
    orcaExecutable:settings.orcaExecutable, workspaceBots:config.roleProfiles?.map(role=>role.botId) };
  return {
    config,
    ownerAuth:"tailscale-serve",
    legacyHost:settings.legacyOrigin ? new URL(settings.legacyOrigin).host : undefined,
    stateDirectory:dirname(settingsPath),
    orcaData:join(process.env.APPDATA,"orca"),
    binding:bindWindowsOwnerNas(config,config.nas),
    acceptsSocket:windowsServeGate(settings.port),
    authenticate:tailscaleViewerIdentity(config),
    coreBuilds:()=>observeCoreBuilds(dirname(configPath),settings.coreInstall,"win32",settings.coreViewerPort),
    dashboardSelection:()=>windowsDashboardSelection(dirname(settingsPath)),
  };
}
