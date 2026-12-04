// Windows 운영 원장과 소유자 인증을 대시보드에 연결한다.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { bindWindowsOwnerNas } from "./bind-owner-nas.mts";
import { tailscaleViewerIdentity } from "../macos/work-reader.mts";

const inspect = promisify(execFile);
const inspectPeer = [
  "$ErrorActionPreference='Stop'",
  "$connection=Get-NetTCPConnection -State Established -LocalAddress 127.0.0.1 -RemoteAddress 127.0.0.1 -LocalPort ([int]$env:AGENT_ONE_SERVE_PEER_PORT) -RemotePort ([int]$env:AGENT_ONE_DASHBOARD_PORT)",
  "$service=Get-CimInstance Win32_Service -Filter \"Name='Tailscale' AND State='Running'\"",
  "$peer=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $connection.OwningProcess)",
  "if($service.ProcessId -and $peer.Name -ieq 'tailscaled.exe' -and ($peer.ProcessId -eq $service.ProcessId -or $peer.ParentProcessId -eq $service.ProcessId)){[Console]::Write('serve')}",
].join("; ");

async function ownsServeConnection(peerPort, dashboardPort) {
  const powershell=join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
  const {stdout}=await inspect(powershell,["-NoProfile","-NonInteractive","-Command",inspectPeer],{
    env:{...process.env,AGENT_ONE_SERVE_PEER_PORT:String(peerPort),AGENT_ONE_DASHBOARD_PORT:String(dashboardPort)},
    windowsHide:true,timeout:5500,maxBuffer:16*1024,
  });
  return stdout==="serve";
}

export function windowsServeGate(port, check=ownsServeConnection) {
  const sockets=new WeakMap();
  return async socket => {
    if (socket.remoteAddress!=="127.0.0.1" || !Number.isInteger(socket.remotePort)) return false;
    if (!sockets.has(socket)) sockets.set(socket,check(socket.remotePort,port).catch(()=>false));
    return sockets.get(socket);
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
  return {
    config,
    ownerAuth:"tailscale-serve",
    legacyHost:settings.legacyOrigin ? new URL(settings.legacyOrigin).host : undefined,
    stateDirectory:dirname(settingsPath),
    orcaData:join(process.env.APPDATA,"orca"),
    binding:bindWindowsOwnerNas(config,config.nas),
    acceptsSocket:windowsServeGate(settings.port),
    authenticate:tailscaleViewerIdentity(config),
    coreVersion() {
      const {active}=read(join(settings.coreInstall,"installation.json"));
      if (!/^[a-f0-9]{64}$/.test(active)) return undefined;
      const {handoff}=read(join(settings.coreInstall,"releases",active,"windows-release.json"));
      return {build:handoff.coreCommit?.slice(0,7)};
    },
  };
}
