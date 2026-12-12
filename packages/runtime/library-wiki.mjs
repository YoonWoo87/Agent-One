// 도서관봇이 자기 프로젝트 컬렉션의 위키 노트를 읽고, 보관 판본을 근거로 한 노트만 쓰게 한다.
import { validArchiveReference } from "../../contracts/archive-v1.mts";

const categories = {
  decision: "decisions", error: "errors", concept: "concepts", source: "sources",
  design: "design", "dev-task": "dev-tasks", handoff: "conversations",
};
// Claims of these types must point at an archived edition; a wiki note alone is never evidence.
const sourced = new Set(["decision", "error", "source"]);
const dated = new Set(["decisions", "conversations"]);
const statuses = new Set(["draft", "active", "superseded", "contested"]);
const slug = /^[a-z0-9][a-z0-9-]{0,99}$/;
const sha = /^[0-9a-f]{64}$/;
const oneLine = (value, max) => typeof value === "string" && value.trim() && value.length <= max && !/[\r\n\u0000]/.test(value);

/** The collection slug comes from the project ID, e.g. project:travel → travel. */
export function projectCollection(projectId) {
  const name = String(projectId).split(":").at(-1).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  if (!slug.test(name)) throw new Error("Project ID cannot name a wiki collection");
  return "projects/" + name;
}

const json = (value) => JSON.stringify(value);
const date = (now) => {
  const pad = (n) => String(n).padStart(2, "0");
  return { day: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`, time: `${pad(now.getHours())}:${pad(now.getMinutes())}` };
};

const schema = `# 도서관 위키 규약

이 폴더는 Agent-One 도서관의 가공 지식층이다. 원본은 옆의 \`.agent-one-archive-v1/\` 보관소에 판본·영수증과 함께 있고, 이 위키는 그 판본을 가리키기만 한다. 전체 설계는 Agent-One 저장소의 \`docs/plan/library-wiki.md\`에 있다. 이 파일은 없을 때만 만들어지며, 고친 내용은 덮어쓰지 않는다.

## 함께 쓰는 도서관

이 도서관은 소유자의 개인 도서관 전체의 일부이며, Agent-One 말고 다른 도구도 같은 \`wiki/\`를 읽고 쓴다. 도서관 전체 구조는 \`library-structure.md\`를 따른다.

- \`.agent-one-archive-v1/\`은 Agent-One만 쓴다. 다른 도구는 읽기만 하고, 파일을 고치거나 옮기거나 지우지 않는다.
- \`projects/\`는 Agent-One 도서관봇이 쓴다. 다른 도구는 읽고 링크만 한다.
- 다른 영역(예: 개인·회사 업무)은 그 영역을 맡은 도구가 쓰고, Agent-One은 건드리지 않는다.
- 공용 파일(\`SCHEMA.md\`, \`index.md\`, \`log.md\`, \`library-structure.md\`)을 고칠 때는 쓰기 직전에 다시 읽어, 그 사이 바뀐 내용을 지우지 않는다.

## 컬렉션

- Agent-One 프로젝트 하나가 컬렉션 하나다(\`projects/<프로젝트>\`). Agent-One은 그 밖의 폴더를 만들거나 고치지 않는다.
- 컬렉션마다 \`collection.md\`(정의), \`index.md\`(지도), \`log.md\`(작업 기록), \`overview.md\`(현재 상태)를 둔다.
- 분류 폴더는 decisions, errors, concepts, sources, design, dev-tasks, conversations다.

## Save Filter

보관 판본을 위키 노트로 만들기 전에 다음 가운데 하나 이상을 만족하는지 본다. 하나도 없으면 노트를 만들지 않고 log에 이유만 남긴다.

1. 앞으로 실무에 반복해서 다시 쓰는가?
2. 다른 에이전트나 사람이 이어받으려면 꼭 읽어야 하는가?
3. 결정의 근거와 결정권자를 나중에 추적해야 하는가?
4. 실패한 방식이라 다시 시도하면 안 되는가?
5. 함께 맞춰야 하는 공통 규칙이나 디자인 기준인가?

## 노트

- 파일 이름은 소문자 kebab-case다. decisions와 conversations는 \`YYYY-MM-DD-<slug>.md\`로 시작한다.
- 결정·오류·출처 노트는 frontmatter \`sources\`에 보관 판본(sourceId, revision, manifestSha256, file)을 하나 이상 적는다. 노트는 근거가 아니며, 답할 때는 원문을 다시 확인한다.
- 링크는 wiki 기준 전체 경로로 쓴다. 예: \`[[projects/travel/decisions/2026-12-12-login]]\`. 모든 노트 끝에 \`## Links\`를 둔다.
- 새 노트보다 기존 노트 갱신을 먼저 고른다. 낡은 노트는 지우지 않고 \`status: superseded\`로 바꾸고 새 노트와 서로 링크한다. 충돌하는 내용은 지우지 않고 \`contested\`로 표시한다.
- 비밀번호, 키, 토큰, 사설 접속 주소, 개인 식별 정보는 적지 않는다.
`;

export function openLibraryWiki({ wiki, ownerId, projectId, libraryId, origin, verifySource, now = () => new Date() }) {
  const collection = projectCollection(projectId);
  const readable = (path) => path === "SCHEMA.md" || path === "index.md" || path === "projects/index.md"
    || path.startsWith(collection + "/");
  const available = () => {
    if (!wiki) throw new Error("This library has no wiki area");
    return wiki;
  };
  const authorized = (requested) => {
    if (requested !== libraryId) throw new Error("No authorized library wiki");
    return available();
  };

  async function createOnce(store, path, text) {
    if (!await store.read(path)) await store.write(path, text, null);
  }
  async function appendLine(store, path, line, header) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await store.read(path);
      const base = current?.text ?? header;
      if (base.includes(line)) return;
      const result = await store.write(path, base.replace(/\n*$/, "\n") + line + "\n", current?.sha256 ?? null);
      if (result.state === "written") return;
    }
    throw new Error("The wiki file kept changing; try again");
  }

  // Create the collection skeleton on first use; existing files, including owner edits, stay as they are.
  async function ensureCollection(store) {
    const definition = await store.read(collection + "/collection.md");
    if (definition) {
      if (!definition.text.includes(`project: ${json(projectId)}`) || !definition.text.includes(`owner: ${json(ownerId)}`)) {
        throw new Error("The wiki collection belongs to another project");
      }
      return;
    }
    const { day } = date(now());
    await createOnce(store, "SCHEMA.md", schema);
    await createOnce(store, "index.md", "# 도서관 위키\n\n## 컬렉션 묶음\n\n- [[projects/index|프로젝트]]\n");
    await createOnce(store, "log.md", "# 위키 기록\n\n");
    await store.write(collection + "/collection.md", [
      "---", "type: collection", `collection: ${json(collection)}`, "domain: projects", `owner: ${json(ownerId)}`,
      `library: ${json(libraryId)}`, `project: ${json(projectId)}`, "audience: owner", 'writers: ["agent-one:wiki"]',
      "status: active", `created: ${day}`, "---", "", `# ${projectId}`, "",
    ].join("\n"), null);
    await createOnce(store, collection + "/index.md", `# ${projectId} 지도\n\n- [[${collection}/overview|현재 상태]]\n`);
    await createOnce(store, collection + "/log.md", `# ${projectId} 작업 기록\n\n`);
    await appendLine(store, "projects/index.md", `- [[${collection}/index|${projectId}]]`, "# 프로젝트\n\n");
    await appendLine(store, "log.md", `${day} | setup | 컬렉션 생성 | ${collection}`, "# 위키 기록\n\n");
  }

  function pathFor(type, name) {
    if (type === "index") return { path: collection + "/index.md" };
    if (type === "project") return { path: collection + "/overview.md" };
    const folder = categories[type];
    if (!folder || !oneLine(name, 100) || !slug.test(name)) throw new Error("A note needs a known type and a kebab-case name");
    if (dated.has(folder) && !/^\d{4}-\d{2}-\d{2}-/.test(name)) throw new Error("Decisions and handoffs start with YYYY-MM-DD-");
    return { path: `${collection}/${folder}/${name}.md` };
  }

  function checkSources(sources) {
    if (!Array.isArray(sources) || sources.length > 20) throw new Error("Sources must be a short list");
    return sources.map((source) => {
      const { sourceId, revision, manifestSha256, file, locator } = source ?? {};
      if (!validArchiveReference(sourceId) || !Number.isSafeInteger(revision) || revision < 1 || !sha.test(manifestSha256)
        || !oneLine(file, 300) || (locator !== undefined && !oneLine(locator, 200))) throw new Error("Invalid source reference");
      if (!verifySource({ sourceId, revision, manifestSha256, file })) {
        throw new Error("A source is not a current verified edition in this project");
      }
      return { sourceId, revision, manifestSha256, file, ...(locator !== undefined && { locator }) };
    });
  }

  async function list({ libraryId: requested }) {
    const store = authorized(requested);
    await ensureCollection(store);
    return { collection, files: (await store.list(collection)).map((file) => `${collection}/${file}`) };
  }

  async function read({ libraryId: requested, path }) {
    const store = authorized(requested);
    if (typeof path !== "string" || !readable(path)) throw new Error("That wiki path is outside this project's collection");
    await ensureCollection(store);
    const file = await store.read(path);
    return file ? { path, text: file.text, sha256: file.sha256 } : { path, state: "missing" };
  }

  async function write(input) {
    const store = authorized(input?.libraryId);
    const { type, name, title, status, tags, sources, supersedes, body, summary, expectedSha256, operation = "promote" } = input;
    if (operation !== "promote" && operation !== "lint") throw new Error("operation is promote or lint");
    const { path } = pathFor(type, name);
    if (!statuses.has(status) || !oneLine(title, 200) || !oneLine(summary, 200)) throw new Error("Invalid note heading");
    if (!Array.isArray(tags) || tags.length > 20 || !tags.every((tag) => oneLine(tag, 40) && !/[\s,]/.test(tag))) throw new Error("Invalid tags");
    if (!Array.isArray(supersedes) || supersedes.length > 10 || !supersedes.every((p) => typeof p === "string" && p.startsWith(collection + "/") && p.endsWith(".md"))) {
      throw new Error("Superseded notes must be in this collection");
    }
    if (typeof body !== "string" || !body.isWellFormed() || body.length > 60000 || body.includes("\u0000")) throw new Error("Invalid note body");
    if (body.includes(origin) || body.includes(".agent-one-archive-v1")) throw new Error("Notes cite editions, not private addresses or archive paths");
    if (type !== "index" && !/^## Links$/m.test(body)) throw new Error("A note ends with a ## Links section");
    if (expectedSha256 !== "" && !sha.test(expectedSha256)) throw new Error("expectedSha256 is the current file hash, or empty for a new note");
    const checked = checkSources(sources);
    if (sourced.has(type) && checked.length === 0) throw new Error("This note type needs at least one archived source");
    await ensureCollection(store);
    const { day, time } = date(now());
    const text = [
      "---", `type: ${type}`, `date: ${day}`, `status: ${status}`, `collection: ${json(collection)}`, "writer: agent-one-wiki",
      `tags: ${json(tags)}`, `sources: ${json(checked)}`, `supersedes: ${json(supersedes)}`, "---", "",
      `# ${title}`, "", body.replace(/\s+$/, ""), "",
    ].join("\n");
    const result = await store.write(path, text, expectedSha256 || null);
    if (result.state !== "written") return { state: "conflict", path, currentSha256: result.currentSha256 };
    await appendLine(store, collection + "/log.md", `${day} ${time} | ${operation} | ${summary} | [[${path.slice(0, -3)}]]`, "");
    return { state: "written", path, sha256: result.sha256 };
  }

  return { collection, list, read, write };
}
