import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const inspect = promisify(execFile);
const digest = /^[a-f0-9]{64}$/u;
const commit = /^[a-f0-9]{40}$/u;
const semver = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?(?:\+[0-9A-Za-z.-]{1,32})?$/u;
const version = value => typeof value === "string" && semver.test(value) ? value : null;

// Exact GitHub agent-one-v* release tag targets. Older core manifests carry only the commit.
const coreReleases = new Map([
  ["770c27199359112917b46dfa3e61e31e55faebed","1.1.0"],
  ["6113bd25bd488a9c416c4b3f0c33046406d4b73c","1.1.1"],
  ["b4fba304c4182067e949160c6c8f512cc0347e95","1.1.2"],
  ["9fb0aefc18021f138d53dcad6bdb06c3b8056fb3","1.1.3"],
  ["5fa4b0394aa0089014bf666155e38e3c6ee22c2e","1.1.4"],
  ["6f36d2f6550f94810078b5788635ff15faa5da51","1.1.5"],
  ["5a2debda547b31b037881bb3ffd95b377f2749a8","1.1.6"],
  ["ec151c9eeae101b83d32d257ac378e98ab16bf46","1.1.7"],
]);
const shortBuild = value => typeof value === "string" && commit.test(value) ? value.slice(0,7) : null;

export function observedCoreBuild(root, selected, platform) {
  if (typeof selected !== "string" || !digest.test(selected)) return null;
  const windows = platform === "win32";
  const bytes = readFileSync(join(root,"releases",selected,windows ? "windows-release.json" : "manifest.json"));
  if (createHash("sha256").update(bytes).digest("hex") !== selected) return null;
  const data = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/u,""));
  return windows ? data.handoff?.coreCommit : data.sharedCommit ?? data.commit;
}

export function macViewerStart(output, install, config) {
  const invocation = ` run ${install} ${config} viewer`;
  const managerPath = ` ${install}/releases/`;
  const matching = output.split("\n").filter(line => {
    if (!line.endsWith(invocation)) return false;
    const manager = line.slice(0,-invocation.length).split(managerPath)[1];
    return /^[a-f0-9]{64}\/platform\/macos\/manage\.mjs$/u.test(manager ?? "");
  });
  if (matching.length !== 1) return null;
  const [,pid,started] = matching[0].match(/^\s*(\d+)\s+(.{24})\s/u) ?? [];
  const time = Date.parse(started);
  return Number.isFinite(time) ? { pid, time } : null;
}

const macProcesses = async () => (await inspect("/bin/ps",
  ["-ww","-U",String(process.getuid()),"-o","pid=,lstart=,command="],
  { encoding:"utf8", timeout:2000, maxBuffer:1024*1024, env:{...process.env,LC_ALL:"C"} })).stdout;

async function macViewerListening(pid) {
  const {stdout} = await inspect("/usr/sbin/lsof",["-a","-p",pid,"-iTCP","-sTCP:LISTEN","-Fn","-nP"],
    { encoding:"utf8", timeout:1500, maxBuffer:4096 });
  return /^n127\.0\.0\.1:\d+$/mu.test(stdout);
}

export function macCoreBuilds(databasePath, readProcesses = macProcesses, listening = macViewerListening) {
  const install = join(dirname(dirname(databasePath)),"install");
  const pointer = join(install,"selected");
  const config = join(dirname(databasePath),"config.json");
  let known;
  return async () => {
    const processes = await readProcesses().catch(() => "");
    const viewer = macViewerStart(processes,install,config);
    if (!viewer || viewer.pid !== known?.pid || viewer.time !== known.time) known = undefined;
    try {
      const state = statSync(pointer);
      const selected = readFileSync(pointer,"utf8").trim();
      const after = statSync(pointer);
      if (state.ino !== after.ino || state.ctimeMs !== after.ctimeMs || state.mtimeMs !== after.mtimeMs)
        return { running:known?.build };
      const installed = observedCoreBuild(install,selected,"darwin");
      // The Mac manager imports the atomic selection, which can differ from its own launch path.
      // Retain the observed selection for that viewer while a newer release is installed.
      if (installed && viewer && !known && Math.max(state.ctimeMs,state.mtimeMs) < viewer.time &&
          await listening(viewer.pid).catch(() => false))
        known = { ...viewer, build:installed };
      return { running:known?.build, installed };
    } catch { return { running:known?.build }; }
  };
}

export async function workVersions(call, coreBuilds, dashboard) {
  const [orca, core] = await Promise.all([
    call(["status","--environment","local","--json"]).catch(() => null),
    Promise.resolve().then(coreBuilds).catch(() => null),
  ]);
  const runtime = orca?.ok && orca.result?.runtime;
  const running = shortBuild(core?.running);
  const installed = shortBuild(core?.installed);
  const coreBuild = running ? core.running : installed ? core.installed : null;
  return {
    orca:runtime?.reachable === true ? version(runtime.appVersion) : null,
    core:{ version:coreReleases.get(coreBuild) ?? null, build:running ?? installed,
      source:running ? "running" : installed ? "installed" : null },
    dashboard:{ version:version(dashboard.version), build:shortBuild(dashboard.build) },
  };
}
