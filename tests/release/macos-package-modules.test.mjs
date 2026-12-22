// Mac 패키지 목록이 묶여 들어가는 런타임 모듈이 가져오는 파일을 모두 담는지 확인한다.
import assert from "node:assert/strict";
import {existsSync,readFileSync} from "node:fs";
import test from "node:test";

const root=new URL("../../",import.meta.url);
const read=path=>readFileSync(new URL(path,root),"utf8");
const packageSource=read("release/create-macos-package.mjs");
const manageSource=read("platform/macos/manage.mjs");
const payloadPath=new RegExp(manageSource.match(/const payloadPath = \/(.+)\/;\n/)[1]);
const listed=[...packageSource.matchAll(/"(packages\/runtime\/[a-z0-9-]+\.mjs)"/g)].map(match=>match[1]);

test("every runtime module a bundled runtime module imports is bundled and accepted on Mac",()=>{
  assert.ok(listed.includes("packages/runtime/github-autopilot.mjs"));
  const missing=[];
  for (const path of new Set(listed)) {
    if (!existsSync(new URL(path,root))) continue;
    for (const [,name] of read(path).matchAll(/from\s+["']\.\/([a-z0-9-]+\.mjs)["']/g)) {
      const dependency="packages/runtime/"+name;
      if (!listed.includes(dependency) || !payloadPath.test(dependency)) missing.push(path+" -> "+dependency);
    }
  }
  assert.deepEqual(missing,[]);
});

test("every runtime module listed for the Mac package is accepted by the installer",()=>{
  assert.deepEqual(listed.filter(path=>!payloadPath.test(path)),[]);
});
