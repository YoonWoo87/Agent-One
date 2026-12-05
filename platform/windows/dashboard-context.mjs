// Windows 운영 원장과 소유자 인증을 대시보드에 연결한다.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { bindWindowsOwnerNas } from "./bind-owner-nas.mts";
import { tailscaleViewerIdentity } from "../macos/work-reader.mts";

const inspect = promisify(execFile);
export function loopbackPeerPid(output, peerPort, dashboardPort) {
  const local=`127.0.0.1:${peerPort}`, remote=`127.0.0.1:${dashboardPort}`;
  const matches=output.split(/\r?\n/u).map(line=>line.trim().split(/\s+/u))
    .filter(([protocol,source,destination,state])=>protocol==="TCP" && source===local
      && destination===remote && state==="ESTABLISHED");
  const pid=matches.length===1 ? Number(matches[0][4]) : 0;
  return Number.isSafeInteger(pid) && pid>0 ? pid : undefined;
}

export function tailscaleServicePid(output) {
  const matches=Array.from(output.matchAll(/^"tailscaled\.exe","([1-9]\d*)","Tailscale"\s*$/gimu));
  const pid=matches.length===1 ? Number(matches[0][1]) : 0;
  return Number.isSafeInteger(pid) && pid>0 ? pid : undefined;
}

let serviceQuery;
function readServicePid(system32) {
  serviceQuery ??= inspect(join(system32,"tasklist.exe"),["/svc","/fi","SERVICES eq Tailscale","/fo","csv","/nh"],
    {windowsHide:true,timeout:5500,maxBuffer:64*1024})
    .then(({stdout})=>tailscaleServicePid(stdout))
    .finally(()=>{serviceQuery=undefined;});
  return serviceQuery;
}

const inspectChild = [
  "$ErrorActionPreference='Stop'",
  "$peer=Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$env:AGENT_ONE_SERVE_PEER_PID)",
  "if($peer.Name -ieq 'tailscaled.exe' -and $peer.ParentProcessId -eq [int]$env:AGENT_ONE_SERVE_SERVICE_PID){[Console]::Write('serve')}",
].join("; ");

async function ownsServeConnection(peerPort, dashboardPort) {
  const system32=join(process.env.SystemRoot,"System32");
  const [{stdout},servicePid]=await Promise.all([
    inspect(join(system32,"netstat.exe"),["-ano","-p","tcp"],{windowsHide:true,timeout:5500,maxBuffer:2*1024*1024}),
    readServicePid(system32),
  ]);
  const peerPid=loopbackPeerPid(stdout,peerPort,dashboardPort);
  if (!peerPid || !servicePid) return false;
  if (peerPid===servicePid) return true;
  const powershell=join(system32,"WindowsPowerShell","v1.0","powershell.exe");
  const child=await inspect(powershell,["-NoProfile","-NonInteractive","-Command",inspectChild],{
    env:{...process.env,AGENT_ONE_SERVE_PEER_PID:String(peerPid),AGENT_ONE_SERVE_SERVICE_PID:String(servicePid)},
    windowsHide:true,timeout:5500,maxBuffer:16*1024,
  });
  return child.stdout==="serve";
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
