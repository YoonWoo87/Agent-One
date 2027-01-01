// 독립 검수가 다시 볼 때 지난 검수 뒤 바뀐 파일을 알려 주고, 결함을 한 번에 모두 적게 한다.
const listed = 200;
export const firstReviewRule = "List every defect you can find in this one review with how to reproduce it. Do not stop at the first failure: each extra round costs a new fix, a new candidate and a new review. " +
  "In retest_conditions name only changes to money, login, permissions, the database, deletion, how keys or secrets are handled or stored, or what the change does to production. A changed file or hash alone is not a reason for another review.";
export const againReviewRule = "changedSinceReview compares this candidate with the last one that was independently reviewed for this goal. Read and test the added, changed and removed files, whatever they can affect, and every ID in otEvaluation.testIds. " +
  "Files not listed are identical to the reviewed ones and need no second reading. If a listed file is a bundle, patch or commit pointer, compare what it holds with the same file of the earlier candidate. " +
  "This narrows reading only. The verdict still covers the whole candidate, evidence must come from the current candidate, and anything required without current evidence is UNPROVEN. " +
  "It does not say how the earlier review ended; judge independently. " + firstReviewRule;

// 제출본을 등록하지 않는 목표(V2·V3 등)는 파일 목록이 없어, 검수한 커밋을 회신에 적게 하고 다음 검수에 그 커밋을 준다.
export const reviewedCommitRule = "If the thing you reviewed is a commit and you finished the whole review with a PASS or FAIL verdict, return requiredOutputs.reviewedCommit as its full 40-character hash. Leave it out when the review is unfinished.";
export const againCommitRule = "reviewedCommit is the last commit an independent review of this goal finished. List what changed with git diff --name-only from it to the commit you review now, and read and test those files, whatever they can affect, and every criterion of the goal. " +
  "Files outside that list are identical and need no second reading. If the commit is missing from the repository, is not an ancestor of the current one, or the review covers something other than a commit, review everything. " +
  "This narrows reading only. The verdict still covers the whole result, evidence must come from the current commit, and anything required without current evidence is UNPROVEN. " +
  "It does not say how the earlier review ended; judge independently. " + firstReviewRule;
export function reviewedCommit(db, scope, { goalId, revision }) {
  const rows = db.prepare(`SELECT reply FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND role='ot' AND reply LIKE '%"reviewedCommit"%' ORDER BY replied_at DESC`).all(scope, goalId, revision);
  for (const { reply } of rows) {
    try { const commit = JSON.parse(reply).requiredOutputs?.reviewedCommit; if (/^[a-f0-9]{40}$/u.test(commit)) return commit; } catch { /* 형식이 다른 회신은 기준으로 쓰지 않는다. */ }
  }
}

// 이 목표에서 PASS 또는 FAIL 판정이 등록된 가장 최근의 이전 후보와 견준다. UNPROVEN·NOT_RUN은 다 보지 못한 검수라 기준으로 삼지 않는다.
// 지난 판정은 독립 판단을 흐리므로 넣지 않는다.
export function changedSinceReview(db, scope, { goalId, revision }, manifest) {
  const prior = db.prepare(`SELECT h.request FROM runtime_ot_verdict v JOIN runtime_history h
    ON h.scope=v.scope AND h.goal=v.goal AND h.revision=v.revision AND json_extract(h.request,'$.manifest.candidateSha256')=v.candidate
    WHERE v.scope=? AND v.goal=? AND v.revision=? AND v.candidate<>? AND json_extract(v.value,'$.verdict') IN ('PASS','FAIL') ORDER BY v.rowid DESC LIMIT 1`)
    .get(scope, goalId, revision, manifest.candidateSha256);
  if (!prior) return undefined;
  const earlier = JSON.parse(prior.request).manifest;
  const before = new Map(earlier.files.map(({ path, sha256 }) => [path, sha256]));
  const now = new Map(manifest.files.map(({ path, sha256 }) => [path, sha256]));
  const added = [...now.keys()].filter((path) => !before.has(path));
  const changed = [...now].filter(([path, hash]) => before.has(path) && before.get(path) !== hash).map(([path]) => path);
  const removed = [...before.keys()].filter((path) => !now.has(path));
  // 바뀐 파일이 너무 많으면 좁힐 것이 없으므로 전체를 본다.
  if (added.length + changed.length + removed.length > listed) return undefined;
  return { reviewedCandidateSha256: earlier.candidateSha256, added, changed, removed, unchangedFiles: now.size - added.length - changed.length };
}
