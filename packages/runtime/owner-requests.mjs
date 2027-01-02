// 사람이 직접 한 요청을 Item과 따로 적어 두고, 운영에서 되는 것을 확인할 때까지 열어 둔다. 봇이 찾은 일이 요청보다 먼저 시작되지 않게도 한다.
const day = 24 * 60 * 60_000;
// 확인을 마친 요청을 대시보드에 더 보여 주는 기간.
const shownAfter = 7 * day;
const line = (value, max) => typeof value === "string" && value.trim() !== "" && value.isWellFormed() && value.length <= max;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const kinds = new Set(["damage", "found", "routine"]);
const closed = (status) => ["done", "canceled", "cancelled"].includes(status);
const pad = (value) => String(value).padStart(2, "0");
const dateOf = (at) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
function dayStart(text) {
  const at = /^\d{4}-\d{2}-\d{2}$/u.test(text ?? "") ? new Date(`${text}T00:00`).getTime() : NaN;
  return at <= Date.now() && dateOf(at) === text ? at : undefined;
}

export function openOwnerRequests({ db, scope, chat = null, itemGoals, readItem, canonical = (project) => project, listFinding = () => {} }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_owner_request(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, chat TEXT, project TEXT NOT NULL,
    words TEXT NOT NULL, asked_by TEXT, asked_at INTEGER NOT NULL, item TEXT, item_number INTEGER, linked_at INTEGER, later TEXT,
    note TEXT, outcome TEXT, settled_at INTEGER, UNIQUE(scope,project,words,asked_at)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_item_origin(scope TEXT NOT NULL, item TEXT NOT NULL, kind TEXT NOT NULL, why TEXT NOT NULL,
    PRIMARY KEY(scope,item)) STRICT`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_owner_request') WHERE name='name'").get()) db.exec("ALTER TABLE runtime_owner_request ADD COLUMN name TEXT");
  const query = (sql, ...values) => { try { return db.prepare(sql).all(...values); } catch { return []; /* 그 기능의 원장이 없는 설치 */ } };
  const opened = () => db.prepare("SELECT * FROM runtime_owner_request WHERE scope=? AND outcome IS NULL ORDER BY asked_at,id").all(scope);
  const linked = (uid) => Boolean(db.prepare("SELECT 1 FROM runtime_owner_request WHERE scope=? AND item=?").get(scope, uid));
  const originOf = (uid) => db.prepare("SELECT kind FROM runtime_item_origin WHERE scope=? AND item=?").get(scope, uid);
  const assignmentsOf = (uid) => itemGoals(uid).flatMap(({ goal, revision }) =>
    query("SELECT reply FROM runtime_assignment WHERE scope=? AND goal=? AND revision=?", scope, goal, revision));

  // 요청이 지금 어디에 있는지 배포 묶음과 5분마다 읽는 Item 목록으로 정한다.
  function stageOf(row) {
    if (row.outcome) return row.outcome;
    if (row.later) return "later";
    if (!row.item) return "new";
    const entry = query(`SELECT e.state,b.state AS bundle FROM runtime_release_entry e JOIN runtime_release_bundle b ON b.scope=e.scope AND b.item=e.bundle
      WHERE e.scope=? AND e.item=? AND e.state<>'pending' ORDER BY e.rowid DESC LIMIT 1`, scope, row.item)[0];
    if (entry?.state === "loaded") return entry.bundle === "open" ? "next" : "shipping";
    const seen = query("SELECT max(seen_at) AS at FROM runtime_item_board WHERE scope=?", scope)[0]?.at ?? 0;
    if (query("SELECT 1 FROM runtime_item_board WHERE scope=? AND item=?", scope, row.item).length || row.linked_at >= seen) return "open";
    return ["rolled_back", "excluded"].includes(entry?.state) ? "out" : "check";
  }
  // 소유자의 답, 정한 시각, 다른 Item을 기다리거나 이미 누가 맡은 요청은 지금 시작할 수 있는 일이 아니다.
  function startable(row) {
    const stage = stageOf(row);
    if (["new", "out"].includes(stage)) return true;
    if (stage !== "open" || assignmentsOf(row.item).some(({ reply }) => reply === null)) return false;
    const state = query("SELECT state FROM runtime_item_time WHERE scope=? AND item=? AND ended_at IS NULL", scope, row.item)[0]?.state;
    return state === undefined || ["planned", "empty"].includes(state);
  }
  const view = (row) => ({ id: row.id, ...(row.name ? { name: row.name } : {}), words: row.words, askedAt: dateOf(row.asked_at), project: row.project, stage: stageOf(row),
    ...(row.asked_by ? { askedBy: row.asked_by } : {}), ...(row.item_number ? { itemNumber: row.item_number } : {}), ...(row.note ? { note: row.note } : {}) });

  async function target(itemNumber) {
    if (!positive(itemNumber)) throw Error("itemNumber must be the Item that does this request");
    const item = await readItem(itemNumber);
    if (!item) return { refused: { state: "rejected", reason: "item_unreadable", next: "그 Item을 읽지 못했습니다. 번호를 확인하고 잠시 뒤 다시 부르세요." } };
    return { item };
  }
  const link = (id, item) => db.prepare("UPDATE runtime_owner_request SET item=?,item_number=?,linked_at=?,later=NULL WHERE id=?").run(item.uid, item.number, Date.now(), id);

  async function manage({ add, link: join, settle, postpone } = {}) {
    if ([add, join, settle, postpone].filter((part) => part !== undefined).length > 1) throw Error("Use one of add, link, settle or postpone at a time");
    const find = (id) => { const row = opened().find((entry) => entry.id === id); if (!row) throw Error("Unknown open request id"); return row; };
    if (add) {
      const askedAt = dayStart(add.askedAt);
      if (!line(add.words, 500) || !line(add.name, 40) || !line(add.project, 80) || askedAt === undefined || add.askedBy !== undefined && !line(add.askedBy, 40))
        throw Error("add needs words (the person's own words, up to 500 characters), name (what was asked, up to 40 characters), project, askedAt (YYYY-MM-DD, not in the future) and optional askedBy and itemNumber");
      const { item, refused } = add.itemNumber === undefined ? {} : await target(add.itemNumber);
      if (refused) return refused;
      const key = [scope, canonical(add.project.trim()), add.words.trim(), askedAt];
      db.prepare("INSERT INTO runtime_owner_request(scope,project,words,asked_at,chat,asked_by,name) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET name=excluded.name").run(...key, chat, add.askedBy?.trim() ?? null, add.name.trim());
      if (item) link(db.prepare("SELECT id FROM runtime_owner_request WHERE scope=? AND project=? AND words=? AND asked_at=?").get(...key).id, item);
    } else if (join) {
      const row = find(join.id), { item, refused } = await target(join.itemNumber);
      if (refused) return refused;
      link(row.id, item);
    } else if (postpone) {
      if (!line(postpone.ownerSaid, 300)) throw Error("postpone needs ownerSaid, the words that put it off");
      db.prepare("UPDATE runtime_owner_request SET later=? WHERE id=?").run(postpone.ownerSaid.trim(), find(postpone.id).id);
    } else if (settle) {
      const row = find(settle.id);
      if (!["works", "not_working", "withdrawn"].includes(settle.outcome) || !line(settle.checked, 300)) throw Error("settle needs outcome (works, not_working or withdrawn) and checked, what was seen in production or the words that withdrew it");
      const note = settle.outcome === "works" && line(settle.from, 300) ? `${settle.from.trim()} → ${settle.checked.trim()}` : settle.checked.trim();
      if (settle.outcome === "not_working") {
        // 같은 Item은 이미 끝났으므로 연결을 풀어 다시 시작할 요청으로 돌린다.
        db.prepare("UPDATE runtime_owner_request SET item=NULL,item_number=NULL,linked_at=NULL,note=? WHERE id=?").run(note, row.id);
        return { ...list(), state: "reopened", next: "요청은 그대로 열려 있습니다. 이어서 고칠 Item을 만들어 link로 연결하고 바로 시작하세요." };
      }
      if (settle.outcome === "works") {
        const stage = stageOf(row), item = row.item && await readItem(row.item_number);
        if (row.item && !item) return (await target(row.item_number)).refused ?? { state: "rejected", reason: "item_unreadable" };
        if (["new", "next", "shipping", "out"].includes(stage) || !item || !closed(item.status)) return { state: "rejected", reason: "not_in_production", request: view(row),
          next: "이 요청을 한 Item이 끝나고 그 수정이 운영에 켜진 것을 확인한 뒤에만 닫습니다. 배포 묶음에 실렸으면 release_bundle의 record로 운영 결과를 먼저 적으세요." };
        if (settle.outcome === "works" && !line(settle.from, 300)) return { state: "rejected", reason: "walk_required",
          next: "사람이 처음 누르거나 보낸 곳부터 마지막 결과까지 운영에서 한 번 이어서 해 본 뒤, from에 시작한 곳(300자 이내)을 checked에 본 결과를 적어 다시 부르세요." };
      }
      db.prepare("UPDATE runtime_owner_request SET outcome=?,note=?,settled_at=? WHERE id=?").run(settle.outcome, note, Date.now(), row.id);
    }
    return list();
  }
  const list = () => ({ state: "listed", requests: opened().map(view) });

  const shippedBefore = (project) => query("SELECT project FROM runtime_release_bundle WHERE scope=?", scope).some((row) => canonical(row.project) === project);
  // 배포한 적 있는 프로젝트에서 사람이 요청한 수정 없이 다음 배포 자리부터 열면, 할 일 없는 Item이 예정으로 계속 남는다(2027-01-01 Item 354).
  function refuseBundle(name) {
    const project = canonical(name);
    if (!shippedBefore(project) || opened().some((row) => row.project === project && !["later", "shipping", "check"].includes(stageOf(row))) ||
      query("SELECT 1 FROM runtime_item_board b JOIN runtime_item_origin o ON o.scope=b.scope AND o.item=b.item WHERE b.scope=? AND o.kind='damage'", scope).length) return;
    return { reason: "nothing_requested", next: "이 프로젝트에 사람이 요청해 고치는 중인 것이 없어 다음 배포를 미리 열지 않습니다. 이 Item은 닫고, 봇이 찾은 것은 issue_board의 목록에만 적으세요. 사람이 요청한 수정이면 owner_requests의 add로 적고 다시 부르고, 소유자가 지금 배포하라고 했으면 ownerAsked를 넣으세요." };
  }

  // Item을 처음 맡길 때만 본다. 이미 시작한 일은 중간에 세우지 않는다.
  function hold(uid, project, notRequested) {
    if (notRequested !== undefined && (!kinds.has(notRequested?.kind) || !line(notRequested.why, 300))) throw Error("notRequested needs kind (damage, found or routine) and why, up to 300 characters");
    if (!uid || linked(uid) || query("SELECT 1 FROM runtime_release_bundle WHERE scope=? AND item=?", scope, uid).length || assignmentsOf(uid).length) return;
    project = canonical(project);
    const remember = () => { if (notRequested) db.prepare("INSERT OR REPLACE INTO runtime_item_origin(scope,item,kind,why) VALUES(?,?,?,?)").run(scope, uid, notRequested.kind, notRequested.why.trim()); };
    if (notRequested?.kind === "damage") return remember();
    const ahead = opened().filter((row) => (chat && row.chat === chat || project && row.project === project) && startable(row));
    if (ahead.length) return { state: "rejected", reason: "owner_request_waiting", requests: ahead.map(view),
      next: "사람이 직접 한 요청 가운데 지금 시작할 수 있는 것이 있습니다. 그 일부터 Item으로 만들어 맡기고 owner_requests의 link로 연결하세요. 지금 맡기려는 Item이 그 요청이면 연결한 뒤 다시 부르고, 적지 않은 요청이면 add로 적으세요. 돈, 자료, 로그인이 잘못되거나 기능을 아예 쓸 수 없는 문제만 notRequested의 damage로 먼저 합니다." };
    if (!project || !shippedBefore(project)) return remember();
    if (!notRequested) return { state: "rejected", reason: "source_required",
      next: "누가 요청한 일인지 적혀 있지 않습니다. 사람이 요청했으면 owner_requests의 add에 그 말과 날짜, 이 Item 번호를 적고 다시 부르세요. 아니면 notRequested에 damage(돈·자료·로그인 문제나 쓸 수 없는 기능), found(봇이 찾은 작은 문제), routine(정기 점검이나 운영) 가운데 하나와 이유를 넣으세요." };
    if (notRequested.kind !== "found") return remember();
    // 봇이 찾은 작은 문제를 고치고 배포하는 일이 다시 새 문제와 배포를 낳았다(2027-01-01 소유자 결정). 일로 만들지 않고 목록에만 남긴다.
    listFinding(uid, notRequested.why);
    return { state: "rejected", reason: "found_goes_to_list",
      next: "봇이 찾은 작은 문제는 고치는 일로 만들지 않습니다. 적은 이유를 issue_board의 목록에 남겼으니 이 Item은 닫으세요. 사람이 요청한 수정이 같은 화면을 고칠 때 그 배정에 함께 넣습니다. 돈, 자료, 로그인이 잘못되거나 기능을 아예 쓸 수 없는 문제면 damage로 다시 부르세요." };
  }

  // 수정 Item이 닫히거나 운영에서 확인됐을 때, 아직 열려 있는 요청을 비서에게 알려 준다.
  // 앞서 끝난 Item의 확인 남은 요청도 함께 준다. 그 Item은 닫혀서 다시 깨울 일이 없다(2027-01-02 Item 314·362).
  function remind(numbers, result) {
    const requests = opened().filter((row) => numbers.includes(row.item_number) || chat && row.chat === chat && stageOf(row) === "check").map(view);
    return !["completed", "recorded"].includes(result?.state) || !requests.length ? result : { ...result, ownerRequests: requests,
      ownerRequestsNext: "사람이 한 요청은 아직 열려 있습니다. 운영 화면이나 앱에서 요청한 대로 되는지 확인한 뒤 owner_requests의 settle로 닫고, 안 되면 not_working으로 적고 이어서 고치세요." };
  }

  const shown = (now = Date.now()) => db.prepare(`SELECT * FROM runtime_owner_request WHERE scope=? AND (outcome IS NULL OR outcome='works' AND settled_at>?)
    ORDER BY outcome IS NOT NULL,asked_at,id`).all(scope, now - shownAfter).map((row) => ({ ...view(row), at: row.asked_at, settledAt: row.settled_at }));
  return { manage, hold, refuseBundle, remind, shown, linked, foundByBots: (uid) => originOf(uid)?.kind === "found" };
}
