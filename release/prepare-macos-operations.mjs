import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

const [packagePath, digest, installPath, configPath, outputPath] = process.argv.slice(2);
if (process.platform !== "darwin" || !outputPath || !/^[0-9a-f]{64}$/.test(digest))
  throw new Error("Usage: node prepare-macos-operations.mjs <package> <trusted-digest> <install-root> <private-config> <new-launcher-directory>");
const destination = resolve(outputPath);
if (existsSync(destination)) throw new Error("Launcher directory already exists");
const configFile = resolve(configPath);
for (const path of [configFile, dirname(configFile)]) {
  const stat = lstatSync(path);
  if (realpathSync(path) !== path || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw new Error("Configuration and its directory must be private");
}
const config = JSON.parse(readFileSync(configFile, "utf8"));
const root = resolve(installPath);
const source = realpathSync(packagePath);
const manifestBytes = readFileSync(join(source,"manifest.json"));
if (createHash("sha256").update(manifestBytes).digest("hex") !== digest) throw new Error("Untrusted package");
const manifest = JSON.parse(manifestBytes);
for (const file of ["platform/macos/operate.mjs","platform/macos/runtime.mjs","packages/viewer/original-viewer.mts"]) {
  if (!manifest.files.some(entry=>entry.path===file)) throw new Error("Package is missing the operational runtime");
}
const trustedManager=resolve(import.meta.dirname,"../platform/macos/manage.mjs");
const run=(...args)=>execFileSync(process.execPath,[trustedManager,...args],{stdio:"inherit"});
run("stage",root,digest,source);
const staged = join(realpathSync(root), "releases", digest);
const policyHelper = "platform/macos/setup-orca-session.mjs";
const policyFile = "profiles/orca-session-policy.md";
const recentsHelper = "packages/orca-adapter/codex-recents.mjs";
let sessionPolicy, codexRecents, codexExecutable, botHomes;
const hasPolicy = manifest.files.some(({ path }) => [policyHelper, policyFile, recentsHelper].includes(path));
if (hasPolicy) {
  if (![policyHelper, policyFile, recentsHelper, "profiles/roles.json"].every(name => manifest.files.some(({ path }) => path === name))) {
    throw new Error("Package is missing the Orca session policy files");
  }
}
run("check",root,digest,config.orcaExecutable);
if (hasPolicy) {
  const reply = JSON.parse(execFileSync(config.orcaExecutable, ["bot", "list", "--environment", "local", "--json"],
    { encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024 }));
  if (!reply.ok || !Array.isArray(reply.result?.bots)) throw new Error("Cannot verify the local Orca bot list");
  const { setupOrcaSessionPolicy } = await import(pathToFileURL(join(staged, policyHelper)));
  ({ botHomes, ...sessionPolicy } = setupOrcaSessionPolicy({ botsRoot: join(realpathSync(homedir()), ".orca", "bots"), config,
    inventory: reply.result.bots, roles: JSON.parse(readFileSync(join(staged, "profiles/roles.json"), "utf8")),
    policy: readFileSync(join(staged, policyFile), "utf8") }));
  if (sessionPolicy.state === "verified") {
    codexExecutable = [
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      "/Applications/Codex.app/Contents/Resources/codex",
    ].find(path => existsSync(path)) ?? "codex";
    const { setupCodexRecents } = await import(pathToFileURL(join(staged, recentsHelper)));
    codexRecents = await setupCodexRecents({ executable: codexExecutable, botHomes: new Set(botHomes) });
  } else {
    codexRecents = { state: "waiting_for_local_bots" };
  }
}
const manager=join(staged,"platform/macos/manage.mjs");
const quote=(value)=>"'"+value.replaceAll("'","'\"'\"'")+"'";
mkdirSync(destination,{mode:0o700});
const modes = ["producer","evaluator","viewer","revoke","doctor"];
if (config.librarianId && manifest.files.some(entry=>entry.path==="packages/library/checkpoints.mjs")) modes.push("librarian");
for (const mode of modes) {
  const args=[process.execPath,manager,"run",realpathSync(root),configFile,mode].map(quote).join(" ");
  writeFileSync(join(destination,mode), '#!/bin/sh\nexec '+args+' "$@"\n',{mode:0o700,flag:"wx"});
}
const workerPath=join(realpathSync(root),"releases",digest,"packages/orca-adapter/named-worker.mjs");
if (manifest.files.some(entry=>entry.path==="packages/orca-adapter/named-worker.mjs")) {
  const workerArgs=["/usr/bin/env","AGENT_ONE_ORCA_EXECUTABLE="+config.orcaExecutable,process.execPath,workerPath].map(quote).join(" ");
  writeFileSync(join(destination,"named-worker"), '#!/bin/sh\nexec '+workerArgs+' "$@"\n',{mode:0o700,flag:"wx"});
}
if (botHomes) {
  const recentsArgs = [process.execPath, join(staged, recentsHelper), codexExecutable, ...botHomes].map(quote).join(" ");
  writeFileSync(join(destination, "codex-recents"), '#!/bin/sh\nexec '+recentsArgs+'\n', { mode: 0o700, flag: "wx" });
}
const label="org.agent-one.viewer."+createHash("sha256").update(configFile).digest("hex").slice(0,16);
const escape=(value)=>value.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const plist=join(destination,label+".plist");
writeFileSync(plist,`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${escape(join(destination,"viewer"))}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>
</dict></plist>\n`,{flag:"wx",mode:0o600});
execFileSync("/usr/bin/plutil",["-lint",plist]);
run("select",root,digest,config.orcaExecutable);
console.log(JSON.stringify({selected:digest,launchers:destination,viewerLaunchAgent:basename(plist),sessionPolicy,codexRecents}));
