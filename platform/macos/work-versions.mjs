import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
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
  const install=dashboardConfig.coreInstall ?? join(dirname(directory),"install");
  const path=dashboardConfig.coreConfig ?? join(directory,"config.json");
  const explicit=dashboardConfig.coreInstall !== undefined || dashboardConfig.coreConfig !== undefined;
  return () => {
    let port;
    try {
      if (dashboardConfig.coreInstall !== undefined) {
        if (!isAbsolute(install)) return {};
        const root=lstatSync(install);
        if (!root.isDirectory() || realpathSync(install)!==install || root.uid!==process.getuid() || (root.mode & 0o077)) return {};
      }
      if (!isAbsolute(path) || dirname(path)!==directory) return {};
      const stat=lstatSync(path);
      if (stat.isFile() && realpathSync(path)===path && stat.uid===process.getuid() && !(stat.mode & 0o077)) {
        const config=JSON.parse(readFileSync(path,"utf8"));
        const identityKeys=["ownerId","projectId","libraryId","producerId"];
        const known=identityKeys.filter(key=>typeof config?.[key]==="string" && config[key].length>0);
        if (known.some(key=>config[key]!==dashboardConfig[key])) return {};
        if (known.length===identityKeys.length) port=config.viewer?.port;
        else if (explicit) return {};
      } else if (explicit) return {};
    } catch {
      if (explicit) return {};
      // A legacy or missing default configuration leaves the running build unknown.
    }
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
