// Windows 대시보드가 Tailscale 소유자와 Serve 연결을 확인하는지 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import { windowsServeGate } from "../../../platform/windows/dashboard-context.mjs";
import { tailscaleViewerIdentity } from "../../../platform/macos/work-reader.mts";

test("accepts requests from only the configured Tailscale owner", async () => {
  const authenticate=tailscaleViewerIdentity({
    ownerId:"owner",projectId:"project",producerId:"producer",viewer:{login:"owner@example.invalid"},
  });
  const request=login=>new Request("https://example.invalid/",{
    headers:login?{"tailscale-user-login":login}:{},
  });
  assert.deepEqual(await authenticate(request("OWNER@example.invalid")),
    {ownerId:"owner",projectId:"project",principalId:"producer"});
  assert.equal(await authenticate(request("other@example.invalid")),null);
  assert.equal(await authenticate(request()),null);
});

test("checks the source process per loopback socket and denies unknown peers", async () => {
  const observed=[];
  const allow=windowsServeGate(13025,async (source,destination)=>{
    observed.push([source,destination]);
    if (source===13026) throw Error("synthetic lookup failure");
    return source===13027;
  });
  const socket={remoteAddress:"127.0.0.1",remotePort:13027};
  assert.equal(await allow(socket),true);
  assert.equal(await allow(socket),true);
  assert.equal(await allow({remoteAddress:"127.0.0.1",remotePort:13028}),false);
  assert.equal(await allow({remoteAddress:"127.0.0.1",remotePort:13026}),false);
  assert.equal(await allow({remoteAddress:"192.0.2.1",remotePort:13027}),false);
  assert.deepEqual(observed,[[13027,13025],[13028,13025],[13026,13025]]);
});
