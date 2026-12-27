import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

const [packagePath, digest, installPath, configPath, outputPath, option, ...extra] = process.argv.slice(2);
const upgrade = option === "--upgrade";
if (process.platform !== "darwin" || !outputPath || !/^[0-9a-f]{64}$/.test(digest) || (option && !upgrade) || extra.length)
  throw new Error("Usage: node prepare-macos-operations.mjs <package> <trusted-digest> <install-root> <private-config> <launcher-directory> [--upgrade]");
const destination = resolve(outputPath);
if (existsSync(destination) !== upgrade) throw new Error(upgrade ? "Existing launcher directory is required" : "Launcher directory already exists");
function privatePath(path, directory = false) {
  const stat = lstatSync(path);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || realpathSync(path) !== path || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw new Error("Use a private, user-owned plain path: " + path);
}
const configFile = resolve(configPath);
privatePath(configFile);
privatePath(dirname(configFile), true);
if (upgrade) privatePath(destination, true);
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
const run=(...args)=>execFileSync(process.execPath,[trustedManager,...args],{encoding:"utf8",stdio:["ignore","pipe","inherit"]});
run("stage",root,digest,source);
run("check",root,digest,config.orcaExecutable);
const installRoot = realpathSync(root);
const staged = join(installRoot, "releases", digest);
const lock = join(installRoot, ".prepare-launchers");
mkdirSync(lock, { mode: 0o700 });
try {
  await prepare();
} finally {
  rmdirSync(lock);
}

async function prepare() {
  const selected = () => {
    const pointer = join(installRoot, "selected");
    try { privatePath(pointer); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    const value = readFileSync(pointer, "utf8").trim();
    if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error("Invalid installed release selection");
    return value;
  };
  const previous = selected();
  if (upgrade && !previous) throw new Error("No existing release is selected");
  const quote=(value)=>"'"+value.replaceAll("'","'\"'\"'")+"'";
  const launcher = (args, forward = true) => '#!/bin/sh\nexec ' + args.map(quote).join(" ") + (forward ? ' "$@"\n' : "\n");
  const modes = ["producer","evaluator","viewer","revoke","doctor"];
  const has = (path) => manifest.files.some(entry => entry.path === path);
  if (config.librarianId && has("packages/library/checkpoints.mjs")) modes.push("librarian");
  const newFiles = new Map();
  const originals = new Map();
  const originalModes = new Map();
  const manager = "platform/macos/manage.mjs";
  const worker = "packages/orca-adapter/named-worker.mjs";
  const recentsHelper = "packages/orca-adapter/codex-recents.mjs";
  const unavailableLauncher = launcher([process.execPath, "-e", 'console.log(JSON.stringify({state:"preview_unavailable"}))'], false);
  function stagedLauncher(path, file) {
    if (typeof path !== "string") return false;
    const release = relative(join(installRoot, "releases"), path).split(sep)[0];
    return /^[a-f0-9]{64}$/u.test(release) && path === join(installRoot, "releases", release, file);
  }
  function readManaged(name, required, matches) {
    const path = join(destination, name);
    // lstat also rejects dangling links at managed paths.
    try { privatePath(path); }
    catch (error) {
      if (!required && error.code === "ENOENT") return;
      throw error;
    }
    originalModes.set(name, lstatSync(path).mode & 0o777);
    const bytes = readFileSync(path);
    const text = bytes.toString("utf8");
    if (!bytes.equals(Buffer.from(text))) throw new Error("Launcher is not valid UTF-8: " + name);
    if (name === "codex-recents" && text === unavailableLauncher) {
      originals.set(name, text);
      return;
    }
    const argumentsLine = text.match(/^#!\/bin\/sh\nexec (.*)\n$/u)?.[1];
    const tokens = argumentsLine?.match(/'(?:[^']|'"'"')*'/gu);
    const args = tokens?.map(token => token.slice(1, -1).replaceAll("'\"'\"'", "'"));
    if (!args || (text !== launcher(args) && text !== launcher(args, false)) || !matches(args))
      throw new Error("Unexpected existing launcher: " + name);
    originals.set(name, text);
  }
  for (const mode of modes) {
    if (upgrade) readManaged(mode, mode !== "librarian", args => args.length === 6 &&
      stagedLauncher(args[1], manager) && args[2] === "run" && args[3] === installRoot && args[4] === configFile && args[5] === mode);
    newFiles.set(mode, launcher([process.execPath, join(staged, manager), "run", installRoot, configFile, mode]));
  }
  if (has(worker)) {
    if (upgrade) readManaged("named-worker", false, args => args.length === 4 && args[0] === "/usr/bin/env" &&
      args[1].startsWith("AGENT_ONE_ORCA_EXECUTABLE=") && stagedLauncher(args[3], worker));
    newFiles.set("named-worker", launcher(["/usr/bin/env", "AGENT_ONE_ORCA_EXECUTABLE="+config.orcaExecutable, process.execPath, join(staged, worker)]));
  }
  const policyHelper = "packages/orca-adapter/setup-orca-session.mjs";
  const policyFile = "profiles/orca-session-policy.md";
  if (upgrade) readManaged("codex-recents", false, args => stagedLauncher(args[1], recentsHelper));
  let sessionPolicy, codexExecutable, botHomes, roleHomes, apply, applyBeforeActivation, runCodexRecentsPreview;
  let codexRecents = { state: "preview_unavailable" };
  if (manifest.files.some(({ path }) => path === policyHelper || path === policyFile || path === recentsHelper)) {
    if (![policyHelper, policyFile, recentsHelper, "profiles/roles.json"].every(name => manifest.files.some(({ path }) => path === name))) {
      throw new Error("Package is missing the Orca session policy files");
    }
    const { applyLocalOrcaSessionPolicy } = await import(pathToFileURL(join(staged, policyHelper)));
    ({ botHomes, roleHomes, apply, applyBeforeActivation, ...sessionPolicy } = await applyLocalOrcaSessionPolicy({ botsRoot: join(realpathSync(homedir()), ".orca", "bots"), config,
      rolesURL: join(staged, "profiles/roles.json"), policyURL: join(staged, policyFile), prepareOnly: true }));
    if (apply && typeof applyBeforeActivation !== "function") throw new Error("The target policy helper cannot roll back a failed activation");
    ({ runCodexRecentsPreview } = await import(pathToFileURL(join(staged, recentsHelper))));
    codexExecutable = [
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      "/Applications/Codex.app/Contents/Resources/codex",
    ].find(path => existsSync(path)) ?? "codex";
  }
  if (typeof runCodexRecentsPreview === "function" && botHomes) {
    newFiles.set("codex-recents", launcher([process.execPath, join(staged, recentsHelper), "--preview", codexExecutable, ...botHomes], false));
  } else if (originals.has("codex-recents")) {
    newFiles.set("codex-recents", unavailableLauncher);
  }
  const label="org.agent-one.viewer."+createHash("sha256").update(configFile).digest("hex").slice(0,16);
  const escape=(value)=>value.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  const plist=join(destination,label+".plist");
  if (!upgrade) newFiles.set(basename(plist), `<?xml version="1.0" encoding="UTF-8"?>
  <plist version="1.0"><dict><key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>${escape(join(destination,"viewer"))}</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>
  </dict></plist>\n`);
  const changed = [];
  if (!upgrade) mkdirSync(destination, { mode: 0o700 });
  function activate() {
    for (const [name, text] of newFiles) {
      const path = join(destination, name);
      if (originals.has(name)) {
        if (!readFileSync(path).equals(Buffer.from(originals.get(name)))) throw new Error("Launcher changed during preparation: " + name);
        replaceLauncher(path, text);
      } else writeFileSync(path, text, { mode: name === basename(plist) ? 0o600 : 0o700, flag: "wx" });
      changed.push(name);
    }
    if (!upgrade) execFileSync("/usr/bin/plutil", ["-lint", plist]);
    if (selected() !== previous) throw new Error("Release selection changed during preparation");
    run("select", root, digest, config.orcaExecutable);
  }
  try {
    // Keep the old launchers and selection visible until every policy passes readback.
    if (applyBeforeActivation) applyBeforeActivation(activate);
    else activate();
  } catch (error) {
    const rollbackErrors = [];
    for (const name of changed.reverse()) {
      const path = join(destination, name);
      try {
        privatePath(path);
        if (!readFileSync(path).equals(Buffer.from(newFiles.get(name)))) throw new Error("Launcher changed after installation: " + name);
        if (originals.has(name)) replaceLauncher(path, originals.get(name), originalModes.get(name));
        else unlinkSync(path);
      } catch (failure) { rollbackErrors.push(failure); }
    }
    if (!upgrade && rollbackErrors.length === 0) {
      try { rmdirSync(destination); } catch (failure) { rollbackErrors.push(failure); }
    }
    if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "Launcher rollback could not restore every original");
    throw error;
  }
  if (apply) {
    try {
      if (typeof runCodexRecentsPreview === "function" && sessionPolicy.state === "verified")
        codexRecents = await runCodexRecentsPreview({ executable: codexExecutable, botHomes: new Set(botHomes) });
    } catch {
      codexRecents = { state: "unconfirmed" };
    }
  } else if (sessionPolicy) codexRecents = { state: sessionPolicy.state };
  // 새 판본의 팀원 파일과 팀 운영 절을 역할 봇에 맞춘다. 실패해도 선택한 판본은 유지하고 결과만 알린다.
  let team;
  if (roleHomes && has("packages/profile-binding/team-sync.mts")) {
    try {
      const { syncRoleTeam } = await import(pathToFileURL(join(staged, "packages/profile-binding/team-sync.mts")));
      const tiers = roleHomes.secretary && join(roleHomes.secretary, "guides", "providers.json");
      // One role's failure is reported for that role only.
      team = Object.entries(roleHomes).map(([role, home]) => {
        try {
          return syncRoleTeam({ home, role, release: staged,
            baseline: previous && previous !== digest ? join(installRoot, "releases", previous) : undefined,
            backups: join(dirname(configFile), "soul-backups"), tiers: tiers && existsSync(tiers) ? tiers : undefined });
        } catch (error) { return { role, state: "unconfirmed", reason: error.message }; }
      });
    } catch (error) {
      team = { state: "unconfirmed", reason: error.message };
    }
  }
  // 처음 설치와 업그레이드 모두 역할의 고정 스킬을 봇에 맞추고 개인 설정의 스킬 목록을 맞춘다. Windows 설치 스크립트와 같다.
  // 실패해도 선택한 판본은 유지하고 결과만 알린다.
  let skills;
  if (roleHomes && has("packages/profile-binding/skill-sync.mts")) {
    try {
      const { syncRoleSkills } = await import(pathToFileURL(join(staged, "packages/profile-binding/skill-sync.mts")));
      const state = join(dirname(configFile), "skill-sync.json");
      skills = [];
      for (const [role, home] of Object.entries(roleHomes)) {
        try { skills.push(await syncRoleSkills({ home, role, release: staged, config: configFile, state })); }
        catch (error) { skills.push({ role, state: "unconfirmed", reason: error.message }); }
      }
    } catch (error) {
      skills = { state: "unconfirmed", reason: error.message };
    }
  }
  // 처음 설치와 업그레이드 모두 대기·명령 검사 훅을 Windows 설치처럼 비서·검수·위키·조사 봇에 등록한다. 비서는 차례 종료 검사도 함께 단다.
  let hooks;
  const hookScript = "packages/runtime/orca-wait-command-hook.mjs";
  if (roleHomes && has(hookScript)) {
    hooks = [];
    for (const role of ["secretary", "ot", "wiki", "technical_research"]) {
      if (!roleHomes[role]) continue;
      const args = [join(staged, hookScript), "--install", "--provider=all", roleHomes[role]];
      if (role === "secretary") args.push(digest, trustedManager, installRoot, configFile);
      try {
        const output = execFileSync(process.execPath, args, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
        hooks.push({ role, ...JSON.parse(output.trim().split("\n").at(-1)) });
      } catch (error) {
        let reply;
        try { reply = JSON.parse(String(error.stdout ?? "").trim().split("\n").at(-1)); } catch {}
        hooks.push({ role, state: "unconfirmed", ...(reply ?? { reason: error.message }) });
      }
    }
  }
  // 시험과 빌드를 돌리는 담당 봇은 무거운 명령을 PC 전체에서 차례로 시작한다.
  let heavyGate;
  const gateScript = "packages/runtime/heavy-command-gate.mjs";
  if (roleHomes && has(gateScript)) {
    heavyGate = [];
    for (const role of ["software_pm", "ui_ux_pm", "audit_pm", "quant_pm", "ot"]) {
      if (!roleHomes[role]) continue;
      try {
        const output = execFileSync(process.execPath, [join(staged, gateScript), "--install", roleHomes[role]], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
        heavyGate.push({ role, ...JSON.parse(output.trim().split("\n").at(-1)) });
      } catch (error) {
        let reply;
        try { reply = JSON.parse(String(error.stdout ?? "").trim().split("\n").at(-1)); } catch {}
        heavyGate.push({ role, state: "unconfirmed", ...(reply ?? { reason: error.message }) });
      }
    }
  }
  // 업그레이드로 새 판본을 고르면 비서의 "Agent-One 업데이트 소식" 대화에 바뀐 점 브리핑을 맡긴다. 실패해도 판본은 유지한다.
  let briefing;
  if (upgrade && previous !== digest && roleHomes?.secretary && has("packages/runtime/update-briefing.mjs")) {
    try {
      const { deliverBriefing, tagForCommit } = await import(pathToFileURL(join(staged, "packages/runtime/update-briefing.mjs")));
      const botId = JSON.parse(readFileSync(join(roleHomes.secretary, "bot.json"), "utf8")).id;
      const gh = config.githubExecutable || "gh";
      const run = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 60000 });
      const toTag = tagForCommit({ commit: manifest.commit, gh, run });
      briefing = deliverBriefing({ statePath: join(dirname(configFile), "briefing.json"), toTag, botId, orca: config.orcaExecutable, gh, run, platform: "mac" });
    } catch (error) {
      briefing = { state: "unconfirmed", reason: error.message };
    }
  }
  console.log(JSON.stringify({selected:digest,previous,launchers:destination,viewerLaunchAgent:basename(plist),sessionPolicy,codexRecents,team,skills,hooks,heavyGate,briefing}));
}

function replaceLauncher(path, text, mode = 0o700) {
  const temporary = join(dirname(path), ".launcher-" + randomUUID());
  writeFileSync(temporary, text, { mode, flag: "wx" });
  try { renameSync(temporary, path); }
  finally { if (existsSync(temporary)) unlinkSync(temporary); }
}
