// 프로젝트마다 기능 기록장을 고쳐 쓰며 유지하고, 새 배정에 관련된 장과 저장소 상태만 싣고, PM의 결과표를 실제 커밋과 대조한다.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const day = 24 * 3600_000;
// 켜고 끈 적이 없는 프로젝트의 기본값. 여행과 V3에서 효과를 확인한 뒤 켠다(2026-12-31 소유자 결정).
const onByDefault = false;
const cardSize = 2000, keptSize = 4000, perAssignment = 3, perCuration = 8, idle = 60 * day;
const commitPattern = /^[a-f0-9]{40}$/u;
export const sensitiveKinds = { money: "돈", login: "로그인", permission: "권한", database: "DB", deletion: "삭제", secret: "키·비밀값" };

const flat = (value, size) => typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, size).toWellFormed() : "";
const plain = (value) => String(value ?? "").normalize("NFC").replace(/\s+/gu, "").toLowerCase();
const list = (value, count, size) => [value].flat().map((one) => flat(one, size)).filter(Boolean).slice(0, count);
const parsed = (value) => { try { return JSON.parse(value); } catch { return undefined; } };
const releaseOf = (reply) => { const release = reply?.requiredOutputs?.release; return release && typeof release === "object" && !Array.isArray(release) ? release : undefined; };

export const cardRule = "featureCards hold what earlier work learned about one feature. Start from the files they name; where checkAgain lists a file, it changed after the card was written, so read it before relying on the card. " +
  "When your work changed a feature or you had to find out how it works, return cards:[{name,version,words,files,body}] beside requiredOutputs, one per feature. Use the name from cardNames when it exists and the version you received, or 0 for a new card. " +
  `words are up to 8 words people use for it, files the main source paths from the repository root, and body the whole card in Korean within ${cardSize} characters: where things are, behavior that must stay, tests to run and ways that failed. ` +
  "Rewrite the body: correct and remove what is no longer true instead of adding lines, and merge notMerged into it when present. Facts about one feature go here, not in MEMORY.md or lessons. Never write credentials or personal data.";
export const resultRule = (always) => "Also put these in requiredOutputs.release so nobody has to look again: repository (absolute path of the project checkout), " +
  "fixes:[{what,commit (full 40 characters),tests,screen (path of the capture, or none),unchecked}], one per fix, and sensitive: what the change really touches, judged from its content and not from file names, among " +
  Object.keys(sensitiveKinds).join(", ") + ", or [] when it touches none." + (always ? ` In this project also count as sensitive, with that name: ${always}.` : "");

async function runGit(repository, args) {
  const { stdout } = await promisify(execFile)("git", ["-c", "core.quotepath=false", "-C", repository, ...args], { encoding: "utf8", timeout: 10_000, windowsHide: true, maxBuffer: 8 * 1024 ** 2 });
  return stdout.trim();
}

export function openWorkNotes({ db, scope, git = runGit }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_note_project(scope TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER, aliases TEXT NOT NULL DEFAULT '[]', always TEXT,
    repository TEXT, branch TEXT, PRIMARY KEY(scope,name)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_feature_card(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, project TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, words TEXT NOT NULL,
    files TEXT NOT NULL, body TEXT NOT NULL, not_merged TEXT, commit_id TEXT, source TEXT NOT NULL, used_at INTEGER NOT NULL, archived TEXT, UNIQUE(scope,project,name)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_feature_card_reply(scope TEXT NOT NULL, source TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(scope,source,digest)) STRICT;`);
  const projects = () => db.prepare("SELECT * FROM runtime_note_project WHERE scope=?").all(scope);
  const projectOf = (ref) => projects().find((row) => [row.name, ...JSON.parse(row.aliases)].some((name) => plain(name) === plain(ref)));
  // 여행과 travel처럼 다른 말로 적은 이름을 하나로 본다.
  const canonical = (ref) => ref === undefined ? undefined : projectOf(ref)?.name ?? ref;
  const names = (ref) => { const row = projectOf(ref); return row ? [...new Set([row.name, ref, ...JSON.parse(row.aliases)])] : [ref].filter(Boolean); };
  const enabled = (ref) => ref !== undefined && Boolean(projectOf(ref)?.enabled ?? onByDefault);
  const cards = (project) => db.prepare("SELECT * FROM runtime_feature_card WHERE scope=? AND project=? AND archived IS NULL ORDER BY name").all(scope, project);
  const cardOf = (project, name) => db.prepare("SELECT * FROM runtime_feature_card WHERE scope=? AND project=?").all(scope, project).find((row) => plain(row.name) === plain(name));

  function saveCard(project, card, { source, commit, now }) {
    const name = flat(card?.name, 60), body = typeof card?.body === "string" ? card.body.trim().slice(0, keptSize).toWellFormed() : "";
    if (!name || !body) return;
    const words = JSON.stringify(list(card.words, 8, 40)), files = JSON.stringify(list(card.files, 20, 300)), old = cardOf(project, name);
    // 길이를 넘었거나 그사이 다른 배정이 고친 장은 덮어쓰지 않고, 다음에 그 장을 받는 PM이 합치게 둔다.
    if (body.length > cardSize || old && Number(card.version) !== old.version) {
      if (old) db.prepare("UPDATE runtime_feature_card SET not_merged=?,used_at=?,archived=NULL WHERE id=?").run(body, now, old.id);
      else db.prepare("INSERT INTO runtime_feature_card(scope,project,name,version,words,files,body,not_merged,commit_id,source,used_at) VALUES(?,?,?,1,?,?,'',?,?,?,?)").run(scope, project, name, words, files, body, commit, source, now);
      return;
    }
    if (old) db.prepare("UPDATE runtime_feature_card SET version=version+1,words=?,files=?,body=?,not_merged=NULL,commit_id=?,source=?,used_at=?,archived=NULL WHERE id=?").run(words, files, body, commit, source, now, old.id);
    else db.prepare("INSERT INTO runtime_feature_card(scope,project,name,version,words,files,body,commit_id,source,used_at) VALUES(?,?,?,1,?,?,?,?,?,?)").run(scope, project, name, words, files, body, commit, source, now);
  }

  // 회신은 여러 길로 저장되므로 원장에서 읽는다. 같은 회신은 한 번만 반영한다.
  function scan(now = Date.now()) {
    const rows = db.prepare(`SELECT assignment,reply,json_extract(body,'$.projectRef') AS project FROM runtime_assignment WHERE scope=? AND replied_at>? AND json_extract(body,'$.teamNote') IS NOT NULL
      ORDER BY replied_at`).all(scope, now - idle);
    for (const row of rows) {
      const reply = parsed(row.reply), release = releaseOf(reply), found = [reply?.cards ?? reply?.requiredOutputs?.cards ?? []].flat().slice(0, 10);
      const digest = createHash("sha256").update(row.reply ?? "").digest("hex");
      if (!reply || !row.project || !db.prepare("INSERT INTO runtime_feature_card_reply VALUES(?,?,?) ON CONFLICT DO NOTHING").run(scope, row.assignment, digest).changes) continue;
      const project = canonical(row.project), commit = commitPattern.test(release?.commit ?? "") ? release.commit : null;
      if (typeof release?.repository === "string" && isAbsolute(release.repository) && commit)
        db.prepare(`INSERT INTO runtime_note_project(scope,name,repository,branch) VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET repository=excluded.repository,branch=excluded.branch`)
          .run(scope, project, release.repository, flat(release.branch, 200) || null);
      for (const card of found) saveCard(project, card, { source: row.assignment, commit, now });
    }
    db.prepare("UPDATE runtime_feature_card SET archived='60일 동안 쓰지 않음' WHERE scope=? AND archived IS NULL AND used_at<?").run(scope, now - idle);
  }

  // 이름, 부르는 말, 파일 이름이 배정 글에 그대로 나온 장만 고른다. 많이 겹치는 장이 먼저다.
  function related(project, text) {
    const target = plain(text);
    return cards(project).map((card) => ({ card, score: [card.name, ...JSON.parse(card.words), ...JSON.parse(card.files).map((file) => file.split(/[\\/]/u).at(-1))]
      .map(plain).filter((word) => word.length > 1 && target.includes(word)).reduce((sum, word) => sum + word.length, 0) }))
      .filter(({ score }) => score).sort((a, b) => b.score - a.score || b.card.used_at - a.card.used_at).slice(0, perAssignment).map(({ card }) => card);
  }

  async function repositoryState({ repository, branch } = {}) {
    if (!repository || !branch) return undefined;
    try {
      const recent = (await git(repository, ["log", "-5", "--format=%H %s", "--end-of-options", branch])).split("\n");
      return { path: repository, branch, commit: recent[0].slice(0, 40), recent: recent.map((line) => line.slice(0, 9) + line.slice(40, 140)) };
    } catch { return undefined; }
  }
  async function changedFiles(card, state) {
    const files = JSON.parse(card.files);
    if (!files.length || state?.commit === card.commit_id) return [];
    if (!state || !card.commit_id) return files;
    try { return (await git(state.path, ["diff", "--name-only", card.commit_id, state.commit, "--", ...files])).split("\n").filter(Boolean); }
    catch { return files; }
  }

  // 켜진 프로젝트의 PM 배정에 싣는 것. 저장소를 읽지 못해도 배정은 나간다.
  async function forAssignment({ projectRef, text, now = Date.now() }) {
    if (!enabled(projectRef)) return undefined;
    scan(now);
    const project = canonical(projectRef), saved = projectOf(project), state = await repositoryState(saved), chosen = related(project, text);
    const featureCards = [];
    for (const card of chosen) {
      const checkAgain = await changedFiles(card, state);
      db.prepare("UPDATE runtime_feature_card SET used_at=? WHERE id=?").run(now, card.id);
      featureCards.push({ name: card.name, version: card.version, files: JSON.parse(card.files), body: card.body, ...(checkAgain.length && { checkAgain }), ...(card.not_merged && { notMerged: card.not_merged }) });
    }
    const cardNames = cards(project).map(({ name }) => name).slice(0, 60);
    return { ...(state && { repositoryState: state }), ...(featureCards.length && { featureCards }), ...(cardNames.length && { cardNames }), cardRule, resultRule: resultRule(saved?.always) };
  }

  // 비서가 회신을 받을 때 결과표를 실제 커밋과 대조한다. 맞으면 비서가 같은 것을 다시 열지 않는다.
  async function check(assignmentId, reply) {
    const row = db.prepare("SELECT body FROM runtime_assignment WHERE scope=? AND assignment=? AND json_extract(body,'$.teamNote') IS NOT NULL").get(scope, assignmentId);
    const answer = parsed(reply), release = releaseOf(answer);
    if (!row) return {};
    scan();
    if (!release) return {};
    const { repository, commit, sensitive } = release, fixes = Array.isArray(release.fixes) ? release.fixes : [], problems = [];
    if (!Array.isArray(sensitive)) problems.push("sensitive 칸이 없음");
    if (!fixes.length) problems.push("fixes 칸이 없음");
    if (![true, "true"].includes(release.testsPassed)) problems.push("시험 통과가 아님");
    if (typeof repository !== "string" || !isAbsolute(repository) || !commitPattern.test(commit ?? "")) problems.push("repository나 40자 commit이 없음");
    else for (const [index, fix] of fixes.slice(0, 30).entries()) {
      if (!commitPattern.test(fix?.commit ?? "")) problems.push(`${index + 1}번째 수정의 40자 commit이 없음`);
      else try { await git(repository, ["merge-base", "--is-ancestor", fix.commit, commit]); }
      catch (error) { problems.push(error?.code === 1 ? `${index + 1}번째 수정 ${fix.commit.slice(0, 8)}이 묶음 커밋 ${commit.slice(0, 8)}에 없음` : `${index + 1}번째 수정의 커밋을 저장소에서 확인하지 못함`); }
      if (!flat(fix?.tests, 500)) problems.push(`${index + 1}번째 수정의 시험 결과가 없음`);
    }
    const touched = Array.isArray(sensitive) ? sensitive.map((one) => sensitiveKinds[one] ?? flat(String(one), 60)) : [];
    return { resultCheck: { state: problems.length ? "incomplete" : "ok", ...(problems.length && { problems }), sensitive: touched },
      resultNext: problems.length ? "결과표에서 빠졌거나 맞지 않는 칸만 PM에게 한 번에 되물으세요. 다른 부분은 다시 확인하지 않습니다."
        : "결과표가 저장소의 커밋과 맞습니다. PM이 본 파일, 변경분, 시험을 다시 열지 말고 이 표로 묶음에 싣고 닫으세요. " + (touched.length
          ? `${touched.join(", ")}이(가) 바뀌었으므로 배포 전에 독립 검수를 한 번 합니다.${sensitive.some((one) => ["money", "login", "database"].includes(one)) ? " 전체 시험은 로그인, 돈, DB 구조, 실제 주문을 실제로 바꿨을 때만 그때 한 번 합니다." : ""}` : "민감한 변경이 없으므로 독립 검수와 전체 시험 없이 바로 배포하세요.") };
  }

  // 바뀐 장을 하루 한 번 도서관 노트로 옮긴다. 판본이 바뀌면 다시 맡긴다.
  const forCuration = (done) => db.prepare("SELECT * FROM runtime_feature_card WHERE scope=? AND archived IS NULL AND body<>'' ORDER BY id").all(scope)
    .map((card) => ({ source: `card:${card.id}:${card.version}`, text: `기능 기록장 · ${card.project} · ${card.name}\n${card.body}\n(배정 ${card.source}${card.commit_id ? ", 커밋 " + card.commit_id.slice(0, 9) : ""})` }))
    .filter(({ source }) => !done(source)).slice(0, perCuration);

  function manage({ project, card } = {}) {
    let joined = [];
    if (project) {
      const name = flat(project.name, 80), old = projectOf(name);
      if (!name) throw Error("project needs a name");
      if (project.enabled !== undefined && typeof project.enabled !== "boolean") throw Error("enabled is true or false");
      const aliases = project.aliases === undefined ? JSON.parse(old?.aliases ?? "[]") : list(project.aliases, 10, 80).filter((alias) => plain(alias) !== plain(old?.name ?? name));
      if (aliases.some((alias) => { const other = projectOf(alias); return other && other.name !== old?.name; })) throw Error("An alias already belongs to another project");
      db.prepare(`INSERT INTO runtime_note_project(scope,name,enabled,aliases,always) VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET enabled=excluded.enabled,aliases=excluded.aliases,always=excluded.always`)
        .run(scope, old?.name ?? name, project.enabled === undefined ? old?.enabled ?? null : Number(project.enabled), JSON.stringify(aliases), project.alwaysReview === undefined ? old?.always ?? null : flat(project.alwaysReview, 300) || null);
      joined = aliases.map((alias) => ({ from: alias, to: old?.name ?? name }));
    }
    scan();
    let shown;
    if (card) {
      const found = cardOf(canonical(card.project), card.name);
      if (!found) return { state: "not_found" };
      if (card.archive !== undefined) {
        if (!flat(card.archive, 300)) throw Error("archive needs a reason");
        db.prepare("UPDATE runtime_feature_card SET archived=? WHERE id=?").run(flat(card.archive, 300), found.id);
      } else shown = { name: found.name, version: found.version, body: found.body, ...(found.not_merged && { notMerged: found.not_merged }) };
    }
    return { state: "listed", ...(shown && { card: shown }), joined, projects: projects().map((row) => ({ name: row.name, enabled: enabled(row.name), aliases: JSON.parse(row.aliases), ...(row.always && { alwaysReview: row.always }),
      cards: cards(row.name).map(({ name, version, body, not_merged: waiting }) => ({ name, version, characters: body.length, ...(waiting && { notMerged: true }) })) })) };
  }
  return { enabled, canonical, names, forAssignment, check, forCuration, manage };
}
