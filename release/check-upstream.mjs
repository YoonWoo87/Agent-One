import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function compareUpstream(baseline, release) {
  const valid = (tag) => typeof tag === "string" && /^v\d+\.\d+\.\d+$/.test(tag);
  if (!valid(baseline.examinedStableTag) || !valid(release.tag_name)
    || release.draft !== false || release.prerelease !== false) {
    throw new Error("Invalid official stable release metadata");
  }
  return {
    state: baseline.examinedStableTag === release.tag_name ? "unchanged" : "candidate-needs-validation",
    examined: baseline.examinedStableTag,
    upstream: release.tag_name,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const baseline = JSON.parse(readFileSync(new URL("./compatibility.json", import.meta.url), "utf8"));
  const release = JSON.parse(readFileSync(0, "utf8"));
  const outcome = compareUpstream(baseline, release);
  console.log(JSON.stringify(outcome));
  if (outcome.state === "candidate-needs-validation" && process.env.GITHUB_ACTIONS === "true") {
    console.log(`::notice::Orca ${outcome.upstream} needs Mac and Windows verification`);
  }
}
