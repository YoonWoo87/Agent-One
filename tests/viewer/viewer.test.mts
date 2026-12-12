// 원문 판본·권한·본문 수집·읽기 전용 조회의 Windows 독립 경계를 검증한다.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildArchiveManifest } from "../../contracts/archive-v1.mts";
import { manifest, originals, request, syntheticSink, createSyntheticArchivePort } from "../../contracts/fixtures/archive.mts";
import { caller } from "../../contracts/fixtures/i01.mts";
import { ingestArchiveEvent } from "../../packages/library/archive-intake.mts";
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { queryArchives, type IndexedArchive } from "../../packages/library/archive-query.mts";
import { createOriginalViewer, sourceUrl } from "../../packages/viewer/original-viewer.mts";

const item = { sourceId: "fixture:source", revision: manifest.revision, manifestSha256: manifest.manifestSha256, file: "보고서.txt" };
const origin = "https://synthetic-viewer.invalid/";
const get = (locator = item) => new Request(sourceUrl(origin, locator));

test("original viewer handles exact versions, authorization revocation and active content boundaries", async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "agent-one-viewer-"));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), temp);
    await rm(root, { recursive: true });
  });
  const sink = { ...syntheticSink, kind: "owner-nas" as const, root };
  const port = createFilesystemArchivePort(sink, caller.ownerId);
  const captured = await port.capture(request, originals);
  assert.equal(captured.state, "verified");
  const other = { ...request, manifest: buildArchiveManifest({ ...manifest, revision: 2, idempotencyKey: "fixture:revision:2" }) };
  assert.equal((await port.capture(other, originals)).state, "verified");
  let authenticated = true;
  let reads = 0;
  let mayRead = true;
  const viewer = createOriginalViewer({
    async authenticate() { return authenticated ? caller : null; },
    async resolve() {
      return { sourceId: item.sourceId, projectId: caller.projectId, request, receipt: captured.receipt };
    },
    async allowsRead() { return mayRead; },
    sourceArchive() {
      return { ...port, async readOriginal(...params) { reads++; return port.readOriginal(...params); } };
    },
  });
  const response = await viewer(get());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), originals.get(item.file));
  assert.equal((await viewer(get({ ...item, revision: 2 }))).status, 404);
  authenticated = false;
  assert.equal((await viewer(get())).status, 401);
  authenticated = true;
  mayRead = false;
  assert.equal((await viewer(get())).status, 404);
  assert.equal(reads, 1);
  mayRead = true;
  assert.equal((await viewer(get({ ...item, file: "../not-in-manifest" }))).status, 404);
});

test("active archival formats are served as downloads and old URLs keep their exact version", async () => {
  const active = { ...item, file: "page.html" };
  const simulated = createSyntheticArchivePort({ ...syntheticSink, kind: "owner-nas" });
  const archived = await simulated.capture(request, originals);
  assert.equal(archived.state, "verified");
  let grants = 0;
  const handler = createOriginalViewer({
    async authenticate() { return caller; },
    async resolve() {
      return { sourceId: item.sourceId, projectId: caller.projectId, request, receipt: archived.receipt };
    },
    async allowsRead() { return ++grants !== 2; },
    sourceArchive() {
      return { ...simulated, async readOriginal() { return new TextEncoder().encode("<script></script>"); } };
    },
  });
  assert.equal((await handler(get(active))).status, 404);
  const safe = await handler(get(active));
  assert.equal(safe.headers.get("content-type"), "application/octet-stream");
  assert.match(safe.headers.get("content-disposition") ?? "", /^attachment/);
  assert.match(safe.headers.get("content-security-policy") ?? "", /sandbox/);
});

test("intake reads only approved originals and preserves required capture against a value filter", async () => {
  const event = { ...manifest, eventId: "fixture:event", kind: "archive.requested" as const };
  const metadata = { candidate: manifest, projectId: caller.projectId, sourceId: "fixture", sourceKind: "report", required: true };
  let authority: "allow" | "deny" | "unknown" = "unknown";
  let reads = 0;
  const ports = {
    async authorizeMetadata() { return authority; },
    async assess() { return { action: "SKIP_WITH_REASON" as const, policyVersion: "fixture-v1", reason: "optional filter" }; },
    async readApprovedOriginals() { reads++; return originals; },
    archive: createSyntheticArchivePort(),
  };
  assert.equal((await ingestArchiveEvent(ports, caller, event, metadata, request)).action, "HOLD");
  authority = "deny";
  assert.equal((await ingestArchiveEvent(ports, caller, event, metadata, request)).action, "SKIP_WITH_REASON");
  assert.equal(reads, 0);
  authority = "allow";
  assert.equal((await ingestArchiveEvent(ports, caller, event, metadata, request)).action, "AUTO_KEEP");
  assert.equal((await ingestArchiveEvent(ports, caller, event, metadata, request)).action, "LINK_EXISTING");
  assert.equal(reads, 1);
});

test("query checks authorization before catalog access and withholds revoked entries", async () => {
  const entry: IndexedArchive = { ownerId: caller.ownerId, projectId: caller.projectId, libraryId: "fixture",
    source: item, aliases: ["Alias"], title: "Title", excerpt: "Visible excerpt",
    capturedAt: "2026-12-02", representation: "extract" };
  let authorized = false;
  let visited = 0;
  const controls = {
    async allowsLibrary() { return authorized; },
    async list() { visited++; return [entry, { ...entry, projectId: "other", excerpt: "Private alias" }]; },
    async allowsRecord() { return false; },
  };
  assert.deepEqual(await queryArchives(controls, caller, { libraryId: "fixture", text: "alias" }), { complete: false, results: [] });
  assert.equal(visited, 0);
  authorized = true;
  assert.deepEqual(await queryArchives(controls, caller, { libraryId: "fixture", text: "alias" }), { complete: true, results: [] });
});

test("intake uses the request and caller that entered the authorization check", async () => {
  const supplied = structuredClone(request);
  const actor = { ...caller };
  const event = { ...manifest, eventId: "fixture:pending", kind: "archive.requested" as const };
  const metadata = { candidate: manifest, projectId: caller.projectId, sourceId: "fixture", sourceKind: "report", required: true };
  const waiting = Promise.withResolvers<void>();
  const archive = createSyntheticArchivePort();
  const intake = ingestArchiveEvent({
    async authorizeMetadata(context) {
      await waiting.promise;
      return context.projectId === caller.projectId ? "allow" : "deny";
    },
    async assess() { return { action: "AUTO_KEEP", policyVersion: "fixture-v1", reason: "approved" }; },
    async readApprovedOriginals() { return originals; },
    archive,
  }, actor, event, metadata, supplied);

  actor.projectId = "other";
  supplied.requestRef = "fixture:interleaved";
  waiting.resolve();

  assert.equal((await intake).action, "AUTO_KEEP");
  assert.equal((await archive.lookup(request)).state, "verified");
});

test("intake holds originals when approval is revoked before capture", async () => {
  const event = { ...manifest, eventId: "fixture:revoked", kind: "archive.requested" as const };
  const metadata = { candidate: manifest, projectId: caller.projectId, sourceId: "fixture", sourceKind: "report", required: true };
  const archive = createSyntheticArchivePort();
  let allowed = true;
  const result = await ingestArchiveEvent({
    async authorizeMetadata() { return allowed ? "allow" : "deny"; },
    async assess() { return { action: "AUTO_KEEP", policyVersion: "fixture-v1", reason: "approved" }; },
    async readApprovedOriginals() {
      allowed = false;
      return originals;
    },
    archive,
  }, caller, event, metadata, request);

  assert.equal(result.action, "HOLD");
  assert.equal((await archive.lookup(request)).state, "unknown");
});

test("query matches every word of a Korean question and ranks the exact phrase first", async () => {
  const base: IndexedArchive = { ownerId: caller.ownerId, projectId: caller.projectId, libraryId: "fixture",
    source: item, aliases: [], title: "item-12.md", excerpt: "",
    capturedAt: null, representation: "original" };
  const scattered = { ...base, title: "item-12.md", excerpt: "숙소는 신주쿠로 정했다. 전체 예산은 120만 원이다." };
  const phrase = { ...base, title: "item-13.md", excerpt: "신주쿠 숙소 예산 메모" };
  const unrelated = { ...base, title: "item-14.md", excerpt: "신주쿠 맛집 목록" };
  const controls = {
    async allowsLibrary() { return true; },
    async list() { return [scattered, unrelated, phrase]; },
    async allowsRecord() { return true; },
  };
  const titles = async (text: string) =>
    (await queryArchives(controls, caller, { libraryId: "fixture", text })).results.map((entry) => entry.title);
  assert.deepEqual(await titles("신주쿠 숙소 예산"), ["item-13.md", "item-12.md"]);
  assert.deepEqual(await titles("숙소를 예산은 120만"), ["item-12.md"]);
  assert.deepEqual(await titles("신주쿠 항공권"), []);
});

test("query returns the record that was checked during concurrent catalog changes", async () => {
  const entry: IndexedArchive = { ownerId: caller.ownerId, projectId: caller.projectId, libraryId: "fixture",
    source: { ...item }, aliases: ["Alias"], title: "Title", excerpt: "Visible excerpt",
    capturedAt: "2026-12-02", representation: "extract" };
  const authorizedEntry = structuredClone(entry);
  const reachedCheck = Promise.withResolvers<void>();
  const finishCheck = Promise.withResolvers<void>();
  const results = queryArchives({
    async allowsLibrary() { return true; },
    async list() { return [entry]; },
    async allowsRecord() {
      reachedCheck.resolve();
      await finishCheck.promise;
      return true;
    },
  }, caller, { libraryId: "fixture", text: "alias" });

  await reachedCheck.promise;
  entry.projectId = "other";
  entry.excerpt = "Private text";
  finishCheck.resolve();

  assert.deepEqual(await results, { complete: true, results: [authorizedEntry] });
});
