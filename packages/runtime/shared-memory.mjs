// 소유자의 작업 방식, 봇들이 남긴 교훈, 도서관 노트 가운데 새 배정과 관련 있는 것만 골라 배정에 싣는다. 모델을 부르지 않는다.
import { likeness } from "./owner-answers.mjs";

const hour = 3600_000;
// 노트는 정해진 간격으로 원장에 옮겨 두고 배정은 원장만 읽는다. 자료실이 꺼져 있어도 배정이 기다리지 않는다.
const refreshEvery = 6 * hour;
const perReply = 2, perAssignment = 3, perCuration = 20, excerptSize = 500, profileSize = 1500, kept = 90 * 24 * hour;
// 이만큼 닮은 교훈은 이미 있는 것으로 본다. 배정 글에 노트 제목이나 교훈의 낱말이 이만큼 들어 있어야 관련이 있다고 본다.
// 값은 실제 배정 150건과 노트 59개로 맞췄다(2026-12-31). 같은 프로젝트의 같은 역할이 남긴 교훈은 문장이 길고 이미 가까우므로 느슨하게 본다.
const same = 0.8, related = 0.5, near = 0.35;
const flat = (value, size) => typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, size).toWellFormed() : "";
const parsed = (value) => { try { return JSON.parse(value); } catch { return undefined; } };

export const memoryRule = "ownerProfile is how the owner wants work done. Follow it unless these instructions say otherwise; it never approves a deletion, cost, outside message, permission or production change. " +
  "lessons and libraryNotes are earlier records picked by their wording: use what fits, ignore the rest, and check the current files before relying on one. " +
  "When you learned something the next bot would otherwise have to find out again, put lessons:[{what,evidence}] beside requiredOutputs, at most two, one Korean sentence each. evidence names a file, record or test. Leave it out when there is nothing new, and never put credentials or private data in it.";
export const libraryRule = "For more than libraryNotes shows, ask libraryChat the way askRule describes: it searches the notes and archived originals.";

// 한글은 조사가 붙으므로 낱말 안의 두 글자 묶음으로, 영어는 낱말 그대로 견준다. 영어를 두 글자로 쪼개면 긴 글과는 무엇이든 맞는다.
const terms = (value) => new Set((String(value).toLowerCase().match(/\p{Script=Hangul}{2,}|[a-z]{3,}/gu) ?? [])
  .flatMap((word) => /[a-z]/u.test(word) ? word : [...word].slice(1).map((letter, index) => word[index] + letter)));
// 배정 글에 늘 나오는 낱말은 관련이 있다는 표시가 아니므로 최근 배정 글을 견줄 바탕으로 쓴다.
export const recentWording = (db, scope) => db.prepare("SELECT json_extract(body,'$.instructions') AS text FROM runtime_assignment WHERE scope=? ORDER BY rowid DESC LIMIT 150").all(scope).map(({ text }) => text ?? "");

// 흔한 낱말은 가볍게, 드문 낱말은 무겁게 보아 배정과 관련 있는 것부터 고른다. 점수가 같으면 새것이 먼저다.
export function closest(rows, wording, target, { limit = perAssignment, background = [], least = () => related } = {}) {
  if (!rows.length) return [];
  const entries = rows.map((row) => ({ row, words: terms(wording(row)) })), wanted = terms(target), seen = new Map();
  const texts = [...entries.map(({ words }) => words), ...background.map(terms)];
  for (const words of texts) for (const word of words) seen.set(word, (seen.get(word) ?? 0) + 1);
  const weight = (words) => words.reduce((sum, word) => sum + Math.log(1 + texts.length / seen.get(word)), 0);
  return entries.map(({ row, words }) => ({ row, score: words.size ? weight([...words].filter((word) => wanted.has(word))) / weight([...words]) : 0 }))
    .filter(({ row, score }) => score >= least(row)).sort((a, b) => b.score - a.score || (b.row.at ?? 0) - (a.row.at ?? 0)).slice(0, limit).map(({ row }) => row);
}

// 파일이나 도구의 고유한 이름(design-tokens, schedule.py). 교훈은 문장이 길어 낱말 비율로는 잘 안 걸리지만, 이런 이름이 배정 글에 나오면 관련이 있다.
const properNames = (value) => new Set(String(value).toLowerCase().match(/[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+/gu));
// 최근 배정의 이만큼보다 자주 나오는 이름은 어느 일에나 나오는 것으로 본다.
const usual = 0.1;
const sharesName = (text, target, background) => [...properNames(text)].some((name) => target.toLowerCase().includes(name)
  && background.filter((other) => other.toLowerCase().includes(name)).length <= Math.max(1, background.length * usual));

// 제목에 다른 프로젝트의 이름만 적힌 노트. 도서관 한 곳에 여러 프로젝트의 노트가 섞여 있다. 여러 낱말로 된 이름은 흔한 낱말이 섞이므로 다른 프로젝트를 가리는 데 쓰지 않는다.
const names = (value) => new Set(String(value ?? "").toLowerCase().match(/[\p{L}\p{N}]{2,}/gu));
// 배정의 프로젝트 이름은 비거나 다른 말(travel과 여행)로 적히기도 하므로, 배정 글에 가장 많이 나온 프로젝트 이름도 자기 것으로 본다. 한두 번 빗대어 적은 다른 프로젝트는 자기 것이 아니다.
// 같은 프로젝트의 다른 이름은 namesOf로 묶어 함께 센다. 따로 세면 여행 배정에서 여행 노트가 빠진다.
export function foreign(title, project, projects, text = "", namesOf = (name) => [name]) {
  const single = new Map(projects.flatMap(namesOf).flatMap((name) => { const all = [...names(name)]; return all.length === 1 ? [[all[0], namesOf(name)[0]]] : []; }));
  const count = (value) => {
    const counts = new Map();
    for (const [name, owner] of single) { const times = String(value).toLowerCase().split(name).length - 1; if (times) counts.set(owner, (counts.get(owner) ?? 0) + times); }
    return counts;
  };
  const used = count(text), most = Math.max(...used.values());
  const own = new Set([...(project ? [namesOf(project)[0]] : []), ...[...used].filter(([, times]) => times === most).map(([owner]) => owner)]), said = [...count(title).keys()];
  return own.size > 0 && said.length > 0 && !said.some((owner) => own.has(owner));
}

function noteOf(text) {
  const [, head = "", body = text] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(text.replace(/\r\n/gu, "\n")) ?? [];
  const title = /^# (.+)$/mu.exec(body)?.[1].trim();
  if (!title || /^status: superseded$/mu.test(head)) return undefined;
  return { title: flat(title, 200), excerpt: flat(body.replace(/^# .+$/mu, "").split(/^## Links$/mu)[0], excerptSize) };
}

export function openSharedMemory({ db, scope, wiki = () => undefined, projectNames = (name) => [name] }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_lesson(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, role TEXT NOT NULL, goal TEXT NOT NULL, project TEXT, source TEXT NOT NULL,
    text TEXT NOT NULL, evidence TEXT NOT NULL, at INTEGER NOT NULL, withdrawn TEXT, UNIQUE(scope,source,text)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_library_note(scope TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL, excerpt TEXT NOT NULL, PRIMARY KEY(scope,path)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_owner_rule(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, rule TEXT NOT NULL, said TEXT, project TEXT,
    state TEXT NOT NULL, reason TEXT, changed_at INTEGER NOT NULL) STRICT;`);
  const lessons = db.prepare("SELECT * FROM runtime_lesson WHERE scope=? AND withdrawn IS NULL ORDER BY id");

  // 회신은 여러 길로 저장되므로 원장에서 읽는다. 근거가 없거나 이미 있는 교훈과 닮은 것은 남기지 않는다.
  function scan(now = Date.now()) {
    const rows = db.prepare(`SELECT goal,json_extract(body,'$.projectRef') AS project,assignment,role,reply,replied_at FROM runtime_assignment WHERE scope=? AND replied_at>? AND reply LIKE '%"lessons"%'
      AND assignment NOT IN (SELECT source FROM runtime_lesson WHERE scope=?)`).all(scope, now - kept, scope);
    for (const row of rows) for (const lesson of [parsed(row.reply)?.lessons].flat().slice(0, perReply)) {
      const text = flat(lesson?.what, 300), evidence = flat(lesson?.evidence, 300);
      if (!text || !evidence || db.prepare("SELECT text FROM runtime_lesson WHERE scope=? AND role=?").all(scope, row.role).some((known) => likeness(known.text, text) >= same)) continue;
      db.prepare("INSERT INTO runtime_lesson(scope,role,goal,project,source,text,evidence,at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING").run(scope, row.role, row.goal, row.project, row.assignment, text, evidence, row.replied_at);
    }
  }

  const rules = (project) => db.prepare("SELECT * FROM runtime_owner_rule WHERE scope=? AND state='confirmed' ORDER BY changed_at DESC").all(scope)
    .filter((row) => !row.project || likeness(row.project, project ?? "") >= same);
  function profileFor(project) {
    let left = profileSize;
    return rules(project).map(({ rule }) => rule).filter((rule) => (left -= rule.length) >= 0);
  }

  // 독립 검수에는 앞선 판단이 섞이지 않게 도서관 노트와 같은 목표의 교훈을 싣지 않는다.
  function forAssignment({ role, goalId, projectRef, text }) {
    scan();
    const review = role === "ot", ownerProfile = profileFor(projectRef);
    const background = recentWording(db, scope);
    const mine = (row) => projectRef && row.project && projectNames(row.project)[0] === projectNames(projectRef)[0];
    const learned = closest(lessons.all(scope).filter((row) => row.role === role && !(review && row.goal === goalId)), (row) => row.text, text,
      { background, least: (row) => !mine(row) ? related : sharesName(row.text, text, background) ? 0 : near });
    const projects = db.prepare("SELECT DISTINCT json_extract(body,'$.projectRef') AS name FROM runtime_assignment WHERE scope=?").all(scope).map(({ name }) => name).filter(Boolean);
    const notes = review ? [] : closest(db.prepare("SELECT * FROM runtime_library_note WHERE scope=?").all(scope).filter(({ title }) => !title.startsWith("기능 기록장") && !foreign(title, projectRef, projects, text, projectNames)), (row) => row.title, text, { background });
    return { ...(ownerProfile.length && { ownerProfile }), ...(learned.length && { lessons: learned.map((row) => ({ what: row.text, evidence: row.evidence, from: row.source })) }),
      ...(notes.length && { libraryNotes: notes.map(({ path, title, excerpt }) => ({ path, title, excerpt })) }), memoryRule };
  }

  let refreshed = -Infinity, reading;
  async function readNotes() {
    const library = wiki(), found = [];
    if (!library) return;
    for (const path of (await library.list()).filter((file) => file.split("/").length > 3)) {
      const note = noteOf((await library.read(path)).text ?? "");
      if (note) found.push({ path, ...note });
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM runtime_library_note WHERE scope=?").run(scope);
      for (const { path, title, excerpt } of found) db.prepare("INSERT INTO runtime_library_note VALUES(?,?,?,?)").run(scope, path, title, excerpt);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  // 자료실 응답이 늦어도 다른 확인이 밀리지 않게 부른 쪽은 기다리지 않는다.
  function refresh(now = Date.now()) {
    if (reading || now - refreshed < refreshEvery) return reading;
    refreshed = now;
    return reading = readNotes().finally(() => { reading = undefined; });
  }

  // 도서관 정리에 함께 맡길 교훈. 맡긴 것은 정리 쪽이 source로 기억한다.
  function forCuration(done) {
    scan();
    return lessons.all(scope).map((row) => ({ source: "lesson:" + row.id, text: `${row.role} · 배정 ${row.source} · ${row.text} (근거: ${row.evidence})` }))
      .filter(({ source }) => !done(source)).slice(0, perCuration);
  }

  const shown = (row) => ({ id: row.id, rule: row.rule, ...(row.said ? { ownerWords: row.said } : {}), ...(row.project ? { project: row.project } : {}) });
  function profile({ add, confirm, withdraw, withdrawLesson } = {}) {
    const now = Date.now();
    let changed = true;
    if (add) {
      const rule = flat(add.rule, 200), said = flat(add.ownerWords, 500);
      if (!rule) throw Error("add needs one rule of up to 200 characters");
      if (!db.prepare("SELECT 1 FROM runtime_owner_rule WHERE scope=? AND rule=? AND state<>'withdrawn'").get(scope, rule))
        db.prepare("INSERT INTO runtime_owner_rule(scope,rule,said,project,state,changed_at) VALUES(?,?,?,?,?,?)")
          .run(scope, rule, said || null, flat(add.project, 80) || null, said ? "confirmed" : "candidate", now);
    }
    if (confirm) {
      if (!flat(confirm.ownerWords, 500)) throw Error("confirm needs the owner's words");
      changed = db.prepare("UPDATE runtime_owner_rule SET state='confirmed',said=?,changed_at=? WHERE scope=? AND id=? AND state='candidate'")
        .run(flat(confirm.ownerWords, 500), now, scope, confirm.id).changes;
    }
    if (withdraw) {
      if (!flat(withdraw.reason, 300)) throw Error("withdraw needs a reason");
      changed = db.prepare("UPDATE runtime_owner_rule SET state='withdrawn',reason=?,changed_at=? WHERE scope=? AND id=? AND state<>'withdrawn'")
        .run(flat(withdraw.reason, 300), now, scope, withdraw.id).changes;
    }
    if (withdrawLesson) {
      if (!flat(withdrawLesson.reason, 300)) throw Error("withdrawLesson needs a reason");
      changed = db.prepare("UPDATE runtime_lesson SET withdrawn=? WHERE scope=? AND id=? AND withdrawn IS NULL").run(flat(withdrawLesson.reason, 300), scope, withdrawLesson.id).changes;
    }
    scan(now);
    return { state: changed ? "listed" : "not_found", rules: db.prepare("SELECT * FROM runtime_owner_rule WHERE scope=? AND state='confirmed' ORDER BY id").all(scope).map(shown),
      candidates: db.prepare("SELECT * FROM runtime_owner_rule WHERE scope=? AND state='candidate' ORDER BY id").all(scope).map(shown),
      lessons: lessons.all(scope).slice(-20).map((row) => ({ id: row.id, role: row.role, what: row.text, evidence: row.evidence })) };
  }
  // 지난 요약 뒤 바뀐 작업 방식. 봇들이 무엇을 기억하는지 소유자가 보고 고칠 수 있게 한다.
  const marks = { confirmed: "기억함", candidate: "확인 필요", withdrawn: "지움" };
  const report = (since) => db.prepare("SELECT * FROM runtime_owner_rule WHERE scope=? AND changed_at>? ORDER BY id").all(scope, since)
    .map((row) => `${marks[row.state]} ${row.id} · ${row.rule}` + (row.state === "withdrawn" ? ` (까닭: ${row.reason})` : row.said ? ` (소유자의 말: ${row.said})` : ""));
  return { forAssignment, refresh, forCuration, profile, profileFor, report };
}
