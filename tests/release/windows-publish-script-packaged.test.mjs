// 설치된 Windows 판 폴더에 자동 출시 게시 스크립트가 실제로 들어가 런타임이 찾는 경로에 놓이는지 확인한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const repo = join(import.meta.dirname, "..", "..");
const script = "release/autopilot-publish-windows.ps1";

// bundle-windows.ps1이 패키지에 싣는 파일을 고르는 정규식을 원문에서 그대로 꺼낸다. PowerShell -match는 대소문자를 구분하지 않는다.
const packagePattern = () => {
  const text = readFileSync(join(repo, "release", "bundle-windows.ps1"), "utf8");
  const match = /\$packagePattern='([^']+)'/u.exec(text);
  assert.ok(match, "bundle-windows.ps1 must name the package file pattern");
  return new RegExp(match[1], "iu");
};

// github-autopilot.mjs가 게시 스크립트를 찾는 경로 조각을 원문에서 꺼낸다.
const runtimeSegments = () => {
  const text = readFileSync(join(repo, "packages", "runtime", "github-autopilot.mjs"), "utf8");
  const match = /join\(here,((?:"[^"]+",)+"autopilot-publish-windows\.ps1")\)/u.exec(text);
  assert.ok(match, "the runtime must locate autopilot-publish-windows.ps1 from its own folder");
  return match[1].split(",").map(part => JSON.parse(part));
};

test("the Windows package carries the publish script at the path the installed runtime reads", () => {
  const pattern = packagePattern();
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean);
  const selected = tracked.filter(path => pattern.test(path));
  assert.ok(selected.includes(script), "the package must include the publish script");
  assert.ok(selected.includes("packages/runtime/github-autopilot.mjs"));
  // 서명 키와 허용 서명자 목록은 설치본에 싣지 않는다. 서명자 목록은 게시 때 병합 커밋에서 받는다.
  assert.ok(!selected.some(path => path.startsWith("release/") && path !== script), "only the publish script may come from release/");

  // 패키지 구조 그대로 설치 폴더에 펼친 뒤, 런타임이 계산하는 경로에 파일이 있는지 본다.
  using dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), "packaged-publish-script-"));
  for (const path of selected) {
    const target = join(dir.path, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repo, ...path.split("/")), target);
  }
  const here = join(dir.path, "packages", "runtime");
  const resolved = join(here, ...runtimeSegments());
  assert.ok(existsSync(resolved), `${resolved} must exist in the installed release folder`);
});
