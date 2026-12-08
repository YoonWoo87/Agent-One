// Windows 운영 원장과 소유자 인증을 대시보드에 연결한다.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { bindWindowsOwnerNas } from "./bind-owner-nas.mts";
import { tailscaleViewerIdentity } from "../macos/work-reader.mts";
import { observedCoreBuild } from "../macos/work-versions.mjs";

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

const inspectChildren = [
  "$ErrorActionPreference='Stop'",
  "$parentId=[int]$env:AGENT_ONE_SERVE_SERVICE_PID",
  "Get-CimInstance Win32_Process -Filter \"Name='tailscaled.exe' AND ParentProcessId=$parentId\" | ForEach-Object { [Console]::WriteLine($_.ProcessId) }",
].join("; ");

let serviceQuery;
function readServePids(system32) {
  serviceQuery ??= (async()=>{
    const {stdout}=await inspect(join(system32,"tasklist.exe"),
      ["/svc","/fi","SERVICES eq Tailscale","/fo","csv","/nh"],{windowsHide:true,timeout:5500,maxBuffer:64*1024});
    const servicePid=tailscaleServicePid(stdout);
    if (!servicePid) return new Set();
    const powershell=join(system32,"WindowsPowerShell","v1.0","powershell.exe");
    const children=await inspect(powershell,["-NoProfile","-NonInteractive","-Command",inspectChildren],{
      env:{...process.env,AGENT_ONE_SERVE_SERVICE_PID:String(servicePid)},
      windowsHide:true,timeout:5500,maxBuffer:16*1024,
    });
    return new Set([servicePid,...children.stdout.split(/\r?\n/u).filter(line=>/^[1-9]\d*$/u.test(line)).map(Number)]);
  })().finally(()=>{serviceQuery=undefined;});
  return serviceQuery;
}

async function ownsServeConnection(peerPort, dashboardPort) {
  const system32=join(process.env.SystemRoot,"System32");
  const [{stdout},servePids]=await Promise.all([
    inspect(join(system32,"netstat.exe"),["-ano","-p","tcp"],{windowsHide:true,timeout:5500,maxBuffer:2*1024*1024}),
    readServePids(system32),
  ]);
  return servePids.has(loopbackPeerPid(stdout,peerPort,dashboardPort));
}
export function windowsServeGate(port, check=ownsServeConnection) {
  const sockets=new WeakMap();
  return async socket => {
    if (socket.remoteAddress!=="127.0.0.1" || !Number.isInteger(socket.remotePort)) return false;
    if (!sockets.has(socket)) {
      const ownership=Promise.resolve().then(()=>check(socket.remotePort,port)).catch(error=>{
        sockets.delete(socket);
        throw error;
      });
      sockets.set(socket,ownership);
    }
    return sockets.get(socket);
  };
}

const read = path => JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/u,""));

export function windowsCoreBuilds(install) {
  const {active}=read(join(install,"installation.json"));
  return { installed:observedCoreBuild(install,active,"win32") };
}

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
    coreBuilds:()=>windowsCoreBuilds(settings.coreInstall),
    dashboardSelection:()=>windowsDashboardSelection(dirname(settingsPath)),
  };
}
