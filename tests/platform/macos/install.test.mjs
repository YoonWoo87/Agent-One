import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, realpathSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setupOrcaSessionPolicy } from "../../../packages/orca-adapter/setup-orca-session.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manage = new URL("../../../platform/macos/manage.mjs", import.meta.url);

test("installs the common Orca rule in each connected Mac role exactly once", () => {
  using scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-orca-setup-"));
  const policy = readFileSync(new URL("../../../profiles/orca-session-policy.md", import.meta.url), "utf8").trimEnd();
  const roles = JSON.parse(readFileSync(new URL("../../../profiles/roles.json", import.meta.url), "utf8"));
  const roleProfiles = Object.keys(roles).map(roleId => ({ roleId, ownerId: "fixture", botId: "bot_" + roleId }));
  for (const { roleId, botId } of roleProfiles) {
    const path = join(scratch.path, roleId);
    mkdirSync(path);
    writeFileSync(join(path, "bot.json"), JSON.stringify({ id: botId }));
  }
  const first = join(scratch.path, "secretary", "SOUL.md");
  writeFileSync(first, "# 개인 지침\n");
  const options = { botsRoot: scratch.path, roles, config: { ownerId: "fixture", roleProfiles }, policy,
    inventory: roleProfiles.map(p => ({ id: p.botId })) };
  assert.equal(setupOrcaSessionPolicy({ ...options, inventory: options.inventory.slice(1) }).state, "waiting_for_local_bots");
  assert.equal(readFileSync(first, "utf8"), "# 개인 지침\n");
  assert.equal(setupOrcaSessionPolicy(options).roles.length, 8);
  assert.equal(setupOrcaSessionPolicy(options).roles.length, 8);
  assert.ok(readFileSync(first, "utf8").startsWith("# 개인 지침\n"));
  for (const { roleId } of roleProfiles) assert.equal(readFileSync(join(scratch.path, roleId, "SOUL.md"), "utf8").split(policy).length, 2);
  const edited = join(scratch.path, "ot", "SOUL.md");
  writeFileSync(edited, readFileSync(edited, "utf8").replace(policy, policy + "\n\n개인 수정"));
  const before = readFileSync(edited, "utf8");
  const nextPolicy = policy + "\n\n새 릴리스 공통 지침";
  const result = setupOrcaSessionPolicy({ ...options, policy: nextPolicy });
  assert.deepEqual(result.preservedCustom, ["ot"]);
  assert.equal(readFileSync(edited, "utf8"), before);
  assert.match(readFileSync(first, "utf8"), /^# 개인 지침\n/);
  assert.ok(readFileSync(first, "utf8").includes(nextPolicy));
});

test("native role bindings take precedence over ledger principals; malformed UTF-8 aborts every write", () => {
  using scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-policy-bytes-"));
  const roles = {secretary:{},ot:{}};
  const inventory = ["native-secretary","native-ot","actor-producer","actor-evaluator"].map(id=>({id}));
  const config = {ownerId:"owner",producerId:"actor-producer",evaluatorId:"actor-evaluator",
    roleProfiles:Object.keys(roles).map(roleId=>({ownerId:"owner",roleId,botId:"native-"+roleId}))};
  const options = {botsRoot:scratch.path,roles,config,inventory,policy:"## Fixture policy\nRule"};
  const soul = id=>join(scratch.path,id,"SOUL.md");
  const good = Buffer.from("\uFEFFuser-only\r\n");
  const invalid = Buffer.from([0x66,0x80,0x67]);
  for (const {id} of inventory) {
    mkdirSync(join(scratch.path,id));
    writeFileSync(join(scratch.path,id,"bot.json"),JSON.stringify({id}));
    writeFileSync(soul(id),id === "native-ot" ? invalid : good);
  }
  assert.throws(()=>setupOrcaSessionPolicy(options), /utf-8/i);
  assert.deepEqual(readFileSync(soul("native-ot")),invalid);
  assert.deepEqual(readFileSync(soul("native-secretary")),good);
  writeFileSync(soul("native-ot"),good);
  assert.equal(setupOrcaSessionPolicy(options).state,"verified");
  for (const {id} of inventory) {
    const bytes = readFileSync(soul(id));
    assert.deepEqual(bytes.subarray(0,good.length),good);
    assert.equal(bytes.includes(Buffer.from("## Fixture policy")),id.startsWith("native-"));
  }
});

test("Mac preparation checks the selector before changing bots and completes a clean installation", {
  skip: process.platform !== "darwin",
}, () => {
  using scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-prepare-"));
  const home = scratch.path, source = join(home, "package"), root = join(home, "install");
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const paths = ["platform/macos/manage.mjs", "packages/orca-adapter/setup-orca-session.mjs", "platform/macos/runtime.mjs",
    "platform/macos/operate.mjs", "packages/core/goal-ledger.mts", "packages/viewer/original-viewer.mts",
    "packages/orca-adapter/codex-recents.mjs", "profiles/orca-session-policy.md", "profiles/roles.json"];
  const files = paths.map(path => {
    const target = join(source, path);
    mkdirSync(dirname(target), { recursive: true });
    const content = path.endsWith("/codex-recents.mjs")
      ? 'export function setupCodexRecents() { throw Error("Unexpected Codex access"); }'
      : readFileSync(join(repo, path));
    writeFileSync(target, content);
    return { path, sha256: hash(content) };
  });
  const manifest = JSON.stringify({schema:1,platform:"darwin",arch:process.arch,nodeVersion:process.versions.node,
    orcaVersion:"1.4.291",commit:"1".repeat(40),files});
  writeFileSync(join(source,"manifest.json"),manifest);
  const config = join(home,"config.json"), cli = join(home,"orca"), destination = join(home,"launchers");
  writeFileSync(config,JSON.stringify({ownerId:"fixture",orcaExecutable:cli,producerId:"bot_secretary",evaluatorId:"bot_ot"}),{mode:0o600});
  for (const role of ["secretary","ot"]) {
    const dir = join(home,".orca","bots",role);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,"bot.json"),JSON.stringify({id:"bot_"+role}));
    writeFileSync(join(dir,"SOUL.md"),"custom");
  }
  const prepare = (output = destination, digest = hash(manifest)) => spawnSync(process.execPath,[join(repo,"release/prepare-macos-operations.mjs"),source,
    digest,root,config,output],{env:{...process.env,HOME:home},encoding:"utf8"});
  writeFileSync(cli,`#!/bin/sh
if [ "$1" = "--version" ]; then echo unknown; else
echo '{"ok":true,"result":{"bots":[{"id":"bot_secretary"},{"id":"bot_ot"}]}}'
fi`,{mode:0o700});
  const rejected = prepare();
  assert.notEqual(rejected.status,0);
  assert.match(rejected.stderr,/Unable to identify the installed Orca CLI/);
  assert.equal(existsSync(join(root,"selected")),false);
  for (const role of ["secretary","ot"]) assert.equal(readFileSync(join(home,".orca","bots",role,"SOUL.md"),"utf8"),"custom");
  writeFileSync(cli,`#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.4.291; else echo '{"ok":true,"result":{"bots":[]}}'; fi`);
  const ready = prepare();
  assert.equal(ready.status,0,ready.stderr);
  const result = JSON.parse(ready.stdout);
  assert.equal(readFileSync(join(root,"selected"),"utf8").trim(),hash(manifest));
  assert.equal(result.sessionPolicy.state,"waiting_for_local_bots");
  assert.deepEqual(result.sessionPolicy.roles,["secretary","ot"]);
  assert.equal(result.codexRecents.state,"waiting_for_local_bots");
  assert.equal(existsSync(join(destination,"doctor")),true);
  assert.equal(existsSync(join(destination,"codex-recents")),false);
  for (const role of ["secretary","ot"]) assert.equal(readFileSync(join(home,".orca","bots",role,"SOUL.md"),"utf8"),"custom");
  writeFileSync(cli,`#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.4.291; else
echo '{"ok":true,"result":{"bots":[{"id":"bot_secretary"},{"id":"bot_ot"}]}}'
fi`);
  const legacyOutput = join(home,"legacy-launchers");
  const legacy = prepare(legacyOutput);
  assert.equal(legacy.status,0,legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).codexRecents.state,"preview_unavailable");
  assert.equal(existsSync(join(legacyOutput,"codex-recents")),false);

  const previewFixture = `
export function runCodexRecentsPreview({botHomes}) {
  if (botHomes.size !== 2) throw Error("missing installed bots");
  return {state:"preview",unclassifiedArchives:3,idleSystemCandidates:2};
}
if (import.meta.main) {
  const [flag,executable,...homes] = process.argv.slice(2);
  if (flag !== "--preview" || !executable) throw Error("missing preview command");
  console.log(JSON.stringify(runCodexRecentsPreview({botHomes:new Set(homes)})));
}`;
  const helper = files.find(({path})=>path.endsWith("codex-recents.mjs"));
  writeFileSync(join(source,helper.path),previewFixture);
  helper.sha256 = hash(previewFixture);
  const previewManifest = JSON.stringify({...JSON.parse(manifest),files});
  writeFileSync(join(source,"manifest.json"),previewManifest);
  const previewOutput = join(home,"preview-launchers");
  const preview = prepare(previewOutput,hash(previewManifest));
  assert.equal(preview.status,0,preview.stderr);
  const expected = {state:"preview",unclassifiedArchives:3,idleSystemCandidates:2};
  assert.deepEqual(JSON.parse(preview.stdout).codexRecents,expected);
  assert.deepEqual(JSON.parse(execFileSync(join(previewOutput,"codex-recents"),{encoding:"utf8"})),expected);
});

test("Mac private install selects verified bytes and returns to a staged previous release", { skip: process.platform !== "darwin" }, () => {
  const scratch = mkdtempSync(join(tmpdir(), "agent-one-mac-install-"));
  const root = join(scratch, "private");
  const command = (...args) => spawnSync(process.execPath, [manage.pathname, ...args], { encoding: "utf8" });
  const status = () => JSON.parse(command("status", root).stdout).selected;
  const cli = join(scratch, "orca");
  writeFileSync(cli, "#!/bin/sh\nprintf '1.4.282\\n'\n", { mode: 0o700 });
  function make(version, n) {
    const directory = join(scratch, "candidate-" + n);
    const paths = ["platform/macos/manage.mjs", "packages/core/goal-ledger.mts"];
    if (n === "2") paths.push("platform/macos/bind-owner-nas.mts", "packages/runtime/assignments.mjs",
      "packages/runtime/project-session.mjs", "packages/library/checkpoints.mjs");
    const files = paths.map((path) => {
      const target = join(directory, path);
      mkdirSync(dirname(target), { recursive: true });
      const content = Buffer.from("candidate fixture " + n + " " + path);
      writeFileSync(target, content);
      return { path, sha256: hash(content) };
    });
    const manifest = Buffer.from(JSON.stringify({ schema: 1, platform: "darwin", arch: process.arch,
      nodeVersion: process.versions.node, orcaVersion: version, commit: n.repeat(40), files }));
    writeFileSync(join(directory, "manifest.json"), manifest);
    return { directory, expected: hash(manifest) };
  }
  const run = (...args) => {
    const result = command(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const one = make("1.4.282", "1");
  const two = make("1.4.282", "2");
  const otherVersion = make("1.4.285", "3");
  assert.equal(status(), null);
  assert.equal(existsSync(root), false);
  for (const item of [one, two, otherVersion]) run("stage", root, item.expected, item.directory);
  run("stage", root, one.expected, one.directory);
  assert.equal(status(), null);
  run("select", root, one.expected, cli);
  run("select", root, two.expected, cli);
  assert.equal(status(), two.expected);
  assert.equal(existsSync(join(root, "releases", two.expected, "platform/macos/bind-owner-nas.mts")), true);
  assert.equal(existsSync(join(root, "releases", two.expected, "packages/runtime/project-session.mjs")), true);
  run("select", root, otherVersion.expected, cli);
  assert.equal(status(), otherVersion.expected);
  run("select", root, one.expected, cli);
  assert.equal(status(), one.expected);

  const corrupt = make("1.4.282", "4");
  writeFileSync(join(corrupt.directory, "packages/core/goal-ledger.mts"), "changed");
  assert.equal(command("stage", root, corrupt.expected, corrupt.directory).status, 1);
  assert.equal(status(), one.expected);
});

test("the exact Mac distribution stages with its bundled manager and includes the review guide", {
  skip: process.platform !== "darwin",
}, () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), "agent-one-mac-bundle-"));
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const archive = join(scratch.path, "release.tar.gz");
  const built = JSON.parse(execFileSync(process.execPath,
    [join(repo, "release/bundle-macos.mjs"), commit, "1.4.291", archive], { cwd: repo, encoding: "utf8" }));
  assert.equal(built.commit, commit);
  assert.equal(built.sha256, hash(readFileSync(archive)));
  execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", scratch.path]);
  const distribution = join(scratch.path, "Agent-One");
  const manager = join(distribution, "platform/macos/manage.mjs");
  const root = join(scratch.path, "private");
  const digest = readFileSync(join(distribution, "manifest.sha256"), "utf8").trim();
  assert.equal(digest, built.manifestSha256);
  execFileSync(process.execPath, [manager, "stage", root, digest, join(distribution, "package")]);
  assert.equal(hash(readFileSync(join(root, "releases", digest, "manifest.json"))), digest);
  const staged = join(root, "releases", digest);
  execFileSync(process.execPath, ["--input-type=module", "-e",
    'import {pathToFileURL} from "node:url"; await import(pathToFileURL(process.argv[1]));',
    join(staged, "platform/macos/operate.mjs")]);
  const guide = join(distribution, "docs/operations/macos.md");
  assert.match(readFileSync(guide, "utf8"), /\]\(github-review-receipt\.md\)/u);
  assert.match(readFileSync(join(dirname(guide), "github-review-receipt.md"), "utf8"), /receive-github-review\.mjs/u);
  verifyMacUpgrade(realpathSync(scratch.path), distribution, digest);
  verifyMacStop(realpathSync(scratch.path),root,manager,digest);
});

function verifyMacUpgrade(directory, distribution, current) {
  const prepare = join(distribution, "release", "prepare-macos-operations.mjs");
  const home = join(directory, "home");
  const newHome = join(directory, "clean-home");
  const root = join(directory, "upgrade-root");
  const launchers = join(directory, "user's existing launchers");
  const config = join(directory, "upgrade-config.json");
  const orca = join(directory, "upgrade-orca");
  const oldPackage = join(directory, "old-package");
  const approved = { ownerId:"owner", producerId:"ledger-producer", evaluatorId:"ledger-evaluator", orcaExecutable:orca,
    roleProfiles:["secretary","ot"].map(roleId=>({ownerId:"owner",roleId,botId:"bot_"+roleId})) };
  writeFileSync(config, JSON.stringify(approved), { mode: 0o600 });
  writeFileSync(orca, `#!/bin/sh
case "$*" in
  --version) echo 1.4.291 ;;
  "bot list --environment local --json") echo '{"ok":true,"result":{"bots":[{"id":"bot_secretary"},{"id":"bot_ot"}]}}' ;;
  *) exit 1 ;;
esac`, { mode: 0o700 });
  for (const userHome of [home, newHome]) {
    for (const role of ["secretary", "ot"]) {
      const bot = join(userHome, ".orca", "bots", role);
      mkdirSync(bot, { recursive: true });
      writeFileSync(join(bot, "bot.json"), JSON.stringify({ id: "bot_" + role }));
      if (userHome === home) writeFileSync(join(bot, "SOUL.md"), "# 개인 지침\n");
    }
  }
  const packaged = join(distribution, "package");
  const manifest = JSON.parse(readFileSync(join(packaged, "manifest.json"), "utf8"));
  manifest.files = manifest.files.filter(({ path }) => !/\/(?:setup-orca-session\.mjs|codex-recents\.mjs|orca-session-policy\.md)$/u.test(path));
  for (const { path } of manifest.files) {
    mkdirSync(dirname(join(oldPackage, path)), { recursive: true });
    writeFileSync(join(oldPackage, path), readFileSync(join(packaged, path)));
  }
  const previousBytes = JSON.stringify({ ...manifest, commit: "1".repeat(40) });
  const previous = hash(previousBytes);
  writeFileSync(join(oldPackage, "manifest.json"), previousBytes);
  const fault = join(directory,"fail-policy.mjs");
  writeFileSync(fault,`import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module";
const rename = fs.renameSync, read = fs.readFileSync;
const event = name => fs.appendFileSync(process.env.FAULT_EVENTS, name + "\\n");
let wroteOt = false;
fs.renameSync = (from,to) => {
  if (to === process.env.FAULT_POINTER && read(from,"utf8").trim() === process.env.FAULT_CANDIDATE) {
    if (process.env.FAULT_MODE === "select") { event("select refused"); throw Error("Synthetic selection failure"); }
    const result = rename(from,to);
    event("candidate exposed");
    return result;
  }
  if (from.endsWith("/next") && to.endsWith("/ot/SOUL.md")) {
    if (process.env.FAULT_MODE === "write") {
      fs.writeFileSync(process.env.FAULT_OBSERVED, "second role");
      throw Error("Synthetic second-role failure");
    }
    const result = rename(from,to);
    wroteOt = true;
    return result;
  }
  return rename(from,to);
};
fs.readFileSync = (path,...args) => {
  if (wroteOt && typeof path === "string" && path.endsWith("/ot/SOUL.md")) {
    wroteOt = false;
    event("role readback");
    if (process.env.FAULT_MODE === "readback") throw Error("Synthetic readback failure");
  }
  return read(path,...args);
};
syncBuiltinESMExports();`);
  const faultObserved = join(directory,"fault-observed");
  const events = join(directory,"selection-events");
  let injectFault = "";
  const run = (source, digest, target, targetLaunchers, ...args) => spawnSync(process.execPath,
    [prepare, source, digest, target, config, targetLaunchers, ...args],
    { env: { ...process.env, HOME: target === root ? home : newHome,
      ...(injectFault && {NODE_OPTIONS:"--import="+JSON.stringify(fault),FAULT_MODE:injectFault,FAULT_EVENTS:events,
        FAULT_POINTER:join(target,"selected"),FAULT_CANDIDATE:digest,FAULT_OBSERVED:faultObserved}) }, encoding: "utf8" });
  const fresh = run(oldPackage, previous, root, launchers);
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(JSON.parse(fresh.stdout).selected, previous);
  const viewerPlist = join(launchers, JSON.parse(fresh.stdout).viewerLaunchAgent);
  const plistBefore = readFileSync(viewerPlist, "utf8");
  const producer = join(launchers, "producer");
  const launcherBefore = readFileSync(producer, "utf8");
  writeFileSync(producer, "#!/bin/sh\nexit 0\n");
  assert.notEqual(run(packaged, current, root, launchers, "--upgrade").status, 0);
  assert.equal(readFileSync(join(root, "selected"), "utf8").trim(), previous);
  writeFileSync(producer, launcherBefore);
  const beforeLaunchers = () => Object.fromEntries(readdirSync(launchers).map(name=>[name,readFileSync(join(launchers,name))]));
  const before = beforeLaunchers();
  injectFault = "write";
  const failed = run(packaged, current, root, launchers, "--upgrade");
  assert.notEqual(failed.status,0);
  assert.equal(readFileSync(faultObserved,"utf8"),"second role");
  assert.equal(readFileSync(join(root,"selected"),"utf8").trim(),previous);
  assert.deepEqual(beforeLaunchers(),before);
  for (const role of ["secretary","ot"]) {
    const dir = join(home,".orca","bots",role);
    assert.deepEqual(readdirSync(dir).sort(),["SOUL.md","bot.json"]);
    assert.equal(readFileSync(join(dir,"SOUL.md"),"utf8"),"# 개인 지침\n");
  }
  const newRoot = join(directory,"clean-root"), newLaunchers = join(directory,"clean-launchers");
  const failedClean = run(packaged,current,newRoot,newLaunchers);
  assert.notEqual(failedClean.status,0);
  assert.equal(existsSync(join(newRoot,"selected")),false);
  assert.equal(existsSync(newLaunchers),false);
  for (const role of ["secretary","ot"]) assert.deepEqual(readdirSync(join(newHome,".orca","bots",role)),["bot.json"]);
  for (const faultMode of ["readback","select"]) {
    injectFault = faultMode;
    writeFileSync(events,"");
    const failure = run(packaged,current,root,launchers,"--upgrade");
    assert.notEqual(failure.status,0);
    const observed = readFileSync(events,"utf8").trim().split("\n");
    assert.deepEqual(observed,faultMode === "readback" ? ["role readback"] : ["role readback","select refused"]);
    assert.equal(readFileSync(join(root,"selected"),"utf8").trim(),previous);
    assert.deepEqual(beforeLaunchers(),before);
    for (const role of ["secretary","ot"]) assert.equal(readFileSync(join(home,".orca","bots",role,"SOUL.md"),"utf8"),"# 개인 지침\n");
  }
  injectFault = "";
  const upgrade = run(packaged, current, root, launchers, "--upgrade");
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.equal(JSON.parse(upgrade.stdout).previous, previous);
  assert.equal(JSON.parse(upgrade.stdout).sessionPolicy.state, "verified");
  assert.equal(readFileSync(join(root, "selected"), "utf8").trim(), current);
  assert.ok(readFileSync(producer, "utf8").includes(current));
  assert.equal(readFileSync(viewerPlist, "utf8"), plistBefore);
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), approved);
  const soul = join(home, ".orca", "bots", "secretary", "SOUL.md");
  const after = readFileSync(soul, "utf8");
  assert.match(after, /^# 개인 지침\n/);
  assert.match(after, /기존 프로젝트 대화와 워커 재사용/u);
  const installed = run(packaged, current, join(directory, "clean-root"), join(directory, "clean-launchers"));
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(JSON.parse(installed.stdout).sessionPolicy, JSON.parse(upgrade.stdout).sessionPolicy);
  assert.match(readFileSync(join(newHome, ".orca", "bots", "secretary", "SOUL.md"), "utf8"), /기존 프로젝트 대화와 워커 재사용/u);
  const rollback = run(oldPackage, previous, root, launchers, "--upgrade");
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.deepEqual(JSON.parse(execFileSync(join(launchers, "codex-recents"), {env:{...process.env,HOME:home},encoding:"utf8"})), {state:"preview_unavailable"});
  assert.equal(readFileSync(soul, "utf8"), after);
}

function verifyMacStop(directory,root,manager,digest) {
  const config=join(directory,"config.json");
  const orca=join(directory,"synthetic-orca"), observed=join(directory,"listed");
  writeFileSync(orca,`#!/bin/sh
case "$*" in
  --version) echo 1.4.291 ;;
  "bot item list --help") printf 'orca bot item list\\n--here --cursor --status --environment --json --limit\\n' ;;
  "bot item list --here --status in-progress,waiting --limit 2 --environment local --json")
    echo "$ORCA_AGENT_SESSION_ID" > "${observed}"
    echo '{"ok":true,"result":{"items":[]}}' ;;
  *) exit 1 ;;
esac`,{mode:0o700});
  writeFileSync(config,JSON.stringify({ownerId:"owner",projectId:"project",libraryId:"library",producerId:"secretary",
    evaluatorId:"ot",origin:"https://example.invalid",report:{runId:"run_test",senderHandle:"term_test"},orcaExecutable:orca,
    nas:{ownerId:"owner",libraryId:"library",sinkId:"sink",account:"owner",host:"fixture.invalid",
      share:"Synthetic",mountPoint:"/Volumes/Synthetic",project:"Synthetic"}}),{mode:0o600});
  execFileSync(process.execPath,[manager,"select",root,digest,orca]);
  const hook=join(root,"releases",digest,"packages/runtime/orca-wait-command-hook.mjs");
  execFileSync(process.execPath,[hook,"--install",directory,digest,manager,root,config]);
  const {command}=JSON.parse(readFileSync(join(directory,".codex","hooks.json"),"utf8")).hooks.Stop[0].hooks[0];
  execFileSync("/bin/sh",["-c",command],{input:'{"hook_event_name":"Stop"}',
    env:{...process.env,ORCA_AGENT_SESSION_ID:"synthetic-chat"}});
  assert.equal(readFileSync(observed,"utf8").trim(),"synthetic-chat");
}
