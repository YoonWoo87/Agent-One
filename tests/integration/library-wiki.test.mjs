// 도서관봇이 자기 프로젝트 컬렉션에만, 보관 판본을 근거로 위키 노트를 쓰는지 확인한다.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { projectCollection } from "../../packages/runtime/library-wiki.mjs";
import { openRuntime } from "../../packages/runtime/runtime.mjs";

const config = {
  ownerId: "owner", projectId: "project:travel", libraryId: "library", producerId: "secretary", evaluatorId: "ot",
  librarianId: "wiki", origin: "https://example.invalid", report: { runId: "run_test", senderHandle: "term_test" },
};

test("project IDs name one collection each", () => {
  assert.equal(projectCollection("project:travel"), "projects/travel");
  assert.equal(projectCollection("project:Agent_One V2"), "projects/agent-one-v2");
  assert.throws(() => projectCollection("project:한글"), /cannot name/);
});

test("the librarian promotes archived editions into its own wiki collection", async () => {
  const scratch = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-wiki-"));
  const archive = createFilesystemArchivePort({ ownerId: "owner", kind: "owner-nas", sinkId: "sink", root: scratch.path }, "owner");
  const dependencies = { archive, environment: "windows-native", callOrca: async () => assert.fail("No Orca call") };
  const runtime = openRuntime(config, scratch.path, dependencies);
  try {
    await runtime.execute("producer", "submit", {
      goalId: "goal-login", revision: 1, objective: "로그인 결정", requiredTestIds: ["bytes"],
      files: [{ path: "report.md", base64: Buffer.from("# 결정\nGoogle 로그인을 쓴다.").toString("base64") }],
    });
    const [hit] = (await runtime.execute("librarian", "search", { libraryId: "library", text: "Google 로그인" })).results;
    const source = { sourceId: hit.source.sourceId, revision: hit.source.revision, manifestSha256: hit.source.manifestSha256, file: "report.md" };

    const listed = await runtime.execute("librarian", "wiki_list", { libraryId: "library" });
    assert.equal(listed.collection, "projects/travel");
    assert.deepEqual(listed.files, ["projects/travel/collection.md", "projects/travel/index.md", "projects/travel/log.md"]);
    assert.match((await runtime.execute("librarian", "wiki_read", { libraryId: "library", path: "SCHEMA.md" })).text, /Save Filter/);
    assert.match(readFileSync(join(scratch.path, "wiki", "projects", "index.md"), "utf8"), /\[\[projects\/travel\/index\|project:travel\]\]/);

    const note = {
      libraryId: "library", type: "decision", name: "2026-12-12-google-login", title: "Google 로그인 채택", status: "active",
      tags: ["login"], sources: [source], supersedes: [], summary: "로그인 방식 결정", expectedSha256: "",
      body: "## Summary\nGoogle 로그인을 쓴다.\n\n## Links\n- [[projects/travel/overview]]",
    };
    const written = await runtime.execute("librarian", "wiki_write", note);
    assert.equal(written.state, "written");
    assert.equal(written.path, "projects/travel/decisions/2026-12-12-google-login.md");
    const stored = await runtime.execute("librarian", "wiki_read", { libraryId: "library", path: written.path });
    assert.match(stored.text, /^---\ntype: decision\n/);
    assert.match(stored.text, /"sourceId":"goal-login"/);
    assert.equal(stored.sha256, written.sha256);
    assert.match(readFileSync(join(scratch.path, "wiki", "projects", "travel", "log.md"), "utf8"),
      /\| promote \| 로그인 방식 결정 \| \[\[projects\/travel\/decisions\/2026-12-12-google-login\]\]/);

    // A stale version, a missing or foreign source, a private address and another collection are refused.
    assert.equal((await runtime.execute("librarian", "wiki_write", note)).state, "conflict");
    const update = { ...note, expectedSha256: written.sha256 };
    await assert.rejects(runtime.execute("librarian", "wiki_write", { ...update, sources: [] }), /needs at least one archived source/);
    await assert.rejects(runtime.execute("librarian", "wiki_write", { ...update, sources: [{ ...source, revision: 2 }] }), /not a current verified edition/);
    await assert.rejects(runtime.execute("librarian", "wiki_write", { ...update, sources: [{ ...source, file: "other.md" }] }), /not a current verified edition/);
    await assert.rejects(runtime.execute("librarian", "wiki_write", { ...update, body: note.body + "\nhttps://example.invalid/original" }), /private addresses/);
    await assert.rejects(runtime.execute("librarian", "wiki_write", { ...update, body: "## Summary\n링크 없음" }), /## Links/);
    await assert.rejects(runtime.execute("librarian", "wiki_write", { ...update, name: "google-login" }), /YYYY-MM-DD/);
    await assert.rejects(runtime.execute("librarian", "wiki_write", { ...update, libraryId: "other" }), /No authorized library wiki/);
    await assert.rejects(runtime.execute("librarian", "wiki_read", { libraryId: "library", path: "projects/other/index.md" }), /outside/);
    await assert.rejects(runtime.execute("producer", "wiki_write", note));
    await assert.rejects(runtime.execute("evaluator", "wiki_read", { libraryId: "library", path: "index.md" }));

    // A concept note needs no source, and updating at the current version succeeds.
    const concept = await runtime.execute("librarian", "wiki_write", {
      ...note, type: "concept", name: "oauth-redirect", title: "OAuth 복귀 주소", sources: [], summary: "개념 정리",
    });
    assert.equal(concept.state, "written");
    assert.equal((await runtime.execute("librarian", "wiki_write", { ...update, title: "Google 로그인 채택(갱신)" })).state, "written");
    const index = await runtime.execute("librarian", "wiki_read", { libraryId: "library", path: "projects/travel/index.md" });
    assert.equal((await runtime.execute("librarian", "wiki_write", {
      ...note, type: "index", name: "", title: "project:travel 지도", sources: [], summary: "점검 0건", operation: "lint",
      expectedSha256: index.sha256, body: "- [[projects/travel/decisions/2026-12-12-google-login|Google 로그인]]",
    })).state, "written");
    assert.match(readFileSync(join(scratch.path, "wiki", "projects", "travel", "log.md"), "utf8"), /\| lint \| 점검 0건 \| \[\[projects\/travel\/index\]\]/);
    await assert.rejects(runtime.execute("librarian", "wiki_write", { ...note, operation: "delete" }), /promote or lint/);
    assert.deepEqual(readdirSync(join(scratch.path, "wiki", "projects", "travel")).sort(),
      ["collection.md", "concepts", "decisions", "index.md", "log.md"]);

    // Another project cannot take over the same collection folder.
    const intruder = openRuntime({ ...config, projectId: "other:travel" }, mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "agent-one-wiki-other-")).path, dependencies);
    try {
      await assert.rejects(intruder.execute("librarian", "wiki_list", { libraryId: "library" }), /belongs to another project/);
    } finally {
      intruder.close();
    }
  } finally {
    runtime.close();
  }
});
