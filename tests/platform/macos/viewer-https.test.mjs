import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../../../contracts/archive-v1.mts";
import { manifest, originals, request, syntheticSink } from "../../../contracts/fixtures/archive.mts";
import { caller } from "../../../contracts/fixtures/i01.mts";

const viewerModule = new URL("../../../packages/viewer/original-viewer.mts", import.meta.url);
const libraryModule = new URL("../../../packages/library/filesystem-archive.mts", import.meta.url);

test("Mac loopback HTTPS serves the authorized archive bytes and refuses header-only access", {
  skip: process.platform !== "darwin" || !existsSync(viewerModule) || !existsSync(libraryModule),
}, async (t) => {
  const { createOriginalViewer, sourceUrl } = await import(viewerModule.href);
  const { createFilesystemArchivePort } = await import(libraryModule.href);
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agent-one-viewer-https-"));
  const config = join(root, "openssl.cnf");
  const certPath = join(root, "test-cert.pem");
  const keyPath = join(root, "test-key.pem");
  writeFileSync(config, "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=extensions\n"
    + "[dn]\nCN=127.0.0.1\n[extensions]\nsubjectAltName=IP:127.0.0.1\n");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-config", config, "-keyout", keyPath, "-out", certPath], { timeout: 10000, stdio: "ignore" });
  const cert = readFileSync(certPath);
  const authorization = "Bearer " + randomBytes(32).toString("hex");
  const archive = createFilesystemArchivePort({ ...syntheticSink, kind: "owner-nas", root }, caller.ownerId);
  const captured = await archive.capture(request, originals);
  assert.equal(captured.state, "verified");
  const sourceId = "fixture:mac-https";
  let mayRead = true;
  const viewer = createOriginalViewer({
    async authenticate(incoming) {
      return incoming.headers.get("authorization") === authorization ? caller : null;
    },
    async resolve() {
      return { sourceId, projectId: caller.projectId, request, receipt: captured.receipt };
    },
    async allowsRead() { return mayRead; },
    sourceArchive() { return archive; },
  });

  let origin;
  const server = createServer({ cert, key: readFileSync(keyPath) }, async (incoming, response) => {
    try {
      const result = await viewer(new Request(new URL(incoming.url, origin), {
        method: incoming.method, headers: incoming.headers,
      }));
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch {
      response.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  origin = `https://127.0.0.1:${server.address().port}`;
  const locator = { sourceId, revision: manifest.revision, manifestSha256: manifest.manifestSha256 };
  function fetchOriginal(file, headers, revision = manifest.revision) {
    return new Promise((resolve, reject) => {
      const client = get(sourceUrl(origin, { ...locator, file, revision }), { ca: cert, headers }, (response) => {
        const encrypted = response.socket.encrypted && response.socket.authorized;
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => resolve({
          encrypted, status: response.statusCode, bytes: Buffer.concat(chunks),
        }));
      });
      client.on("error", reject);
      client.setTimeout(5000, () => client.destroy(new Error("Loopback HTTPS request timed out")));
    });
  }

  for (const file of manifest.files) {
    const result = await fetchOriginal(file.path, { authorization });
    assert.equal(result.encrypted, true);
    assert.equal(result.status, 200);
    assert.equal(result.bytes.length, file.size);
    assert.equal(sha256(result.bytes), file.sha256);
  }
  const file = manifest.files[0].path;
  const unauthenticated = await fetchOriginal(file, { "Tailscale-User-Login": "synthetic@example.invalid" });
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.bytes.length, 0);
  const wrongRevision = await fetchOriginal(file, { authorization }, manifest.revision + 1);
  assert.equal(wrongRevision.status, 404);
  assert.equal(wrongRevision.bytes.length, 0);
  mayRead = false;
  const revoked = await fetchOriginal(file, { authorization });
  assert.equal(revoked.status, 404);
  assert.equal(revoked.bytes.length, 0);
});
