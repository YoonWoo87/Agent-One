// Windows 대시보드가 Tailscale 소유자와 Serve 연결을 확인하는지 검증한다.
import assert from "node:assert/strict";
import test from "node:test";
import { loopbackPeerPid, tailscaleServicePid, windowsServeGate } from "../../../platform/windows/dashboard-context.mjs";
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
  let transientFailure=true;
  const allow=windowsServeGate(13025,async (source,destination)=>{
    observed.push([source,destination]);
    if (source===13026 && transientFailure) throw Error("synthetic lookup failure");
    return source===13027 || source===13026;
  });
  const socket={remoteAddress:"127.0.0.1",remotePort:13027};
  assert.equal(await allow(socket),true);
  assert.equal(await allow(socket),true);
  assert.equal(await allow({remoteAddress:"127.0.0.1",remotePort:13028}),false);
  const recovering={remoteAddress:"127.0.0.1",remotePort:13026};
  await assert.rejects(allow(recovering),/synthetic lookup failure/);
  transientFailure=false;
  assert.equal(await allow(recovering),true);
  assert.equal(await allow({remoteAddress:"192.0.2.1",remotePort:13027}),false);
  assert.deepEqual(observed,[[13027,13025],[13028,13025],[13026,13025],[13026,13025]]);
});

test("matches the established loopback client tuple and the exact Tailscale service", () => {
  const tcp=[
    "TCP 127.0.0.1:13025 127.0.0.1:52000 ESTABLISHED 4000",
    "TCP 127.0.0.1:52000 127.0.0.1:13024 ESTABLISHED 5000",
    "TCP 127.0.0.2:52000 127.0.0.1:13025 ESTABLISHED 5000",
    "TCP 127.0.0.1:52000 127.0.0.1:13025 ESTABLISHED 7204",
  ].join("\r\n");
  assert.equal(loopbackPeerPid(tcp,52000,13025),7204);
  assert.equal(loopbackPeerPid(tcp.replace("ESTABLISHED 7204","TIME_WAIT 7204"),52000,13025),undefined);
  assert.equal(loopbackPeerPid(tcp+"\nTCP 127.0.0.1:52000 127.0.0.1:13025 ESTABLISHED 999",52000,13025),undefined);
  assert.equal(tailscaleServicePid('"tailscaled.exe","7204","Tailscale"\r\n'),7204);
  assert.equal(tailscaleServicePid('"other.exe","7204","Tailscale"'),undefined);
  assert.equal(tailscaleServicePid('"tailscaled.exe","7204","OtherTailscale"'),undefined);
  assert.equal(tailscaleServicePid('"tailscaled.exe","7204","Tailscale"\n"tailscaled.exe","7205","Tailscale"'),undefined);
});
