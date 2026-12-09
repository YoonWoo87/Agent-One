import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { runningViewerRelease } from "../../packages/runtime/viewer-proof.mjs";
import { coreIdentity, installedCoreIdentity } from "./work-core-version.mjs";

const commit = /^[a-f0-9]{40}$/u;
const semver = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?(?:\+[0-9A-Za-z.-]{1,32})?$/u;
const version = value => typeof value === "string" && semver.test(value) ? value : null;
const shortBuild = value => typeof value === "string" && commit.test(value) ? value.slice(0,7) : null;

export async function observeCoreBuilds(directory, install, platform, port) {
  const running=await runningViewerRelease(directory,port);
  return { running:coreIdentity(install,running,platform), installed:installedCoreIdentity(install,platform) };
}

export function macCoreBuilds(databasePath, dashboardConfig) {
  const directory=dirname(databasePath);
  const install=join(dirname(directory),"install");
  return () => {
    let port;
    try {
      const path=join(directory,"config.json");
      const stat=lstatSync(path);
      if (stat.isFile() && realpathSync(path)===path && stat.uid===process.getuid() && !(stat.mode & 0o077)) {
        const config=JSON.parse(readFileSync(path,"utf8"));
        if (["ownerId","projectId","libraryId","producerId"].every(key=>config[key]===dashboardConfig[key]))
          port=config.viewer?.port;
      }
    } catch { /* A legacy or missing viewer configuration leaves the running build unknown. */ }
    return observeCoreBuilds(directory,install,"darwin",port);
  };
}

const coreVersion = value => shortBuild(value?.commit) &&
  {version:version(value.version),build:shortBuild(value.commit)};
const dashboardVersion = manifest => ({ version:version(manifest?.version), build:shortBuild(manifest?.build) });
const buildsDiffer = (running, installed) => shortBuild(running) && shortBuild(installed)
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
      buildsDiffer:buildsDiffer(core?.running?.commit,core?.installed?.commit) },
    dashboard:{ ...dashboardVersion(dashboard), installed:selected ? dashboardVersion(selected) : null,
      buildsDiffer:buildsDiffer(dashboard?.build,selected?.build) },
  };
}
