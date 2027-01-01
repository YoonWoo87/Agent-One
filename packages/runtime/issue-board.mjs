// 봇이 회신에 적은 이의와 제안, 소유자의 불만 한마디를 안건으로 모으고 비서의 답과 함께 하루 요약에 싣는다.
const day = 24 * 60 * 60_000;
// 안건이 답 없이 쌓이지 않게 최근 것만 다룬다. 봇이 찾은 작은 문제(task)는 고칠 때까지 목록에 남긴다.
const kept = 14 * day, perReply = 3, perDigest = 40, proposalsPerDigest = 100;
const flat = (value, size) => typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, size).toWellFormed() : "";
const parsed = (value) => { try { return JSON.parse(value); } catch { return undefined; } };
const kinds = { objection: "이의", proposal: "제안", owner: "소유자의 말" };
const verdicts = { accept: "받아들임", reject: "받아들이지 않음" };

export const voiceRule = "You may disagree. If from your expertise the instructions are wrong or lead away from the goal, put objection:{what,evidence} beside requiredOutputs, one Korean sentence each, once. evidence names a file, record or test, not an opinion. " +
  "It does not stop the work: still do what can be undone, and use blocked only when following the instruction would cause harm that cannot be undone. " +
  "Put proposals:[{kind,text}] there too, up to three, one Korean sentence each. kind is way (what the instructions lacked or what in this way of working cost time, and how to fix it) or task (follow-up work on the product). " +
  "Leave both out when there is nothing real to say. Never put credentials or private data in them.";

export function openIssueBoard({ db, scope, chat = null }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_issue(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL,
    role TEXT, text TEXT NOT NULL, evidence TEXT, at INTEGER NOT NULL, verdict TEXT, reason TEXT, answered_at INTEGER, owner_said TEXT,
    UNIQUE(scope,kind,source,text)) STRICT`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_issue') WHERE name='chat'").get()) db.exec("ALTER TABLE runtime_issue ADD COLUMN chat TEXT");
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_issue') WHERE name='shown_at'").get()) db.exec("ALTER TABLE runtime_issue ADD COLUMN shown_at INTEGER");
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_issue') WHERE name='about'").get()) db.exec("ALTER TABLE runtime_issue ADD COLUMN about TEXT");
  const insert = db.prepare("INSERT INTO runtime_issue(scope,kind,source,role,text,evidence,at,about) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING");
  const recent = db.prepare("SELECT * FROM runtime_issue WHERE scope=? AND (at>? OR about='task' AND verdict IS NULL) ORDER BY id");
  const open = (row) => row.kind !== "proposal" && row.verdict === null;
  const view = (row) => ({ id: row.id, kind: kinds[row.kind], from: row.kind === "owner" ? "소유자" : `${row.role} · ${row.source}`, text: row.text,
    ...(row.evidence ? { evidence: row.evidence } : {}), ...(row.verdict ? { answer: verdicts[row.verdict], reason: row.reason } : {}), ...(row.owner_said ? { ownerSaid: row.owner_said } : {}) });

  // 회신은 여러 길로 저장되므로 저장하는 곳마다 부르지 않고 원장에서 읽는다. 같은 안건은 한 번만 남는다.
  function scan(now = Date.now()) {
    const rows = db.prepare(`SELECT assignment,role,reply,replied_at FROM runtime_assignment
      WHERE scope=? AND replied_at>? AND (reply LIKE '%"objection"%' OR reply LIKE '%"proposals"%')`).all(scope, now - kept);
    for (const { assignment, role, reply, replied_at } of rows) {
      const said = parsed(reply);
      const what = flat(said?.objection?.what, 500), evidence = flat(said?.objection?.evidence, 500);
      // 근거가 없는 이의는 제안으로 남긴다.
      if (what) insert.run(scope, evidence ? "objection" : "proposal", assignment, role, what, evidence || null, replied_at, null);
      for (const text of Array.isArray(said?.proposals) ? said.proposals.slice(0, perReply) : [])
        if (flat(text?.text ?? text, 300)) insert.run(scope, "proposal", assignment, role, flat(text?.text ?? text, 300), null, replied_at, ["way", "task"].includes(text?.kind) ? text.kind : null);
    }
  }

  // 비서가 일로 만들려던 봇의 작은 발견도 같은 목록에 남긴다.
  const listFinding = (source, found) => insert.run(scope, "proposal", source, "secretary", flat(found, 300), null, Date.now(), "task");

  // 회신을 모은 비서에게 그 배정의 답하지 않은 이의를 바로 보여 준다.
  // 답하지 않은 소유자의 말은 그 말을 들은 대화에 함께 보여, 적어만 두고 하루 요약까지 묻히지 않게 한다.
  const ownerNext = "소유자가 진행 방식에 대해 한 말에 아직 답이 없습니다. 이번 차례에 원인을 확인해 issue_board의 answer로 무엇을 바꿨는지(accept) 또는 바꾸지 않는 까닭(reject)을 적고, 소유자가 그 말을 한 대화에서도 쉬운 말로 답하세요.";
  function raisedBy(assignment) {
    scan();
    const all = recent.all(scope, Date.now() - kept).filter(open), said = all.filter((row) => row.kind === "owner" && (!row.chat || row.chat === chat));
    const rows = all.filter((row) => row.source === assignment && row.kind !== "owner");
    return { ...(said.length ? { ownerWords: said.map(view), ownerWordsNext: ownerNext } : {}), ...(rows.length ? { objections: rows.map(view),
      objectionsNext: "담당이 지시에 이의를 냈습니다. 근거를 직접 확인하고 이번 차례에 issue_board의 answer로 답하세요. 맞으면 accept로 받아들여 지시를 고치고, 아니면 reject에 근거를 적으세요. 소유자의 하루 요약에 양쪽이 나란히 실립니다. 일은 멈추지 않습니다." } : {}) };
  }

  function board({ add, answer }) {
    if (add !== undefined) {
      if (!flat(add, 500)) throw Error("add needs the owner's words, one to 500 characters");
      insert.run(scope, "owner", "owner", null, flat(add, 500), null, Date.now(), null);
      db.prepare("UPDATE runtime_issue SET chat=? WHERE scope=? AND kind='owner' AND text=? AND chat IS NULL").run(chat, scope, flat(add, 500));
    }
    if (answer !== undefined) {
      const { id, verdict, reason, ownerSaid } = answer ?? {};
      if (!Object.hasOwn(verdicts, verdict ?? "") || !flat(reason, 500)) throw Error("answer needs id, verdict (accept or reject) and reason");
      if (!db.prepare("UPDATE runtime_issue SET verdict=?,reason=?,answered_at=?,owner_said=coalesce(?,owner_said) WHERE scope=? AND id=? AND (owner_said IS NULL OR ? IS NOT NULL)")
        .run(verdict, flat(reason, 500), Date.now(), flat(ownerSaid, 500) || null, scope, id, flat(ownerSaid, 500) || null).changes)
        return { state: "issue_not_found_or_decided_by_owner", ...list() };
    }
    return { state: "listed", ...list(), ...(add !== undefined ? { next: ownerNext } : {}) };
  }
  function list() {
    scan();
    const rows = recent.all(scope, Date.now() - kept);
    const proposals = rows.filter((row) => row.kind === "proposal" && !row.verdict), found = proposals.filter((row) => row.about === "task");
    return { open: rows.filter(open).map(view), proposals: proposals.filter((row) => row.about !== "task").slice(-20).map(view),
      findings: found.slice(-40).map(view), ...(found.length > 40 ? { olderFindings: found.length - 40 } : {}) };
  }

  // 지난 요약 뒤 새로 올라왔거나 답이 달린 안건. 답하지 않은 이의는 답할 때까지 매번 싣는다.
  // 한 번에 다 싣지 못한 제안은 다음 요약에 이어 싣는다(2026-12-31: 224건 중 179건이 한 번도 실리지 않음). 실은 시각이 지난 전송보다 뒤면 아직 보내지 못한 것이다.
  function report(since, now = Date.now()) {
    scan(now);
    const rows = recent.all(scope, now - kept).filter((row) => open(row) || row.answered_at > since ||
      (row.kind === "proposal" ? row.shown_at === null || row.shown_at > since : row.at > since));
    const line = (row) => `${kinds[row.kind]} ${row.id}${row.role ? ` · ${row.role}` : ""} · ${row.text}` + (row.evidence ? ` (근거: ${row.evidence})` : "") +
      (row.owner_said ? ` · 소유자 결정: ${row.owner_said}` : row.verdict ? ` · 비서: ${verdicts[row.verdict]}, ${row.reason}` : row.kind === "proposal" ? "" : " · 비서가 아직 답하지 않음");
    const issues = rows.filter((row) => row.kind !== "proposal"), proposals = rows.filter((row) => row.kind === "proposal");
    const shown = proposals.slice(0, proposalsPerDigest), mark = db.prepare("UPDATE runtime_issue SET shown_at=? WHERE id=?");
    for (const row of shown) mark.run(now, row.id);
    return [...issues.slice(0, perDigest), ...shown].map(line)
      .concat(issues.length > perDigest ? [`그 밖에 이의 ${issues.length - perDigest}건`] : [],
        proposals.length > shown.length ? [`제안 ${proposals.length - shown.length}건은 다음 요약에 이어서 싣는다`] : []);
  }
  // 매주 고칠 것을 고를 때 보는, 아직 판정하지 않은 일하는 방식의 제안. 종류를 적지 않은 예전 제안도 함께 보인다.
  const openWay = (row) => row.kind === "proposal" && !row.verdict && row.about !== "task";
  const wayProposals = () => { scan(); return recent.all(scope, Date.now() - kept).filter(openWay).slice(-100).map(({ id, role, text }) => ({ id, role, text })); };
  const settleProposals = (ids, verdict, reason) => (Array.isArray(ids) ? ids : []).filter((id) =>
    db.prepare("UPDATE runtime_issue SET verdict=?,reason=?,answered_at=? WHERE scope=? AND id=? AND kind='proposal' AND verdict IS NULL").run(verdict, reason, Date.now(), scope, id).changes).length;
  return { scan, listFinding, raisedBy, board, report, wayProposals, settleProposals };
}
