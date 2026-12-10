import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Full commits of published agent-one-v* tags with official Core packages.
const releaseVersions = new Map([
  ["770c27199359112917b46dfa3e61e31e55faebed", "1.1.0"],
  ["6113bd25bd488a9c416c4b3f0c33046406d4b73c", "1.1.1"],
  ["b4fba304c4182067e949160c6c8f512cc0347e95", "1.1.2"],
  ["9fb0aefc18021f138d53dcad6bdb06c3b8056fb3", "1.1.3"],
  ["5fa4b0394aa0089014bf666155e38e3c6ee22c2e", "1.1.4"],
  ["6f36d2f6550f94810078b5788635ff15faa5da51", "1.1.5"],
  ["5a2debda547b31b037881bb3ffd95b377f2749a8", "1.1.6"],
  ["ec151c9eeae101b83d32d257ac378e98ab16bf46", "1.1.7"],
  ["147de964bece1ee5159640eede045835dfcae79f", "1.1.8"],
  ["1f1cf0c15fa989d171108b9373d2b38821d927d6", "1.1.9"],
  ["b319d8d785e9547b3f7e1825558e75b710a71f26", "1.1.10"],
  ["4814ed3d18b17b82a8db853ac5b3d68b21d8b002", "1.1.11"],
]);
const digestPattern = /^[a-f0-9]{64}$/u;
const commitPattern = /^[a-f0-9]{40}$/u;
const parseJson = text => JSON.parse(text.replace(/^\uFEFF/u, ""));

function verifiedManifest(install, digest, file) {
  if (typeof digest !== "string" || !digestPattern.test(digest)) return undefined;
  const bytes = readFileSync(join(install, "releases", digest, file));
  if (createHash("sha256").update(bytes).digest("hex") !== digest) return undefined;
  return parseJson(bytes.toString("utf8"));
}

function identity(commit, officialSource) {
  if (typeof commit !== "string" || !commitPattern.test(commit)) return undefined;
  const version = officialSource && releaseVersions.get(commit);
  return {commit,version:version || null};
}

export function coreIdentity(install, digest, platform) {
  try {
    if (platform === "darwin") {
      const manifest = verifiedManifest(install, digest, "manifest.json");
      if (manifest?.schema === 1 && manifest.platform === "darwin")
        return identity(manifest.commit, manifest.arch === "arm64" && manifest.sharedCommit === manifest.commit);
    } else if (platform === "win32") {
      const manifest = verifiedManifest(install, digest, "windows-release.json");
      if (manifest?.version === 1 && manifest.handoff?.os === "windows")
        return identity(manifest.handoff.coreCommit, manifest.handoff.architecture === "x64");
    }
  } catch { return undefined; }
}

export function installedCoreIdentity(install, platform) {
  try {
    const selected = platform === "win32"
      ? parseJson(readFileSync(join(install, "installation.json"), "utf8")).active
      : readFileSync(join(install, "selected"), "utf8").trim();
    return coreIdentity(install, selected, platform);
  } catch { return undefined; }
}

function coreVersion(install, platform) {
  const observed=installedCoreIdentity(install,platform);
  if (!observed) return undefined;
  const build=observed.commit.slice(0,7);
  return observed.version ? {version:observed.version,build} : {build};
}
export const macCoreVersion = install => coreVersion(install,"darwin");
export const windowsCoreVersion = install => coreVersion(install,"win32");
