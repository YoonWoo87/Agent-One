import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.platform,"win32");
const temp = realpathSync.native(tmpdir());
const bytes = Buffer.from("synthetic archive\n");
const ownerId = "owner:fixture";
const output = "output.txt";
for (const [release,payload] of [["prior",process.argv[2]],["candidate",process.argv[3]]]) {
  const load = file => import(pathToFileURL(join(payload,file)).href);
  const { buildArchiveManifest, sha256 } = await load("contracts/archive-v1.mts");
  const { createFilesystemArchivePort } = await load("packages/library/filesystem-archive.mts");
  for (const length of [5, 23, 31, 62]) {
    using fixture = mkdtempDisposableSync(join(temp,"a".repeat(length)));
    const map = new Map([[output,bytes]]);
    const manifest = buildArchiveManifest({ownerId,goalId:"goal:long-path-fixture",revision:1,candidateSha256:sha256(bytes),
      idempotencyKey:"fixture:long-path",files:[{path:output,size:bytes.length,sha256:sha256(bytes)}]});
    const request = {manifest,requestRef:"fixture:request:1"};
    const archive = createFilesystemArchivePort({ownerId,kind:"owner-nas",sinkId:"fixture:sink",root:realpathSync.native(fixture.path)},ownerId);
    const captured = await archive.capture(request,map);
    const readback = captured.state==="verified" ? await archive.readOriginal(request,captured.receipt,output) : undefined;
    const verifiedBytes = readback!==undefined && sha256(readback)===sha256(bytes);
    console.log("ARCHIVE_PATH_CHECK",JSON.stringify({release,rootLength:fixture.path.length,state:captured.state,
      reason:captured.reason??null,verifiedBytes}));
    if (length===5) assert.equal(verifiedBytes,true,"Short root is the positive control");
    if (captured.state==="verified") assert.equal(verifiedBytes,true,"All accepted originals must be readable");
  }
}
