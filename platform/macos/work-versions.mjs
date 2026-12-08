import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

export function macCoreBuilds(databasePath) {
  const install = join(dirname(dirname(databasePath)),"install");
  return () => {
    const selected = readFileSync(join(install,"selected"),"utf8").trim();
    return { installed:observedCoreBuild(install,selected,"darwin") };
  };
}

const coreVersion = sha => shortBuild(sha) && { version:coreReleases.get(sha) ?? null, build:shortBuild(sha) };
const dashboardVersion = manifest => ({ version:version(manifest?.version), build:shortBuild(manifest?.build) });
const restartRequired = (running, installed) => shortBuild(running) && shortBuild(installed)
  ? running !== installed : null;

export async function workVersions(call, coreBuilds, dashboard, selectedDashboard) {
  const [orca, core, selected] = await Promise.all([
    call(["status","--environment","local","--json"]).catch(() => null),
    Promise.resolve().then(coreBuilds).catch(() => null),
    Promise.resolve().then(selectedDashboard).catch(() => null),
  ]);
  const runtime = orca?.ok && orca.result?.runtime;
  return {
    orca:runtime?.reachable === true ? version(runtime.appVersion) : null,
    core:{ running:coreVersion(core?.running), installed:coreVersion(core?.installed),
      restartRequired:restartRequired(core?.running,core?.installed) },
    dashboard:{ ...dashboardVersion(dashboard), installed:selected ? dashboardVersion(selected) : null,
      restartRequired:restartRequired(dashboard?.build,selected?.build) },
  };
}
