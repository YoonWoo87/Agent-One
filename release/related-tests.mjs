// 바뀐 파일을 가져다 쓰거나 이름으로 읽는 시험만 골라 돌리는 명령. 공용 시험·검사 설정이 바뀌면 전체를 돌린다.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

const everything = ["contracts/fixtures/*.test.mts", "tests/**/*.test.mts", "tests/**/*.test.mjs"];
// 어느 시험에 영향을 주는지 따라갈 수 없는 바탕만 적는다. 여기 없으면 관련 시험만 돌린다.
const foundation = /^(?:\.github\/workflows\/verify\.yml|release\/related-tests\.mjs|(?:.*\/)?package(?:-lock)?\.json)$/u;
const isTest = (file) => /^(?:tests|contracts\/fixtures)\/.*\.test\.m[jt]s$/u.test(file);

// files는 저장소의 모든 파일(경로 → 내용)이다. 전체가 필요하면 undefined를 돌려준다.
export function relatedTests(changed, files) {
  if (changed.some((file) => foundation.test(file))) return undefined;
  const sources = [...files].filter(([file]) => /\.m?[jt]s$/u.test(file)), users = new Map();
  for (const [file, text] of sources) for (const [, target] of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/gu)) {
    const used = posix.normalize(posix.join(posix.dirname(file), target));
    users.set(used, [...(users.get(used) ?? []), file]);
  }
  const named = changed.filter((file) => !/^changes\//u.test(file)).map((file) => posix.basename(file));
  const found = new Set([...changed, ...sources.filter(([, text]) => named.some((name) => text.includes(name))).map(([file]) => file)]);
  for (const file of found) for (const user of users.get(file) ?? []) found.add(user);
  return [...found].filter((file) => isTest(file) && files.has(file)).sort();
}

if (import.meta.main) {
  const git = (...args) => execFileSync("git", ["-c", "core.quotepath=false", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 ** 2 }).split("\0").filter(Boolean);
  const base = process.argv[2];
  if (!base) throw Error("Usage: related-tests <base commit>");
  const changed = git("diff", "--name-only", "--no-renames", "-z", base, "HEAD");
  const files = new Map(git("ls-files", "-z").filter((file) => existsSync(file)).map((file) => [file, /\.m?[jt]s$/u.test(file) ? readFileSync(file, "utf8") : ""]));
  const tests = relatedTests(changed, files);
  console.log(tests ? `관련 시험 ${tests.length}개 파일\n${tests.join("\n")}` : "바탕 파일이 바뀌어 전체 시험을 돌립니다.");
  if (process.argv[3] !== "--list" && tests?.length !== 0) process.exitCode = spawnSync(process.execPath, ["--test", ...(tests ?? everything)], { stdio: "inherit" }).status ?? 1;
}
