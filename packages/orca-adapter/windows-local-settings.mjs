// 기존 Windows 설치가 새 릴리스의 로컬 봇 설정을 이어받고 결과를 기록한다.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runCodexRecentsPreview } from "./codex-recents.mjs";
import { applyLocalOrcaSessionPolicy } from "./setup-orca-session.mjs";

export async function updateLocalSettings({ configPath, config, policy, roles, installPath, inventory,
  botsRoot = join(realpathSync(homedir()), ".orca", "bots"), arrange = runCodexRecentsPreview }) {
  const file = join(dirname(configPath), ".agent-one-local-settings.sqlite");
  const key = JSON.stringify([2, installPath, config.ownerId, config.producerId, config.evaluatorId, config.librarianId,
    config.roleProfiles?.map(({ roleId, botId, ownerId }) => [roleId, botId, ownerId])]);
  const database = new DatabaseSync(file, { timeout: 250 });
  let saved;
  try {
    database.exec("BEGIN IMMEDIATE");
    database.exec("CREATE TABLE IF NOT EXISTS local_settings (id INTEGER PRIMARY KEY CHECK(id = 1), key TEXT, result TEXT)");
    const record = database.prepare("SELECT key, result FROM local_settings WHERE id = 1").get();
    const prior = record?.key === key ? JSON.parse(record.result) : undefined;
    if (prior?.sessionPolicy?.state === "verified" && Array.isArray(prior.botHomes)) {
      saved = prior;
    } else {
      const { botHomes, ...sessionPolicy } = await applyLocalOrcaSessionPolicy({
        botsRoot, config, inventory, rolesURL: roles, policyURL: policy,
      });
      saved = { sessionPolicy, botHomes };
      database.prepare("INSERT OR REPLACE INTO local_settings (id, key, result) VALUES (1, ?, ?)")
        .run(key, JSON.stringify(saved));
    }
    database.exec("COMMIT");
  } catch (error) {
    if (error.code === "ERR_SQLITE_ERROR" && [5, 6].includes(error.errcode)) return { state: "settings_update_in_progress" };
    throw error;
  } finally {
    database.close();
  }
  const codexRecents = saved.botHomes ? await arrange({ botHomes: new Set(saved.botHomes) }) : undefined;
  return { sessionPolicy: saved.sessionPolicy, codexRecents };
}
