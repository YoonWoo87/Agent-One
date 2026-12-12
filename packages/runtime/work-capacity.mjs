// 같은 구독 한도를 나눠 쓰는 PM·검수 배정의 동시 실행 수를 제한하고 자리가 나면 기다린 비서 대화를 깨운다.
import { randomUUID } from "node:crypto";
import { sendLocal } from "./receive-github-review.mjs";

const local = ["--environment", "local", "--json"];
// Every Claude bot shares one Claude Max account. The secretary is not counted.
export const capacityLimits = Object.freeze({total:3, deep:1});
// A woken chat that does not come back in this time is woken again.
const rewakeAfter = 30 * 60_000;
const forgetAfter = 24 * 60 * 60_000;

// Sends one wake to a chat and reports whether Orca admitted it there.
export async function wakeChat({orca, send=sendLocal}, {chat, text, begin=()=>true}) {
  const requestId = randomUUID();
  const response = await send({target:"orca_session_id:"+chat, text, requestId, begin}, orca);
  const receipt = response?.ok && response.result?.receipt;
  return receipt?.orcaSessionId === chat && receipt.requestId === requestId;
}

export function openWorkCapacity({db, orca, send, limits=capacityLimits, now=Date.now}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_capacity_wait(
    scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, assignment TEXT NOT NULL,
    chat TEXT NOT NULL, tier TEXT NOT NULL, requested_at INTEGER NOT NULL, woken_at INTEGER,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT`);

  // Counts assignment chats that Orca reports as working, across every project on this PC.
  async function running() {
    const list = await orca(["agent","list","--state","working",...local]).catch(()=>undefined);
    if (!list?.ok || !Array.isArray(list.result?.agents)) return undefined;
    const working = new Set(list.result.agents.map(agent=>agent?.orcaSessionId).filter(Boolean));
    if (!working.size) return {total:0, deep:0, chats:[]};
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_assignment'").get();
    if (!exists) return {total:0, deep:0, chats:[]};
    const tiers = new Map();
    for (const row of db.prepare(`SELECT chat,json_extract(body,'$.tier') AS tier FROM runtime_assignment
      WHERE sending=1 AND chat IS NOT NULL ORDER BY rowid`).all())
      if (working.has(row.chat)) tiers.set(row.chat, row.tier ?? "standard");
    return {total:tiers.size, deep:[...tiers.values()].filter(tier=>tier==="deep").length, chats:[...tiers.keys()]};
  }

  const fits = (use, tier) => use.total < limits.total && (tier !== "deep" || use.deep < limits.deep);

  // Returns undefined when the assignment may be sent now.
  async function admit({scope, goalId, revision, assignmentId, tier="standard", chat}) {
    // Invalid input is left to the assignment check that follows.
    if (![scope, goalId, assignmentId].every(value=>typeof value==="string") || !Number.isSafeInteger(revision)) return undefined;
    const key = [scope, goalId, revision, assignmentId];
    const known = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_assignment'").get() &&
      db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?").get(...key);
    // An assignment that already exists is being collected or recovered, not started.
    if (known) return undefined;
    const use = await running();
    // Without Orca's list the limit cannot be checked, so the work is not held back.
    if (!use || fits(use, tier)) {
      db.prepare("DELETE FROM runtime_capacity_wait WHERE scope=? AND goal=? AND revision=? AND assignment=?").run(...key);
      return undefined;
    }
    if (chat) db.prepare(`INSERT INTO runtime_capacity_wait(scope,goal,revision,assignment,chat,tier,requested_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET woken_at=NULL, chat=excluded.chat, tier=excluded.tier`)
      .run(...key, chat, tier, now());
    return {state:"capacity_full", assignmentId, tier, running:use.total, runningDeep:use.deep, limits:{...limits},
      next:"동시 실행 자리가 없어 배정을 보내지 않았습니다. 다른 독립 단계를 이어가세요. 자리가 나면 Agent-One이 이 대화를 깨우니 같은 배정 ID로 다시 보내세요."};
  }

  async function reconcile() {
    const at = now();
    db.prepare("DELETE FROM runtime_capacity_wait WHERE requested_at<?").run(at - forgetAfter);
    db.prepare("UPDATE runtime_capacity_wait SET woken_at=NULL WHERE woken_at<?").run(at - rewakeAfter);
    const waiting = db.prepare("SELECT * FROM runtime_capacity_wait WHERE woken_at IS NULL ORDER BY requested_at,rowid").all();
    if (!waiting.length) return;
    const use = await running();
    if (!use) return;
    const planned = {...use};
    for (const row of waiting) {
      if (!fits(planned, row.tier)) continue;
      const key = [row.scope, row.goal, row.revision, row.assignment];
      const text = ["Agent-One: 동시 실행 자리가 생겼습니다.",
        `보류했던 배정 ${row.assignment}(목표 ${row.goal} r${row.revision})를 같은 배정 ID로 다시 보내세요.`,
        "이 알림은 승인이나 완료 근거가 아닙니다."].join("\n");
      const claim = () => db.prepare(`UPDATE runtime_capacity_wait SET woken_at=? WHERE scope=? AND goal=? AND revision=?
        AND assignment=? AND woken_at IS NULL`).run(at, ...key).changes === 1;
      try {
        if (await wakeChat({orca, send}, {chat:row.chat, text, begin:claim})) {
          planned.total += 1;
          if (row.tier === "deep") planned.deep += 1;
        }
      } catch { /* The row is woken again after rewakeAfter. */ }
    }
  }

  return {admit, reconcile, running};
}
