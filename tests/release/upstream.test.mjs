import assert from "node:assert/strict";
import test from "node:test";
import { compareUpstream } from "../../release/check-upstream.mjs";

test("stable release metadata reports a candidate without authorizing it", () => {
  const baseline = { examinedStableTag: "v1.4.282" };
  const release = { tag_name: "v1.4.282", draft: false, prerelease: false };
  assert.equal(compareUpstream(baseline, release).state, "unchanged");
  assert.equal(compareUpstream(baseline, { ...release, tag_name: "v1.4.286" }).state, "candidate-needs-validation");
  assert.throws(() => compareUpstream(baseline, { ...release, prerelease: true }), /stable release metadata/);
  assert.throws(() => compareUpstream(baseline, { ...release, tag_name: "fake" }), /stable release metadata/);
});
