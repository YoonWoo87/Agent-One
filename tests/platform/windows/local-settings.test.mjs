// 기존 Windows 설치의 설정 갱신과 사용자 데이터 보존을 검증한다.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateLocalSettings } from "../../../packages/orca-adapter/windows-local-settings.mjs";
import { setupOrcaSessionPolicy } from "../../../packages/orca-adapter/setup-orca-session.mjs";

test("Windows reload applies the signed release settings once and preserves the existing state", async () => {
  using scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-win-settings-"));
  const configPath = join(scratch.path, "config.json");
  const config = { ownerId: "owner", producerId: "ledger_producer", evaluatorId: "ledger_evaluator", roleProfiles: [
    { ownerId: "owner", roleId: "secretary", botId: "bot_secretary" },
    { ownerId: "owner", roleId: "ot", botId: "bot_ot" },
  ] };
  const configBytes = JSON.stringify(config);
  writeFileSync(configPath, configBytes);
  const db = join(scratch.path, "runtime.sqlite");
  writeFileSync(db, "existing runtime");
  const inventory = config.roleProfiles.map(({ botId }) => ({ id: botId }));
  for (const { id } of inventory) {
    const bot = join(scratch.path, id);
    mkdirSync(bot);
    writeFileSync(join(bot, "bot.json"), JSON.stringify({ id }));
    writeFileSync(join(bot, "SOUL.md"), "# 개인 지침\n");
  }
  let cleanups = 0;
  const options = { configPath, config, inventory, botsRoot: scratch.path, installPath: "signed-first",
    roles: new URL("../../../profiles/roles.json", import.meta.url),
    policy: new URL("../../../profiles/orca-session-policy.md", import.meta.url),
    arrange: async ({ botHomes }) => {
      assert.equal(botHomes.size, 2);
      return { state: "preview", idleSystemCandidates: ++cleanups };
    } };
  const applied = await updateLocalSettings(options);
  assert.equal(applied.sessionPolicy.state, "verified");
  assert.equal(applied.codexRecents.idleSystemCandidates, 1);
  const afterAccountSwitch = await updateLocalSettings(options);
  assert.deepEqual(afterAccountSwitch.sessionPolicy, applied.sessionPolicy);
  assert.equal(afterAccountSwitch.codexRecents.idleSystemCandidates, 2);
  const nextPolicy = join(scratch.path, "policy.md");
  writeFileSync(nextPolicy, readFileSync(options.policy, "utf8") + "\n새 릴리스 지침\n");
  await updateLocalSettings({ ...options, installPath: "signed-next", policy: nextPolicy });
  assert.equal(cleanups, 3);
  const soul = readFileSync(join(scratch.path, "bot_secretary", "SOUL.md"), "utf8");
  assert.match(soul, /^# 개인 지침\n/);
  assert.equal(soul.split("새 릴리스 지침").length, 2);
  assert.equal(readFileSync(configPath, "utf8"), configBytes);
  assert.equal(readFileSync(db, "utf8"), "existing runtime");
});

test("preflight refuses an edited role or unsupported SOUL encoding without modifying other roles", () => {
  using scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-policy-preflight-"));
  const inventory = [{ id: "native-secretary" }, { id: "native-ot" }];
  const paths = inventory.map(({ id }) => {
    const folder = join(scratch.path, id);
    mkdirSync(folder);
    writeFileSync(join(folder, "bot.json"), JSON.stringify({ id }));
    const soul = join(folder, "SOUL.md");
    writeFileSync(soul, "# 기존 역할 지침\n");
    return soul;
  });
  const input = { botsRoot: scratch.path, inventory, roles: { secretary: {}, ot: {} },
    config: { ownerId: "owner", producerId: "ledger-producer", evaluatorId: "ledger-evaluator",
      roleProfiles: [{ ownerId: "owner", roleId: "secretary", botId: inventory[0].id },
        { ownerId: "owner", roleId: "ot", botId: inventory[1].id }] },
    policy: "# Orca 설치 규칙\n관리 블록\n" };
  const before = readFileSync(paths[0]);
  const prepared = setupOrcaSessionPolicy({ ...input, prepareOnly: true });
  writeFileSync(paths[1], "독립 사용자 수정");
  let activated = false;
  assert.throws(() => prepared.apply(() => { activated = true; }), /changed during setup/u);
  assert.equal(activated, false);
  assert.deepEqual(readFileSync(paths[0]), before);
  assert.equal(readFileSync(paths[1], "utf8"), "독립 사용자 수정");

  const userEdited = readFileSync(paths[1]);
  const forActivation = setupOrcaSessionPolicy({ ...input, prepareOnly: true });
  assert.throws(() => forActivation.apply(() => {
    for (const path of paths) assert.match(readFileSync(path, "utf8"), /관리 블록/u);
    throw new Error("Synthetic release selection error");
  }), /Synthetic release selection error/u);
  assert.deepEqual(readFileSync(paths[0]), before);
  assert.deepEqual(readFileSync(paths[1]), userEdited);

  const unsupported = Buffer.from([0xff, 0xfe, 0x23, 0, 0x41, 0]);
  writeFileSync(paths[1], unsupported);
  assert.throws(() => setupOrcaSessionPolicy(input), /not valid UTF-8/u);
  assert.deepEqual(readFileSync(paths[0]), before);
  assert.deepEqual(readFileSync(paths[1]), unsupported);
});
