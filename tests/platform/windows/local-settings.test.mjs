// 기존 Windows 설치의 설정 갱신과 사용자 데이터 보존을 검증한다.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateLocalSettings } from "../../../packages/orca-adapter/windows-local-settings.mjs";

test("Windows reload applies the signed release settings once and preserves the existing state", async () => {
  using scratch = mkdtempDisposableSync(join(realpathSync(tmpdir()), "agent-one-win-settings-"));
  const configPath = join(scratch.path, "config.json");
  const config = { ownerId: "owner", producerId: "bot_secretary", evaluatorId: "bot_ot" };
  const configBytes = JSON.stringify(config);
  writeFileSync(configPath, configBytes);
  const db = join(scratch.path, "runtime.sqlite");
  writeFileSync(db, "existing runtime");
  const inventory = [{ id: config.producerId }, { id: config.evaluatorId }];
  for (const { id } of inventory) {
    const bot = join(scratch.path, id);
    mkdirSync(bot);
    writeFileSync(join(bot, "bot.json"), JSON.stringify({ id }));
    writeFileSync(join(bot, "SOUL.md"), "# 개인 지침\n");
  }
  let cleanups = 0;
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const options = { configPath, config, inventory, botsRoot: scratch.path, installPath: "signed-first",
    roles: new URL("../../../profiles/roles.json", import.meta.url),
    policy: new URL("../../../profiles/orca-session-policy.md", import.meta.url),
    arrange: async ({ botHomes }) => {
      assert.equal(botHomes.size, 2);
      cleanups++;
      entered.resolve();
      await gate.promise;
      return { state: "preview", unconfirmed: 1 };
    } };
  const first = updateLocalSettings(options);
  await entered.promise;
  try {
    assert.deepEqual(await updateLocalSettings(options), { state: "settings_update_in_progress" });
  } finally {
    gate.resolve();
  }
  const applied = await first;
  assert.equal(applied.codexRecents.state, "preview");
  assert.deepEqual(await updateLocalSettings(options), applied);
  assert.equal(cleanups, 1);
  const nextPolicy = join(scratch.path, "policy.md");
  writeFileSync(nextPolicy, readFileSync(options.policy, "utf8") + "\n새 릴리스 지침\n");
  await updateLocalSettings({ ...options, installPath: "signed-next", policy: nextPolicy });
  assert.equal(cleanups, 2);
  const soul = readFileSync(join(scratch.path, config.producerId, "SOUL.md"), "utf8");
  assert.match(soul, /^# 개인 지침\n/);
  assert.equal(soul.split("새 릴리스 지침").length, 2);
  assert.equal(readFileSync(configPath, "utf8"), configBytes);
  assert.equal(readFileSync(db, "utf8"), "existing runtime");
});
