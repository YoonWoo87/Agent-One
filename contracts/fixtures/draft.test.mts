import assert from "node:assert/strict";
import test from "node:test";
import { isSha256 } from "../draft.mts";
import { isSyntheticOwner, manifest, receiptMatchesRequest, syntheticArchiveReceipt } from "./archive.mts";

test("a synthetic archive receipt is explicitly scoped and matches its request", () => {
  const receipt = syntheticArchiveReceipt(manifest);
  assert.equal(receipt.state, "verified");
  assert.equal(receipt.state === "verified" && receipt.sink, "synthetic");
  assert.equal(receiptMatchesRequest(manifest, receipt, "synthetic"), true);
  assert.equal(receiptMatchesRequest(manifest, receipt, "owner-nas"), false);
});

test("a stale revision, changed candidate or mismatched attempt cannot reuse the receipt", () => {
  const receipt = syntheticArchiveReceipt(manifest);
  const differentHash = "d".repeat(64);
  assert.ok(isSha256(differentHash));

  for (const changed of [
    { revision: 2 },
    { candidateSha256: differentHash },
    { manifestSha256: differentHash },
    { idempotencyKey: "archive:synthetic:2" },
  ]) {
    assert.equal(receiptMatchesRequest({ ...manifest, ...changed }, receipt, "synthetic"), false);
  }
});

test("a receipt for another owner or with an unknown outcome cannot verify the request", () => {
  const otherOwner = "owner:other";
  assert.ok(isSyntheticOwner(otherOwner));
  const otherReceipt = syntheticArchiveReceipt({ ...manifest, ownerId: otherOwner });
  assert.equal(receiptMatchesRequest(manifest, otherReceipt, "synthetic"), false);
  const { files: _files, ...binding } = manifest;
  const unknownReceipt = { ...binding, state: "unknown", reason: "response lost" } as const;
  assert.equal(receiptMatchesRequest(manifest, unknownReceipt, "synthetic"), false);
});
