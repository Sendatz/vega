import test from "node:test";
import assert from "node:assert/strict";
import { classifyGateEvidence, classifyHistoryGate, parentPullRequest } from "./gate-evidence.mjs";

test("gate evidence preserves unknowns and reports mixed explicit evidence", () => {
  assert.deepEqual(classifyGateEvidence("test:unit exit 1"), { labels: [], reasons: [] });
  assert.deepEqual(classifyGateEvidence("tsc: command not found"), { labels: [], reasons: [] });
  assert.deepEqual(classifyGateEvidence("timeout"), { labels: [], reasons: [] });
  assert.deepEqual(classifyGateEvidence("AssertionError: expected 2 to equal 3"), {
    labels: ["implementation"],
    reasons: ["AssertionError: expected 2 to equal 3"],
  });
  assert.deepEqual(classifyGateEvidence(["TS2322: type mismatch", "ENOSPC: no space left"]), {
    labels: ["implementation", "infrastructure"],
    reasons: ["TS2322: type mismatch", "ENOSPC: no space left"],
  });
  assert.deepEqual(classifyHistoryGate({ cause: "gate", to: "checks-passed", note: "TS2322" }), { labels: [], reasons: [] });
});

test("parent PR requires one open same-repository branch dependency", () => {
  const child = { number: 12, state: "OPEN", baseRefName: "feature/a", headRefName: "feature/b", isCrossRepository: false };
  const parent = { number: 11, state: "OPEN", baseRefName: "main", headRefName: "feature/a", isCrossRepository: false };
  assert.equal(parentPullRequest(child, [child, parent]), 11);
  assert.equal(parentPullRequest(child, [child, { ...parent, state: "MERGED" }]), null);
  assert.equal(parentPullRequest(child, [child, { ...parent, isCrossRepository: true }]), null);
  assert.equal(parentPullRequest(child, [child, parent, { ...parent, number: 10 }]), null);
  assert.equal(parentPullRequest({ ...child, isCrossRepository: true }, [child, parent]), null);
  assert.equal(parentPullRequest(child, [child, { ...parent, headRefName: "feature/a", number: "11" }]), null);
  assert.equal(parentPullRequest({ ...child, baseRefName: "main" }, [child, { ...parent, headRefName: "main" }]), null);
});

test("parent PR may target the default branch while the child targets its head branch", () => {
  const child = { number: 12, state: "OPEN", baseRefName: "feature/a", headRefName: "feature/b", isCrossRepository: false };
  const parent = { number: 11, state: "OPEN", baseRefName: "main", headRefName: "feature/a", isCrossRepository: false };
  assert.equal(parentPullRequest(child, [child, parent]), 11);
});
