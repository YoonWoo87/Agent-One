// 같은 구독 한도를 나눠 쓰는 PM·검수 배정의 동시 실행 수를 제한하고 자리가 나면 기다린 비서 대화를 깨운다.
import { randomUUID } from "node:crypto";
import os from "node:os";
import { cpuTimes } from "./heavy-command-gate.mjs";
import { sendLocal } from "./receive-github-review.mjs";

const local = ["--environment", "local", "--json"];
// Every Claude bot shares one Claude Max account. The secretary is not counted.
// items는 PC 여유와 관계없이 한꺼번에 진행하는 Item 수다. 이보다 많으면 PC에 여유(pcLimits.roomy)가 있을 때만 전체 자리(total)까지 새 Item을 시작한다.
export const capacityLimits = Object.freeze({total:5, deep:2, items:3});
// 배포를 마치지 못한 Item의 배정은 다른 Item이 자리를 다 써도 이만큼 더 보낸다. 배포가 멈추면 뒤의 Item도 모두 기다리기 때문이다.
const releaseExtra = 1;
// PC가 이보다 바쁘면 자리가 있어도 새 배정을 미룬다. 일하는 배정이 하나도 없으면 보낸다.
// 무거운 명령은 heavy-command-gate가 따로 줄을 세우므로, CPU만 바쁠 때는 일하는 배정이 cpuFrom개 이상일 때만 미루고 독립 검수(ot)는 미루지 않는다.
export const pcLimits = Object.freeze({cpu:0.85, cpuFrom:3, freeMemory:1.5 * 1024 ** 3,
  // 이만큼 비어 있으면 여유가 있다고 본다. 막는 기준보다 넉넉하게 두어 새 Item이 들어와도 바로 막히지 않게 한다.
  roomy:Object.freeze({cpu:0.6, freeMemory:2.5 * 1024 ** 3})});
// CPU는 1~4분 전 기록과 비교한 평균으로 본다. 잠깐 튀는 값으로 배정을 막지 않는다.
const loadWindow = {newest:60_000, oldest:240_000};
// 부하 조절의 효과를 나중에 비교할 수 있게 기록은 이틀 동안 남긴다.
const loadKept = 2 * 24 * 60 * 60_000;
// 책임연구원(deep)과 수석연구원(critical) 배정은 어려운 일 자리 하나를 함께 쓴다.
const heavy = tier => tier === "deep" || tier === "critical";
// A woken chat that does not come back in this time is woken again.
const rewakeAfter = 30 * 60_000;
// 깨운 대화가 다시 보내기까지 자리를 맡아 두는 시간. 넘으면 다음 배정이 그 자리를 쓰고, 깨운 배정은 순서를 유지한다.
const reserveFor = 5 * 60_000;
const forgetAfter = 24 * 60 * 60_000;
// 지나간 대기 기록을 남겨 두는 기간. 어디서 얼마나 기다렸는지 나중에 잴 때 쓴다.
const historyKept = 30 * 24 * 60 * 60_000;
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
// requested(목표)가 참이면 사람이 직접 요청한 Item의 배정이다. 봇이 찾은 일보다 먼저 보낸다.
// itemOf(목표)는 그 목표가 속한 Item이다. 먼저 시작한 Item의 배정을 먼저 보낸다.
// paused()가 값을 돌려주는 동안(새 판본 설치 대기)은 새 배정을 보내지 않고 기다리게 한다.
export function openWorkCapacity({db, orca, send, limits=capacityLimits, now=Date.now, paused=()=>undefined, releasing=()=>false, requested=()=>false, itemOf=()=>undefined, pc}) {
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
    if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_capacity_wait') WHERE name='reason'").get())
      db.exec("ALTER TABLE runtime_capacity_wait ADD COLUMN reason TEXT");
    // 대기 행은 여러 곳에서 지운다. 어디서 지우든 지나간 대기가 남도록 지울 때 옮겨 적는다.
    db.exec(`CREATE TABLE IF NOT EXISTS runtime_capacity_wait_history(
      scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL, assignment TEXT NOT NULL,
      tier TEXT NOT NULL, role TEXT, reason TEXT, requested_at INTEGER NOT NULL, ended_at INTEGER NOT NULL) STRICT;
      CREATE TRIGGER IF NOT EXISTS runtime_capacity_wait_ended AFTER DELETE ON runtime_capacity_wait BEGIN
        INSERT INTO runtime_capacity_wait_history VALUES(OLD.scope,OLD.goal,OLD.revision,OLD.assignment,OLD.tier,OLD.role,OLD.reason,
          OLD.requested_at,CAST(unixepoch('subsec')*1000 AS INTEGER)); END`);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  const hasAssignments = () => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_assignment'").get());
  const itemKey = (scope, goal) => itemOf(scope, goal) ?? JSON.stringify([scope, goal]);

  // Item마다 첫 배정의 순서다. 없으면 아직 시작하지 않은 Item이다.
  function startedItems() {
    const started = new Map();
    if (hasAssignments()) for (const {scope, goal, first} of
      db.prepare("SELECT scope,goal,min(rowid) AS first FROM runtime_assignment GROUP BY scope,goal ORDER BY first").all()) {
      const item = itemKey(scope, goal);
      if (!started.has(item)) started.set(item, first);
    }
    return started;
  }

  // 보내는 순서. 배포를 마치지 못한 Item, 사람이 요청한 Item, 먼저 시작한 Item, 먼저 요청한 배정 순이다.
  const rank = (row, started) => {
    const item = itemKey(row.scope, row.goal);
    return {...row, item, urgent:Boolean(releasing(row.scope, row.goal)), requested:Boolean(requested(row.scope, row.goal)), first:started.get(item) ?? Infinity};
  };
  const inOrder = (a, b) => b.urgent - a.urgent || b.requested - a.requested || (a.first === b.first ? 0 : a.first - b.first) || a.requested_at - b.requested_at || a.rowid - b.rowid;

  // 방금 보낸 배정을 더해, 동시에 보낸 두 배정이 한 자리를 함께 쓰지 않게 한다.
  function withHolds(use, skip) {
    const counted = {...use, items:new Set(use.items), reserved:{admitted:0, woken:0}};
    // skip는 지금 보내려는 배정의 key다. 이전 시도가 남긴 이 배정 자신의 hold는 세지 않는다.
    // 배정 대화가 이미 running()에 세어졌으면 hold로 또 세지 않는다. 표나 행이 없으면 hold를 센다.
    const working = new Set(use.chats ?? []);
    const chatOf = working.size && hasAssignments()
      ? db.prepare("SELECT chat FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?") : undefined;
    for (const row of db.prepare("SELECT tier,scope,goal,revision,assignment FROM runtime_capacity_hold WHERE held_at>=?").all(now() - holdFor)) {
      if (skip && row.scope === skip[0] && row.goal === skip[1] && row.revision === skip[2] && row.assignment === skip[3]) continue;
      if (chatOf && working.has(chatOf.get(row.scope, row.goal, row.revision, row.assignment)?.chat)) continue;
      take(counted, {...row, item:itemKey(row.scope, row.goal)}, "admitted");
    }
    return counted;
  }
  function take(counted, row, kind) {
    counted.total += 1; counted.reserved[kind] += 1; counted.items.add(row.item);
    if (heavy(row.tier)) counted.deep += 1;
  }

  // Counts assignment chats that Orca reports as working, across every project on this PC.
  async function running() {
    const list = await orca(["agent","list","--state","working",...local]).catch(()=>undefined);
    if (!list?.ok || !Array.isArray(list.result?.agents)) return undefined;
    const working = new Set(list.result.agents.map(agent=>agent?.orcaSessionId).filter(Boolean));
    if (!working.size || !hasAssignments()) return {total:0, deep:0, chats:[], items:[]};
    const tiers = new Map(), items = new Map();
    for (const row of db.prepare(`SELECT chat,scope,goal,json_extract(body,'$.tier') AS tier FROM runtime_assignment
      WHERE sending=1 AND chat IS NOT NULL ORDER BY rowid`).all())
      if (working.has(row.chat)) { tiers.set(row.chat, row.tier ?? "standard"); items.set(row.chat, itemKey(row.scope, row.goal)); }
    return {total:tiers.size, deep:[...tiers.values()].filter(tier=>heavy(tier)).length, chats:[...tiers.keys()], items:[...items.values()]};
  }

  // 뷰어 호스트가 15초마다 CPU 누적 시간을 남긴다. 비서 대화의 도구는 이 기록과 지금 값을 비교한다.
  function recordLoad() {
    if (!pc) return;
    const at = now();
    const {idle, total} = pc();
    db.prepare("DELETE FROM runtime_pc_load WHERE at<?").run(at - loadKept);
    db.prepare("INSERT OR REPLACE INTO runtime_pc_load VALUES(?,?,?)").run(at, idle, total);
  }

  // PC가 바쁘면 busy에 그 값을 담고, 새 Item을 더 시작할 여유가 있으면 roomy가 참이다. CPU 기록이 아직 없으면 바쁜 것으로도, 여유 있는 것으로도 보지 않는다. 메모리는 Windows에서만 본다.
  function readLoad() {
    if (!pc) return {};
    const at = now(), {idle, total, freeMemory} = pc();
    const past = db.prepare("SELECT idle,total FROM runtime_pc_load WHERE at BETWEEN ? AND ? ORDER BY at DESC LIMIT 1")
      .get(at - loadWindow.oldest, at - loadWindow.newest);
    const cpu = past && total > past.total && idle >= past.idle ? 1 - (idle - past.idle) / (total - past.total) : undefined;
    const lowMemory = freeMemory < pcLimits.freeMemory;
    const roomy = cpu <= pcLimits.roomy.cpu && !(freeMemory < pcLimits.roomy.freeMemory);
    if (!(cpu > pcLimits.cpu) && !lowMemory) return {roomy};
    return {roomy, busy:{lowMemory, ...(cpu !== undefined && {cpuPercent:Math.round(cpu * 100)}), ...(freeMemory !== undefined && {freeMemoryMB:Math.round(freeMemory / 1024 ** 2)})}};
  }

  // 깨워 두기만 한 대화는 아직 PC를 쓰지 않으므로 CPU 기준에서는 세지 않는다.
  // 배포를 마치지 못한 Item의 배정도 독립 검수처럼 CPU만 바쁠 때는 미루지 않는다.
  const heldByPc = (busy, use, role, urgent) => Boolean(busy) && use.total > 0 &&
    (busy.lowMemory || role !== "ot" && !urgent && use.total - use.reserved.woken >= pcLimits.cpuFrom);

  const fits = (use, tier, urgent) => {
    const extra = urgent ? releaseExtra : 0;
    return use.total < limits.total + extra && (!heavy(tier) || use.deep < limits.deep + extra);
  };

  // 이 배정을 막는 이유를 돌려준다. 막지 않으면 undefined다.
  const blocked = (use, row, {busy, roomy}) => {
    if (!fits(use, row.tier, row.urgent)) return "slots";
    if (!row.urgent && !row.requested && row.first === Infinity && !use.items.has(row.item) && use.items.size >= limits.items && !roomy) return "items";
    return heldByPc(busy, use, row.role, row.urgent) ? "pc" : undefined;
  };

  // Returns undefined when the assignment may be sent now.
  async function admit({scope, goalId, revision, assignmentId, tier="standard", role, chat}) {
    // Invalid input is left to the assignment check that follows.
    if (![scope, goalId, assignmentId].every(value=>typeof value==="string") || !Number.isSafeInteger(revision)) return undefined;
    const key = [scope, goalId, revision, assignmentId];
    const known = hasAssignments() &&
      db.prepare("SELECT 1 FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?").get(...key);
    // An assignment that already exists is being collected or recovered, not started.
    if (known) return undefined;
    const update = paused();
    if (update) {
      if (chat) db.prepare(`INSERT INTO runtime_capacity_wait(scope,goal,revision,assignment,chat,tier,role,requested_at,reason)
        VALUES(?,?,?,?,?,?,?,?,'update') ON CONFLICT DO UPDATE SET woken_at=NULL, wakes=0, timed_out=0, chat=excluded.chat, tier=excluded.tier, role=excluded.role, reason=excluded.reason`)
        .run(...key, chat, tier, role ?? null, now());
      return {state:"update_pending", assignmentId, tier, update:update.tag,
        next:chat ? "Agent-One 결함 수정판을 설치하는 동안 새 배정을 보내지 않습니다. 진행 상황을 체크포인트로 남기고 차례를 끝내세요. 설치가 끝나면 Agent-One이 이 대화를 깨우니 같은 배정 ID로 다시 보내세요."
          : "Agent-One 결함 수정판을 설치하는 동안 새 배정을 보내지 않습니다. 설치가 끝난 뒤 같은 배정 ID로 다시 보내세요."};
    }
    const use = await running();
    // Without Orca's list the limit cannot be checked, so the work is not held back.
    if (!use) return undefined;
    const at = now();
    db.exec("BEGIN IMMEDIATE");
    let reason, counted, busy;
    try {
      db.prepare("DELETE FROM runtime_capacity_hold WHERE held_at<?").run(at - holdFor);
      const started = startedItems(), waiting = db.prepare("SELECT *,rowid FROM runtime_capacity_wait").all();
      const mine = row => row.scope === scope && row.goal === goalId && row.revision === revision && row.assignment === assignmentId;
      const own = rank({scope, goal:goalId, tier, role, requested_at:at, rowid:Infinity, ...waiting.find(mine), tier, role}, started);
      const pcState = readLoad();
      counted = withHolds(use, key);
      // 앞선 순서의 배정이 지금 쓸 수 있는 자리는 남겨 둔다. 깨운 지 오래됐거나 지금 보낼 수 없는 배정은 자리를 잡지 않는다.
      for (const row of waiting.filter(row=>!mine(row) && (row.woken_at === null || row.woken_at >= at - reserveFor)).map(row=>rank(row, started)).sort(inOrder))
        if (inOrder(row, own) < 0 && (row.woken_at !== null || !blocked(counted, row, pcState))) take(counted, row, "woken");
      reason = blocked(counted, own, pcState);
      if (reason === "pc") { const {lowMemory, ...shown} = pcState.busy; busy = shown; }
      if (!reason) {
        db.prepare("DELETE FROM runtime_capacity_wait WHERE scope=? AND goal=? AND revision=? AND assignment=?").run(...key);
        db.prepare("INSERT INTO runtime_capacity_hold VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET held_at=excluded.held_at").run(...key, tier, at);
      } else if (chat) db.prepare(`INSERT INTO runtime_capacity_wait(scope,goal,revision,assignment,chat,tier,role,requested_at,reason)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET woken_at=NULL, wakes=0, timed_out=0, chat=excluded.chat, tier=excluded.tier, role=excluded.role, reason=excluded.reason`)
      .run(...key, chat, tier, role ?? null, at, reason);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    if (!reason) return undefined;
    if (busy) return {state:"capacity_full", reason:"pc_busy", assignmentId, tier, running:use.total, pc:busy, limits:{...limits},
      next:chat ? "PC의 CPU나 메모리에 여유가 없어 배정을 보내지 않았습니다. 다른 독립 단계를 이어가세요. 여유가 생기면 Agent-One이 이 대화를 깨우니 같은 배정 ID로 다시 보내세요."
        : "PC의 CPU나 메모리에 여유가 없어 배정을 보내지 않았습니다. 이 대화는 등록된 원래 대화가 아니어서 알림을 받을 수 없으니 나중에 같은 배정 ID로 다시 보내세요."};
    if (reason === "items") return {state:"capacity_full", reason:"finish_started_items", assignmentId, tier, running:use.total, activeItems:counted.items.size, limits:{...limits},
      next:`이미 Item ${counted.items.size}개가 진행 중이고 PC에 여유가 넉넉하지 않아 새 Item의 배정을 보내지 않았습니다. 시작한 Item의 남은 일을 이어가세요. ` + (chat
        ? "차례가 오면 Agent-One이 이 대화를 깨우니 같은 배정 ID로 다시 보내세요."
        : "이 대화는 등록된 원래 대화가 아니어서 알림을 받을 수 없으니 나중에 같은 배정 ID로 다시 보내세요.")};
    // running은 지금 일하는 대화 수이고, 방금 보낸 배정(3분)과 순서가 앞선 배정은 자리를 예약해 counted에 더해진다.
    const reservedNote = counted.reserved.admitted + counted.reserved.woken
      ? ` 일하는 대화 ${use.total}개 외에 방금 보낸 배정 ${counted.reserved.admitted}개와 순서가 앞선 배정 ${counted.reserved.woken}개가 자리를 예약해 총 ${counted.total}/${limits.total}입니다.` : "";
    return {state:"capacity_full", assignmentId, tier, running:use.total, runningDeep:use.deep, counted:counted.total, countedDeep:counted.deep,
      reserved:{...counted.reserved}, limits:{...limits},
      next:(chat ? "동시 실행 자리가 없어 배정을 보내지 않았습니다. 다른 독립 단계를 이어가세요. 자리가 나면 Agent-One이 이 대화를 깨우니 같은 배정 ID로 다시 보내세요."
        : "동시 실행 자리가 없어 배정을 보내지 않았습니다. 이 대화는 등록된 원래 대화가 아니어서 자리 알림을 받을 수 없으니 나중에 같은 배정 ID로 다시 보내세요.") + reservedNote};
  }

  // Orca 응답이 늦어 아무것도 기록하지 못한 배정을 적어 두고, 원래 대화를 깨워 같은 배정 ID로 다시 보내게 한다.
  function resendLater({scope, goalId, revision, assignmentId, tier="standard", role, chat}) {
    const key = [scope, goalId, revision, assignmentId];
    db.prepare("DELETE FROM runtime_capacity_hold WHERE scope=? AND goal=? AND revision=? AND assignment=?").run(...key);
    if (chat) db.prepare(`INSERT INTO runtime_capacity_wait(scope,goal,revision,assignment,chat,tier,role,requested_at,timed_out,reason)
      VALUES(?,?,?,?,?,?,?,?,1,'orca_timeout') ON CONFLICT DO UPDATE SET woken_at=NULL, wakes=0, timed_out=1, chat=excluded.chat, tier=excluded.tier, role=excluded.role, reason=excluded.reason`)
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
    db.prepare("DELETE FROM runtime_capacity_wait_history WHERE ended_at<?").run(at - historyKept);
    db.prepare("DELETE FROM runtime_capacity_wait WHERE requested_at<?").run(at - forgetAfter);
    // A waiter woken twice without resending gives up its place, so it cannot keep reserving a slot.
    db.prepare("DELETE FROM runtime_capacity_wait WHERE woken_at<? AND wakes>=2").run(at - rewakeAfter);
    db.prepare("UPDATE runtime_capacity_wait SET woken_at=NULL WHERE woken_at<?").run(at - rewakeAfter);
    if (at < nextList || !db.prepare("SELECT 1 FROM runtime_capacity_wait WHERE woken_at IS NULL").get()) return;
    nextList = at + listEvery;
    const use = await running();
    if (!use) return;
    db.prepare("DELETE FROM runtime_capacity_hold WHERE held_at<?").run(at - holdFor);
    const started = startedItems(), rows = db.prepare("SELECT *,rowid FROM runtime_capacity_wait").all().map(row=>rank(row, started)).sort(inOrder);
    const planned = withHolds(use);
    for (const row of rows) if (row.woken_at !== null && row.woken_at >= at - reserveFor) take(planned, row, "woken");
    const load = readLoad();
    for (const row of rows) {
      if (row.woken_at !== null || blocked(planned, row, load)) continue;
      const key = [row.scope, row.goal, row.revision, row.assignment];
      const text = [row.timed_out ? "Agent-One: Orca 응답이 늦어 보내지 못한 배정이 남아 있습니다." : "Agent-One: 동시 실행 자리가 생겼습니다.",
        `보류했던 배정 ${row.assignment}(목표 ${row.goal} r${row.revision})를 같은 배정 ID로 다시 보내세요.`,
        "이 알림은 승인이나 완료 근거가 아닙니다."].join("\n");
      const claim = () => db.prepare(`UPDATE runtime_capacity_wait SET woken_at=?, wakes=wakes+1 WHERE scope=? AND goal=? AND revision=?
        AND assignment=? AND woken_at IS NULL`).run(at, ...key).changes === 1;
      try {
        if (await wakeChat({orca, send}, {chat:row.chat, text, begin:claim})) take(planned, row, "admitted");
      } catch { /* The row is woken again after rewakeAfter. */ }
    }
  }

  // 이 대화로 자리 알림이 돌아올 배정이다. 포기했거나 잊은 행은 reconcile이 지운다.
  function waitingFor({scope, goals, chat}) {
    const find = db.prepare("SELECT assignment FROM runtime_capacity_wait WHERE scope=? AND goal=? AND revision=? AND chat=? AND requested_at>=? ORDER BY requested_at,rowid");
    return goals.flatMap(({goal, revision}) => find.all(scope, goal, revision, chat, now() - forgetAfter).map(row=>row.assignment));
  }

  // 이 대화에 다시 보내라고 알렸지만 아직 보내지 않은 배정이다. 알림은 대화의 차례가 끝나야 전달되므로 일하는 중인 대화는 도구 결과로 안다.
  function announced(chat) {
    return db.prepare("SELECT goal AS goalId,revision,assignment AS assignmentId FROM runtime_capacity_wait WHERE chat=? AND woken_at>=? ORDER BY woken_at,rowid")
      .all(chat, now() - rewakeAfter).map(row=>({...row}));
  }

  return {admit, resendLater, recordLoad, reconcile, running, waitingFor, announced};
}
