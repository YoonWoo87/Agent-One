import assert from "node:assert/strict";
import test from "node:test";
import {
  archiveFilesMatch, archiveManifestMatches, archiveReceiptMatches,
  buildArchiveManifest, confirmOwnerArchive, sha256,
} from "../archive-v1.mts";
import { createSyntheticArchivePort, isSyntheticOwner, manifest, originals, request, syntheticSink } from "./archive.mts";

test("versioned manifest is deterministic and binds original bytes and paths", () => {
  const rebuilt = buildArchiveManifest({ ...manifest, files: [...manifest.files].reverse() });
  assert.deepEqual(rebuilt, manifest);
  assert.equal(manifest.manifestSha256, "929e42f645c04c5db485f40ceed6062a6f7689624787c5461bc88c5df59a4fbb");
  assert.equal(archiveFilesMatch(manifest, originals), true);
  const changed = new Map(originals);
  changed.set("보고서.txt", new TextEncoder().encode("synthetic report\n"));
  assert.equal(archiveFilesMatch(manifest, changed), false);
  assert.equal(archiveManifestMatches({ ...manifest, files: [...manifest.files, {
    path: "extra.txt", sha256: sha256(new Uint8Array()), size: 0,
  }] }), false);
});

test("normalizes NFC and rejects Windows path aliases, ambiguity and escape", () => {
  const entry = manifest.files[0];
  const files = (...paths: string[]) => paths.map((path) => ({ ...entry, path }));
  assert.equal(buildArchiveManifest({ ...manifest, files: files("cafe\u0301.txt") }).files[0].path, "café.txt");
  for (const names of [
    ["../out.txt"], ["/abs.txt"], ["one\\two"], ["C:alt.txt"], ["one:stream"], ["one//two"],
    ["NUL.txt"], ["CON"], ["CON .txt"], ["CONOUT$"], ["COM¹.txt"], ["LPT1.log"], ["trailing."], ["trailing "],
    ["One.txt", "one.txt"], ["café.txt", "cafe\u0301.txt"], ["Dir/a.txt", "dir/b.txt"], ["x", "X/file"],
  ]) {
    assert.throws(() => buildArchiveManifest({ ...manifest, files: files(...names) }), /archive path/i, names.join(", "));
  }
});

test("lost response reconciles by original reference; same key with changed bytes conflicts", async () => {
  const port = createSyntheticArchivePort();
  assert.deepEqual(await port.lookup(request), { state: "unknown", requestRef: request.requestRef, reason: "no recorded result" });
  const first = await port.capture(request, originals);
  assert.equal(first.state, "verified");
  assert.deepEqual(await port.lookup(request), first);
  assert.deepEqual(await port.capture(request, originals), first);
  assert.equal((await port.lookup({ ...request, requestRef: "fixture:request:2" })).state, "conflict");
  const changed = new Map(originals);
  changed.set("보고서.txt", new TextEncoder().encode("changed\n"));
  assert.equal((await port.capture(request, changed)).state, "conflict");
  const files = [...changed].map(([path, bytes]) => ({ path, sha256: sha256(bytes), size: bytes.byteLength }));
  assert.equal((await port.lookup({ ...request, manifest: buildArchiveManifest({ ...manifest, files }) })).state, "conflict");
  assert.deepEqual(await port.lookup(request), first);
});

test("only an owner-bound lookup may corroborate an owner NAS receipt", async () => {
  const synthetic = createSyntheticArchivePort();
  const observed = await synthetic.capture(request, originals);
  assert.ok(observed.state === "verified");
  assert.equal(await confirmOwnerArchive(synthetic, request, observed.receipt), false);

  const nas = createSyntheticArchivePort({ ...syntheticSink, kind: "owner-nas", sinkId: "fixture:nas" });
  const forged = { ...observed.receipt, sink: nas.sink };
  assert.equal(await confirmOwnerArchive(nas, request, forged), false);
  assert.equal(archiveReceiptMatches(request, nas.sink, { ...forged, receiptRef: "" }), false);
  const otherOwner = "owner:other";
  assert.ok(isSyntheticOwner(otherOwner));
  assert.equal(await confirmOwnerArchive(nas, request, { ...forged, sink: { ...nas.sink, ownerId: otherOwner } }), false);

  const recorded = await nas.capture(request, originals);
  assert.ok(recorded.state === "verified");
  assert.equal(await confirmOwnerArchive(nas, request, recorded.receipt), true);
  assert.equal(await confirmOwnerArchive(nas, request, { ...recorded.receipt, receiptRef: "forged-ref" }), false);
  const revised = buildArchiveManifest({ ...manifest, revision: 2 });
  assert.equal(await confirmOwnerArchive(nas, { ...request, manifest: revised }, recorded.receipt), false);
});
