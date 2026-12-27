// 독립 검수가 다시 볼 때 지난 검수 뒤 바뀐 파일을 알려 주고, 결함을 한 번에 모두 적게 한다.
const listed = 200;
export const firstReviewRule = "List every defect you can find in this one review with how to reproduce it. Do not stop at the first failure: each extra round costs a new fix, a new candidate and a new review.";
export const againReviewRule = "changedSinceReview compares this candidate with the last one that was independently reviewed for this goal. Read and test the added, changed and removed files, whatever they can affect, and every ID in otEvaluation.testIds. " +
  "Files not listed are identical to the reviewed ones and need no second reading. If a listed file is a bundle, patch or commit pointer, compare what it holds with the same file of the earlier candidate. " +
  "This narrows reading only. The verdict still covers the whole candidate, evidence must come from the current candidate, and anything required without current evidence is UNPROVEN. " +
  "It does not say how the earlier review ended; judge independently. " + firstReviewRule;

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
