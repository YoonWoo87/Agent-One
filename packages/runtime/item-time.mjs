// 열린 Item의 시간이 일, 소유자 답, 앞 Item 차례, 자리, 묶음 가운데 어디로 갔는지 5분마다 보고 구간으로 남긴다. 모델을 부르지 않는다.
const local = ["--environment", "local", "--json"];
const every = 5 * 60_000;
// 호스트가 꺼져 있던 시간은 어느 상태로도 세지 않는다.
const longestGap = 20 * 60_000;
const kept = 90 * 24 * 60 * 60_000;
const maxPages = 20;
const hour = 60 * 60_000;
// 하루 요약에 풀리지 않은 대기로 올리는 길이.
const stuckAfter = 4 * hour;
const hours = (ms) => `${Math.round(ms / hour * 10) / 10}시간`;

export const timeStates = {
  work: "작업", assigned: "맡겼으나 움직임 없음", owner: "소유자 답", item: "앞 Item 차례", slot: "실행 자리·NAS 차례",
  bundle: "배포 묶음 모으기", hold: "외부 문제·예약", planned: "시작 전", empty: "할 일이 정해지지 않음",
};

// readers는 Item 모듈이 이미 아는 것을 읽는 함수다.
// waitedItem(item): 기다리는 앞 Item 번호, assignees(item): 회신 전 배정의 대화 목록, slot(item), bundle(uid), held(item), background(chat), scheduled(item), idle(item)(담당이 없어 저절로 대기가 됨): 참·거짓, waitReason(uid): 기다리는 까닭
// onSample(items, workingOf, now, working): 목록을 끝까지 읽은 확인마다 같은 트랜잭션에서 불러, 화면이 보일 Item을 남긴다.
export function openItemTime({ db, scope, call, bot, readers, onSample }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_item_time(
    scope TEXT NOT NULL, item TEXT NOT NULL, item_number INTEGER NOT NULL, state TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, ended_at INTEGER, PRIMARY KEY(scope,item,started_at)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_item_time_check(scope TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;`);
  const open = db.prepare("SELECT rowid,* FROM runtime_item_time WHERE scope=? AND ended_at IS NULL");
  const start = db.prepare("INSERT OR REPLACE INTO runtime_item_time(scope,item,item_number,state,detail,started_at,seen_at) VALUES(?,?,?,?,?,?,?)");
  const seen = db.prepare("UPDATE runtime_item_time SET seen_at=? WHERE rowid=?");
  const end = db.prepare("UPDATE runtime_item_time SET ended_at=? WHERE rowid=?");
  // 여러 호스트가 함께 돌아도 한 곳만 적는다.
  const claim = db.prepare(`INSERT INTO runtime_item_time_check VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET at=excluded.at WHERE at<=excluded.at-${every}`);

  function classify(item, working) {
    const assignees = readers.assignees(item);
    if (assignees.some((chat) => working.has(chat))) return ["work"];
    if (item.status === "needs_you" || item.question?.decisions?.length) return ["owner"];
    const waited = readers.waitedItem(item);
    if (waited) return ["item", String(waited)];
    if (readers.slot(item)) return ["slot"];
    if (readers.held(item)) return ["hold"];
    // 비서가 시각이나 까닭을 정해 기다리는 Item은, 회신 없이 남은 옛 배정이 있어도 기다리는 것이다(2026-12-31 Item 180이 사흘째 움직임 없음으로 적혔다).
    if (item.status === "waiting" && !readers.idle?.(item)) return ["hold"];
    if (assignees.length) return ["assigned"];
    if (readers.bundle(item.uid)) return ["bundle"];
    if (item.status === "planned") return ["planned"];
    if (working.has(item.chat?.id) || readers.background(item.chat?.id)) return ["work"];
    // 정해 둔 시각이나 사건에 다시 깨어날 Item은 할 일이 없는 것이 아니다.
    return readers.scheduled?.(item) ? ["hold"] : ["empty"];
  }

  async function listOpen(botId) {
    const items = [], seenPages = new Set();
    for (let cursor, page = 0; page < maxPages; page++) {
      const reply = await call(["bot", "item", "list", "--bot", botId, "--status", "in_progress,planned,waiting,needs_you", "--limit", "16",
        ...(cursor ? ["--cursor", cursor] : []), ...local]);
      if (!reply?.ok || reply.result?.botId !== botId || !Array.isArray(reply.result.items)) return undefined;
      items.push(...reply.result.items);
      cursor = reply.result.nextCursor;
      if (!cursor) return items;
      if (seenPages.has(cursor)) return undefined;
      seenPages.add(cursor);
    }
    return undefined;
  }

  // 목록이나 일하는 대화를 끝까지 읽지 못하면 아무것도 적지 않는다. 짐작한 상태를 남기지 않는다.
  async function sample(now = Date.now()) {
    if (!claim.run(scope, now).changes) return { state: "idle" };
    const items = await listOpen(bot());
    const agents = items && await call(["agent", "list", "--state", "working", ...local]);
    if (!agents?.ok || !Array.isArray(agents.result?.agents)) return { state: "unavailable" };
    const working = new Set(agents.result.agents.map((agent) => agent?.orcaSessionId).filter(Boolean));
    const current = new Map(items.filter((item) => item?.uid && Number.isSafeInteger(item.number)).map((item) => {
      const [state, detail = ""] = classify(item, working);
      return [item.uid, { number: item.number, state, detail }];
    }));
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of open.all(scope)) {
        const next = current.get(row.item);
        const lost = now - row.seen_at > longestGap;
        if (next && !lost && next.state === row.state && next.detail === row.detail) { seen.run(now, row.rowid); current.delete(row.item); }
        else end.run(lost ? row.seen_at : now, row.rowid);
      }
      onSample?.(items.filter((item) => item?.uid && Number.isSafeInteger(item.number)), (item) => readers.assignees(item).filter((chat) => working.has(chat)), now, working);
      for (const [uid, next] of current) start.run(scope, uid, next.number, next.state, next.detail, now, now);
      db.prepare("DELETE FROM runtime_item_time WHERE ended_at<?").run(now - kept);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return { state: "recorded" };
  }

  // 한 Item이 지금 어떤 상태로 얼마나 있었는지와, 지금까지 상태마다 쓴 시간.
  function view(uid) {
    const rows = db.prepare("SELECT * FROM runtime_item_time WHERE scope=? AND item=? ORDER BY started_at").all(scope, uid);
    if (!rows.length) return undefined;
    const minutes = {};
    for (const row of rows) minutes[row.state] = (minutes[row.state] ?? 0) + ((row.ended_at ?? row.seen_at) - row.started_at);
    for (const state of Object.keys(minutes)) minutes[state] = Math.round(minutes[state] / 60_000);
    if (!Object.values(minutes).some(Boolean)) return undefined;
    const last = rows.at(-1);
    return { since: new Date(rows[0].started_at).toISOString(), minutes,
      ...(last.ended_at === null && { now: { state: last.state, meaning: timeStates[last.state], ...(last.detail && { detail: last.detail }),
        minutes: Math.round((last.seen_at - last.started_at) / 60_000) } }) };
  }

  // 앞 Item이 또 다른 Item을 기다리면 끝까지 따라가, 이 순서가 실제로 어디에서 멈춰 있는지 돌려준다. 서로 기다리면 loop다.
  function front(number) {
    const chain = [];
    for (let next = Number(number); chain.length < 8;) {
      const row = db.prepare("SELECT * FROM runtime_item_time WHERE scope=? AND item_number=? AND ended_at IS NULL").get(scope, next);
      if (!row) break;
      if (chain.some((step) => step.item === next)) return { chain, loop: true, moving: false };
      chain.push({ item: next, state: row.state, meaning: timeStates[row.state], minutes: Math.round((row.seen_at - row.started_at) / 60_000) });
      if (row.state !== "item") break;
      next = Number(row.detail);
    }
    return { chain, loop: false, moving: !chain.length || ["work", "assigned", "slot"].includes(chain.at(-1).state) };
  }

  // 같은 앞 Item을 기다린 시간의 합. 비서가 확인하고 다시 기다리면 구간이 나뉘므로 이어진 한 구간만 보면 짧아 보인다.
  const waitedMs = (uid, number) => db.prepare("SELECT * FROM runtime_item_time WHERE scope=? AND item=? AND state='item' AND detail=?").all(scope, uid, String(number))
    .reduce((sum, row) => sum + (row.ended_at ?? row.seen_at) - row.started_at, 0);
  const waitedFor = (uid, number) => Math.round(waitedMs(uid, number) / 60_000);

  // 하루 요약에 싣는 줄. 어디서 시간을 썼는지와, 오래 이어져 아직 풀리지 않은 대기를 보인다.
  function report(since, now = Date.now()) {
    const rows = db.prepare("SELECT * FROM runtime_item_time WHERE scope=? AND coalesce(ended_at,seen_at)>? AND started_at<?").all(scope, since, now);
    const total = {};
    for (const row of rows) total[row.state] = (total[row.state] ?? 0) + (Math.min(row.ended_at ?? row.seen_at, now) - Math.max(row.started_at, since));
    const spent = Object.entries(total).filter(([, ms]) => ms >= hour / 2).sort((a, b) => b[1] - a[1]).map(([state, ms]) => `${timeStates[state]} ${hours(ms)}`);
    const stuck = rows.filter((row) => row.ended_at === null && !["work", "planned", "bundle"].includes(row.state))
      .map((row) => ({ row, ms: row.state === "item" ? waitedMs(row.item, row.detail) : row.seen_at - row.started_at })).filter(({ ms }) => ms >= stuckAfter)
      .sort((a, b) => b.ms - a.ms).slice(0, 8)
      .map(({ row, ms }) => {
        const reason = row.state === "item" && readers.waitReason?.(row.item);
        return `Item ${row.item_number} · ${timeStates[row.state]}${row.detail ? `(Item ${row.detail})` : ""} · ${hours(ms)}째${reason ? ` · 까닭: ${reason}` : ""}`;
      });
    return { spent, stuck };
  }
  const spent = (uid, since, states) => Math.round(db.prepare("SELECT * FROM runtime_item_time WHERE scope=? AND item=? AND coalesce(ended_at,seen_at)>?").all(scope, uid, since)
    .filter((row) => states.includes(row.state)).reduce((sum, row) => sum + (row.ended_at ?? row.seen_at) - Math.max(row.started_at, since), 0) / 60_000);
  return { sample, view, front, report, spent, waitedFor };
}
