// 같은 구독 한도를 나눠 쓰는 PM·검수 배정의 동시 실행 수를 제한하고 자리가 나면 기다린 비서 대화를 깨운다.
import { randomUUID } from "node:crypto";
import os from "node:os";
import { cpuTimes } from "./heavy-command-gate.mjs";
import { sendLocal } from "./receive-github-review.mjs";

const local = ["--environment", "local", "--json"];
// Every Claude bot shares one Claude Max account. The secretary is not counted.
export const capacityLimits = Object.freeze({total:5, deep:2});
// 배포를 마치지 못한 Item의 배정은 다른 Item이 자리를 다 써도 이만큼 더 보낸다. 배포가 멈추면 뒤의 Item도 모두 기다리기 때문이다.
const releaseExtra = 1;
// PC가 이보다 바쁘면 자리가 있어도 새 배정을 미룬다. 일하는 배정이 하나도 없으면 보낸다.
// 무거운 명령은 heavy-command-gate가 따로 줄을 세우므로, CPU만 바쁠 때는 일하는 배정이 cpuFrom개 이상일 때만 미루고 독립 검수(ot)는 미루지 않는다.
export const pcLimits = Object.freeze({cpu:0.85, cpuFrom:3, freeMemory:1.5 * 1024 ** 3});
// CPU는 1~4분 전 기록과 비교한 평균으로 본다. 잠깐 튀는 값으로 배정을 막지 않는다.
const loadWindow = {newest:60_000, oldest:240_000};
// 책임연구원(deep)과 수석연구원(critical) 배정은 어려운 일 자리 하나를 함께 쓴다.
const heavy = tier => tier === "deep" || tier === "critical";
// A woken chat that does not come back in this time is woken again.
const rewakeAfter = 30 * 60_000;
const forgetAfter = 24 * 60 * 60_000;
// A sent assignment counts until its PM chat shows as working.
const holdFor = 3 * 60_000;
// 자리를 기다리는 배정이 있을 때 Orca 작업 목록을 다시 읽는 간격. 5초마다 읽으면 몇 시간 기다리는 동안 Orca를 수천 번 부른다.
const listEvery = 30_000;

// Sends one wake to a chat and reports whether Orca admitted it there.
export async function wakeChat({orca, send=sendLocal}, {chat, text, begin=()=>true}) {
  const requestId = randomUUID();
  const response = await send({target:"orca_session_id:"+chat, text, requestId, begin}, orca);
  const receipt = response?.ok && response.result?.receipt;
  return receipt?.orcaSessionId === chat && receipt.requestId === requestId;
}

// CPU 누적 시간과 바로 쓸 수 있는 메모리를 읽는다. macOS의 빈 메모리 값은 되돌려 쓸 수 있는 부분을 빼고 세므로 보지 않는다.
export const readPc = () => ({...cpuTimes(), freeMemory:process.platform === "win32" ? os.freemem() : undefined});

// pc를 주면 새 배정 전에 CPU와 메모리도 확인한다.
// releasing(목표)이 참이면 배포를 마치지 못한 Item의 배정이다. 먼저 깨우고 여분 자리를 쓰게 한다.
// paused()가 값을 돌려주는 동안(새 판본 설치 대기)은 새 배정을 보내지 않고 기다리게 한다.
export function openWorkCapacity({db, orca, send, limits=capacityLimits, now=Date.now, paused=()=>undefined, releasing=()=>false, pc}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_capacity_wait(
    scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, assignment TEXT NOT NULL,
    chat TEXT NOT NULL, tier TEXT NOT NULL, requested_at INTEGER NOT NULL, woken_at INTEGER, wakes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(scope,goal,revision,assignment)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_capacity_hold(
    scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, assignment TEXT NOT NULL,
    tier TEXT NOT NULL, held_at INTEGER NOT NULL, PRIMARY KEY(scope,goal,revision,assignment)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_pc_load(at INTEGER PRIMARY KEY, idle REAL NOT NULL, total REAL NOT NULL) STRICT`);
  // 자리가 없어서가 아니라 Orca 응답이 늦어 보내지 못한 배정이면 1이다. 깨울 때 이유를 다르게 알린다.
  // 비서와 호스트가 동시에 열어도 한 번만 더하도록 쓰기 잠금을 잡고 확인한다.
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_capacity_wait') WHERE name='timed_out'").get())
      db.exec("ALTER TABLE runtime_capacity_wait ADD COLUMN timed_out INTEGER NOT NULL DEFAULT 0");
    if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_capacity_wait') WHERE name='role'").get())
      db.exec("ALTER TABLE runtime_capacity_wait ADD COLUMN role TEXT");
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  // Adds assignments admitted moments ago and secretaries woken to resend, so two callers cannot take one slot.
  function withPending(use, {holds=true, woken=true, skip}={}) {
    const at = now();
    const counted = {...use, reserved:{admitted:0, woken:0}};
    const add = (tier, kind) => { counted.total += 1; counted.reserved[kind] += 1; if (heavy(tier)) counted.deep += 1; };
    // skip는 지금 보내려는 배정의 key다. 이전 시도가 남긴 이 배정 자신의 hold는 세지 않는다.
    // 배정 대화가 이미 running()에 세어졌으면 hold로 또 세지 않는다. 표나 행이 없으면 hold를 센다.
    const working = new Set(use.chats ?? []);
    const chatOf = working.size && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_assignment'").get()
      ? db.prepare("SELECT chat FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?") : undefined;
    if (holds) for (const row of db.prepare("SELECT tier,scope,goal,revision,assignment FROM runtime_capacity_hold WHERE held_at>=?").all(at - holdFor)) {
      if (skip && row.scope === skip[0] && row.goal === skip[1] && row.revision === skip[2] && row.assignment === skip[3]) continue;
      if (chatOf && working.has(chatOf.get(row.scope, row.goal, row.revision, row.assignment)?.chat)) continue;
      add(row.tier, "admitted");
    }
    if (woken) for (const row of db.prepare("SELECT tier FROM runtime_capacity_wait WHERE woken_at>=?").all(at - rewakeAfter)) add(row.tier, "woken");
    return counted;
  }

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
    return {total:tiers.size, deep:[...tiers.values()].filter(tier=>heavy(tier)).length, chats:[...tiers.keys()]};
  }

  // 뷰어 호스트가 15초마다 CPU 누적 시간을 남긴다. 비서 대화의 도구는 이 기록과 지금 값을 비교한다.
  function recordLoad() {
    if (!pc) return;
    const at = now();
    const {idle, total} = pc();
    db.prepare("DELETE FROM runtime_pc_load WHERE at<?").run(at - loadWindow.oldest);
    db.prepare("INSERT OR REPLACE INTO runtime_pc_load VALUES(?,?,?)").run(at, idle, total);
  }

  // PC가 바쁘면 그 값을, 아니면 undefined를 돌려준다. 기록이 없는 값은 막는 이유로 쓰지 않는다.
  function pcBusy() {
    if (!pc) return undefined;
    const at = now(), {idle, total, freeMemory} = pc();
    const past = db.prepare("SELECT idle,total FROM runtime_pc_load WHERE at BETWEEN ? AND ? ORDER BY at DESC LIMIT 1")
      .get(at - loadWindow.oldest, at - loadWindow.newest);
    const cpu = past && total > past.total && idle >= past.idle ? 1 - (idle - past.idle) / (total - past.total) : undefined;
    const lowMemory = freeMemory < pcLimits.freeMemory;
    if (!(cpu > pcLimits.cpu) && !lowMemory) return undefined;
    return {lowMemory, ...(cpu !== undefined && {cpuPercent:Math.round(cpu * 100)}), ...(freeMemory !== undefined && {freeMemoryMB:Math.round(freeMemory / 1024 ** 2)})};
  }

  // 깨워 두기만 한 대화는 아직 PC를 쓰지 않으므로 CPU 기준에서는 세지 않는다.
  // 배포를 마치지 못한 Item의 배정도 독립 검수처럼 CPU만 바쁠 때는 미루지 않는다.
  const heldByPc = (busy, use, role, urgent) => Boolean(busy) && use.total > 0 &&
    (busy.lowMemory || role !== "ot" && !urgent && use.total - use.reserved.woken >= pcLimits.cpuFrom);

  const fits = (use, tier, urgent) => {
    const extra = urgent ? releaseExtra : 0;
    return use.total < limits.total + extra && (!heavy(tier) || use.deep < limits.deep + extra);
  };

  // Returns undefined when the assignment may be sent now.
  async function admit({scope, goalId, revision, assignmentId, tier="standard", role, chat}) {
    // Invalid input is left to the assignment check that follows.
    if (![scope, goalId, assignmentId].every(value=>typeof value==="string") || !Number.isSafeInteger(revision)) return undefined;
    const key = [scope, goalId, revision, assignmentId];
    const known = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_assignment'").get() &&
      db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?").get(...key);
    // An assignment that already exists is being collected or recovered, not started.
    if (known) return undefined;
    const update = paused();
    if (update) {
      if (chat) db.prepare(`INSERT INTO runtime_capacity_wait(scope,goal,revision,assignment,chat,tier,role,requested_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET woken_at=NULL, wakes=0, timed_out=0, chat=excluded.chat, tier=excluded.tier, role=excluded.role`)
        .run(...key, chat, tier, role ?? null, now());
      return {state:"update_pending", assignmentId, tier, update:update.tag,
        next:chat ? "Agent-One 결함 수정판을 설치하는 동안 새 배정을 보내지 않습니다. 진행 상황을 체크포인트로 남기고 차례를 끝내세요. 설치가 끝나면 Agent-One이 이 대화를 깨우니 같은 배정 ID로 다시 보내세요."
          : "Agent-One 결함 수정판을 설치하는 동안 새 배정을 보내지 않습니다. 설치가 끝난 뒤 같은 배정 ID로 다시 보내세요."};
    }
    const use = await running();
    // Without Orca's list the limit cannot be checked, so the work is not held back.
    if (!use) return undefined;
    const at = now(), urgent = releasing(scope, goalId);
    db.exec("BEGIN IMMEDIATE");
    let admitted, counted, busy;
    try {
      db.prepare("DELETE FROM runtime_capacity_hold WHERE held_at<?").run(at - holdFor);
      // This caller's own wake is its reserved slot.
      const own = db.prepare("SELECT woken_at,tier FROM runtime_capacity_wait WHERE scope=? AND goal=? AND revision=? AND assignment=?").get(...key);
      counted = withPending(use, {skip:key});
      if (Number.isSafeInteger(own?.woken_at) && own.woken_at >= at - rewakeAfter) {
        counted.total -= 1; counted.reserved.woken -= 1; if (heavy(own.tier)) counted.deep -= 1;
      }
      admitted = fits(counted, tier, urgent);
      if (admitted && counted.total > 0) {
        const pcState = pcBusy();
        if (heldByPc(pcState, counted, role, urgent)) { admitted = false; const {lowMemory, ...shown} = pcState; busy = shown; }
      }
      if (admitted) {
        db.prepare("DELETE FROM runtime_capacity_wait WHERE scope=? AND goal=? AND revision=? AND assignment=?").run(...key);
        db.prepare("INSERT INTO runtime_capacity_hold VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET held_at=excluded.held_at").run(...key, tier, at);
      } else if (chat) db.prepare(`INSERT INTO runtime_capacity_wait(scope,goal,revision,assignment,chat,tier,role,requested_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET woken_at=NULL, wakes=0, timed_out=0, chat=excluded.chat, tier=excluded.tier, role=excluded.role`)
      .run(...key, chat, tier, role ?? null, at);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    if (admitted) return undefined;
    if (busy) return {state:"capacity_full", reason:"pc_busy", assignmentId, tier, running:use.total, pc:busy, limits:{...limits},
      next:chat ? "PC의 CPU나 메모리에 여유가 없어 배정을 보내지 않았습니다. 다른 독립 단계를 이어가세요. 여유가 생기면 Agent-One이 이 대화를 깨우니 같은 배정 ID로 다시 보내세요."
        : "PC의 CPU나 메모리에 여유가 없어 배정을 보내지 않았습니다. 이 대화는 등록된 원래 대화가 아니어서 알림을 받을 수 없으니 나중에 같은 배정 ID로 다시 보내세요."};
    // running은 지금 일하는 대화 수이고, 방금 보낸 배정(3분)과 깨워 둔 대화(30분)는 자리를 예약해 counted에 더해진다.
    const reservedNote = counted.reserved.admitted + counted.reserved.woken
      ? ` 일하는 대화 ${use.total}개 외에 방금 보낸 배정 ${counted.reserved.admitted}개와 깨워 둔 대화 ${counted.reserved.woken}개가 자리를 예약해 총 ${counted.total}/${limits.total}입니다.` : "";
    return {state:"capacity_full", assignmentId, tier, running:use.total, runningDeep:use.deep, counted:counted.total, countedDeep:counted.deep,
      reserved:{...counted.reserved}, limits:{...limits},
      next:(chat ? "동시 실행 자리가 없어 배정을 보내지 않았습니다. 다른 독립 단계를 이어가세요. 자리가 나면 Agent-One이 이 대화를 깨우니 같은 배정 ID로 다시 보내세요."
        : "동시 실행 자리가 없어 배정을 보내지 않았습니다. 이 대화는 등록된 원래 대화가 아니어서 자리 알림을 받을 수 없으니 나중에 같은 배정 ID로 다시 보내세요.") + reservedNote};
  }

  // Orca 응답이 늦어 아무것도 기록하지 못한 배정을 적어 두고, 원래 대화를 깨워 같은 배정 ID로 다시 보내게 한다.
  function resendLater({scope, goalId, revision, assignmentId, tier="standard", role, chat}) {
    const key = [scope, goalId, revision, assignmentId];
    db.prepare("DELETE FROM runtime_capacity_hold WHERE scope=? AND goal=? AND revision=? AND assignment=?").run(...key);
    if (chat) db.prepare(`INSERT INTO runtime_capacity_wait(scope,goal,revision,assignment,chat,tier,role,requested_at,timed_out)
      VALUES(?,?,?,?,?,?,?,?,1) ON CONFLICT DO UPDATE SET woken_at=NULL, wakes=0, timed_out=1, chat=excluded.chat, tier=excluded.tier, role=excluded.role`)
      .run(...key, chat, tier, role ?? null, now());
    return {state:"not_sent", reason:"orca_timeout", assignmentId, tier,
      next:"Orca 응답이 늦어 배정을 보내지 못했습니다. 자리를 기다리는 것이 아닙니다. 지금 같은 배정 ID로 다시 보내세요." +
        (chat ? " 다시 보내지 못한 채 차례가 끝나면 Agent-One이 이 대화를 깨웁니다." : "")};
  }

  let nextList = 0;
  async function reconcile() {
    // 설치를 기다리는 동안은 자리가 나도 깨우지 않는다. 설치가 끝나면 다음 확인에서 차례대로 깨운다.
    if (paused()) return;
    const at = now();
    db.prepare("DELETE FROM runtime_capacity_wait WHERE requested_at<?").run(at - forgetAfter);
    // A waiter woken twice without resending gives up its place, so it cannot keep reserving a slot.
    db.prepare("DELETE FROM runtime_capacity_wait WHERE woken_at<? AND wakes>=2").run(at - rewakeAfter);
    db.prepare("UPDATE runtime_capacity_wait SET woken_at=NULL WHERE woken_at<?").run(at - rewakeAfter);
    const waiting = db.prepare("SELECT * FROM runtime_capacity_wait WHERE woken_at IS NULL ORDER BY requested_at,rowid").all()
      .map(row => ({...row, urgent:releasing(row.scope, row.goal)})).sort((a, b) => b.urgent - a.urgent);
    if (!waiting.length || at < nextList) return;
    nextList = at + listEvery;
    const use = await running();
    if (!use) return;
    db.prepare("DELETE FROM runtime_capacity_hold WHERE held_at<?").run(at - holdFor);
    const planned = withPending(use);
    const busy = pcBusy();
    for (const row of waiting) {
      if (!fits(planned, row.tier, row.urgent) || heldByPc(busy, planned, row.role, row.urgent)) continue;
      const key = [row.scope, row.goal, row.revision, row.assignment];
      const text = [row.timed_out ? "Agent-One: Orca 응답이 늦어 보내지 못한 배정이 남아 있습니다." : "Agent-One: 동시 실행 자리가 생겼습니다.",
        `보류했던 배정 ${row.assignment}(목표 ${row.goal} r${row.revision})를 같은 배정 ID로 다시 보내세요.`,
        "이 알림은 승인이나 완료 근거가 아닙니다."].join("\n");
      const claim = () => db.prepare(`UPDATE runtime_capacity_wait SET woken_at=?, wakes=wakes+1 WHERE scope=? AND goal=? AND revision=?
        AND assignment=? AND woken_at IS NULL`).run(at, ...key).changes === 1;
      try {
        if (await wakeChat({orca, send}, {chat:row.chat, text, begin:claim})) {
          planned.total += 1;
          if (heavy(row.tier)) planned.deep += 1;
        }
      } catch { /* The row is woken again after rewakeAfter. */ }
    }
  }

  // 이 대화로 자리 알림이 돌아올 배정이다. 포기했거나 잊은 행은 reconcile이 지운다.
  function waitingFor({scope, goals, chat}) {
    const find = db.prepare("SELECT assignment FROM runtime_capacity_wait WHERE scope=? AND goal=? AND revision=? AND chat=? AND requested_at>=? ORDER BY requested_at,rowid");
    return goals.flatMap(({goal, revision}) => find.all(scope, goal, revision, chat, now() - forgetAfter).map(row=>row.assignment));
  }

  return {admit, resendLater, recordLoad, reconcile, running, waitingFor};
}
