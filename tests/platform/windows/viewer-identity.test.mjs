import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createOriginalViewer } from "../../../packages/viewer/original-viewer.mts";
import { createWindowsViewerServer } from "../../../platform/windows/operate.mjs";

const identity = {
  ownerId: "fixture-owner",
  projectId: "fixture-project",
  producerId: "fixture-producer",
  origin: "https://windows.example.invalid",
};
const login = "owner@example.invalid";
const digest = "a".repeat(64);
const original = "/agent-one-i02/original?source=fixture&revision=1&manifest="+digest+"&file=report.txt";

test("Windows viewer uses the Serve owner identity without challenging for a password", async (t) => {
  let authorized = 0;
  const runtime = {
    viewer(authenticate) {
      return createOriginalViewer({
        authenticate,
        async resolve(caller, loc) {
          authorized++;
          assert.deepEqual(caller, {ownerId:identity.ownerId, projectId:identity.projectId, principalId:identity.producerId});
          return {
            projectId:caller.projectId, sourceId:loc.sourceId, receipt:{},
            request:{manifest:{ownerId:caller.ownerId, revision:loc.revision, manifestSha256:loc.manifestSha256}},
          };
        },
        async allowsRead() {return true;},
        sourceArchive() {
          return {sink:{kind:"owner-nas",ownerId:identity.ownerId}, async readOriginal() {
            return Buffer.from("synthetic original");
          }};
        },
      });
    },
  };
  for (const viewer of [{login}, {login,passwordSha256:digest}]) {
    const server = createWindowsViewerServer({...identity,viewer}, runtime);
    t.after(()=>server.close());
    server.listen(0, "127.0.0.1");
    await once(server,"listening");
    const origin = "http://127.0.0.1:"+server.address().port;
    const health = await fetch(origin+"/__agent_one_local_health");
    assert.equal(health.status,200);
    assert.equal(health.headers.get("x-agent-one-viewer"),"windows-tailscale-owner-v1");
    assert.equal(await health.text(),"ready");
    const readiness = origin+"/agent-one-i02/__agent_one_viewer_owner";
    const ready = await fetch(readiness,{method:"HEAD",headers:{"Tailscale-User-Login":login}});
    assert.equal(ready.status,204);
    assert.equal(ready.headers.get("x-agent-one-viewer"),"windows-tailscale-owner-v1");
    assert.equal(ready.headers.get("www-authenticate"),null);
    for(const headers of [{},{"Tailscale-User-Login":"other@example.invalid"}]){
      const denied = await fetch(readiness,{method:"HEAD",headers});
      assert.equal(denied.status,401);
      assert.equal(denied.headers.get("x-agent-one-viewer"),null);
      assert.equal(denied.headers.get("www-authenticate"),null);
    }
    const different = await fetch(readiness+"?misrouted",{method:"HEAD",headers:{"Tailscale-User-Login":login}});
    assert.equal(different.status,404);
    assert.equal(different.headers.get("x-agent-one-viewer"),null);
    const url = origin+original;
    const allowed = await fetch(url,{headers:{"Tailscale-User-Login":login.toUpperCase()}});
    assert.equal(allowed.status,200);
    assert.equal(allowed.headers.get("www-authenticate"),null);
    assert.equal(await allowed.text(),"synthetic original");
    const deniedHeaders = [
      {},
      {"Tailscale-User-Login":"other@example.invalid"},
      {"Authorization":"Basic "+Buffer.from("agent-one:test").toString("base64")},
      {"Tailscale-User-Login":login+", other@example.invalid"},
    ];
    for (const headers of deniedHeaders) {
      const denied = await fetch(url,{headers});
      assert.equal(denied.status,401);
      assert.equal(denied.headers.get("www-authenticate"),null);
      assert.equal(await denied.text(),"");
    }
  }
  assert.equal(authorized,2);
  assert.throws(()=>createWindowsViewerServer({...identity,viewer:{passwordSha256:digest}},runtime),/Tailscale owner login/);
});
