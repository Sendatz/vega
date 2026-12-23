import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildEvolution, parseGitHistory } from "./evolution-v2.mjs";
import { collector, dashboard } from "./server.mjs";

const DAY = 86_400_000;
const T0 = Date.parse("2026-11-01T00:00:00Z");
const at = (days) => new Date(T0 + days * DAY).toISOString();
const range = { from: T0, to: T0 + 10 * DAY };
const all = {
  tasks: true, reviews: true, interventions: true, regressions: true,
  backtests: true, structuralFixes: true, githubRuns: true, gitHistory: true,
};
const build = ({ availability, ...input } = {}) =>
  buildEvolution({ ...range, ...input, availability: { ...all, ...availability } });
const task = (id, history = [], extra = {}) => ({ id, createdAt: at(0), updatedAt: at(1), history, ...extra });
const event = (cause, to, note, days = 1) => ({ at: at(days), cause, to, note });
const gate = (note, days) => event("gate", "in-progress", note, days);
const layer = (result, name) => result.pyramid.layers.find((entry) => entry.layer === name);
const counts = (result) => Object.fromEntries(result.pyramid.layers.map((entry) => [entry.layer, entry.count]));
const correction = (sha, days, extra = {}) =>
  ({ sha, committedAt: T0 + days * DAY, source: "git-fix", subject: "fix: " + sha, ...extra });
const backtest = (id, days, extra = {}) => ({
  id, ruleId: "rule-" + id, recordedAt: at(days), passed: true, promoted: false, sampleCount: 0,
  truePositives: 0, trueNegatives: 0, falsePositives: 0, falseNegatives: 0, ...extra,
});
const fix = (id, causeId, days, extra = {}) =>
  ({ id, causeId, layer: "types", recordedBy: "op", recordedAt: at(days), summary: "s", ...extra });

test("each catch is attributed to the layer that stopped it", () => {
  const result = build({
    records: [
      task("task-1", [event("repro", "stopped", "exit 0")]),
      task("task-2", [event("stop", "stopped", "cannot-reproduce: gone", 2)], { stop: { reason: "cannot-reproduce", at: at(2) } }),
      task("task-3", [event("verdict", "in-progress", "svega task record-review --scope-decision split")]),
      task("task-4", [event("repro", "base-result-recorded"), event("repro", "base-result-recorded", "", 2)]),
      task("task-5", [gate("tsc: 3 errors"), gate("src/a.ts error TS2345: bad", 2)]),
      task("task-6", [
        gate("policy: 1 blocking findings; depcruise: cycle; test:unit (execution not-run)"),
        gate("custom: 2 blocking findings; pattern: x; test:unit (exit 1)", 2),
      ]),
      task("task-7", [gate("model:task-lifecycle: 1 covered file changed")]),
      task("task-8", [event("verdict", "in-progress", "wrong total"), event("verdict", "stopped", "retry-limit-reached", 2)]),
      task("task-9", [], { landing: { mergeCommitSha: "sha-9", mergedAt: at(3) } }),
    ],
    regressions: [{ id: "r1", taskId: "task-8", detectedAt: at(4) }, { id: "r2", taskId: "task-8", detectedAt: at(11) }],
    runs: [
      { conclusion: "failure", headSha: "sha-9", createdAt: at(3) },
      { conclusion: "failure", headSha: "unknown", createdAt: at(3) },
      { conclusion: "success", headSha: "sha-9", createdAt: at(3) },
    ],
  });
  assert.deepEqual(counts(result), {
    design: 3, types: 2, "static-rules": 2, "runtime-checks": 1, "formal-models": 1, review: 2, production: 3,
  });
  assert.deepEqual(layer(result, "design").taskIds, ["task-2", "task-1", "task-3"]);
  assert.deepEqual(layer(result, "runtime-checks"), {
    layer: "runtime-checks", available: true, count: 1, taskCount: 1, sharePct: 7.1, taskIds: ["task-6"],
  });
  assert.deepEqual([layer(result, "static-rules").count, layer(result, "static-rules").taskCount], [2, 1]);
  assert.deepEqual(layer(result, "production").taskIds, ["task-8", "task-9"]);
  assert.deepEqual(result.pyramid.summary, {
    totalPreMergeCatches: 11, mechanicalCatches: 6, reviewCatches: 2, designCatches: 3, shiftLeftPct: 81.8,
    reproVerifiedTasks: 1, failedGateRuns: 5, operationalAborts: 0, unclassifiedGateCatches: 0, productionLeaks: 3,
    productionBreakdown: {
      recordedRegressions: 1, postMergeCiFailures: 2, regressionsAvailable: true, githubRunsAvailable: true, githubRunsTruncated: false,
    },
  });
});

test("a structured scope split is a design catch whatever the reviewer wrote", () => {
  const verdictWith = (decision) => counts(build({
    records: [task("task-1", [{
      ...event("verdict", "in-progress", "Please separate the API from the UI"), from: "checks-passed",
      scopeDecision: { target: { taskId: "task-1" }, verifierId: "reviewer", decision, reason: "two concerns" },
    }])],
  }));
  const split = verdictWith("split");
  assert.deepEqual([split.design, split.review], [1, 0]);
  const approved = verdictWith("approve");
  assert.deepEqual([approved.design, approved.review], [0, 1]);
});

test("starting a repeat gate is not a failed gate run", () => {
  const claim = { ...gate("repeat gate started"), from: "checks-passed" };
  const summaryOf = (history) => {
    const { summary } = build({ records: [task("task-1", history)] }).pyramid;
    return [summary.failedGateRuns, summary.operationalAborts, summary.unclassifiedGateCatches, summary.totalPreMergeCatches];
  };
  assert.deepEqual(summaryOf([claim]), [0, 0, 0, 0]);
  assert.deepEqual(summaryOf([claim, gate("tsc: 1 error", 2)]), [1, 0, 0, 1]);
});

test("a recorded base result counts for bug and change tasks", () => {
  const { summary } = build({
    records: [
      task("bug", [event("repro", "base-result-recorded")]),
      task("change", [event("repro", "created", "pass")]),
      task("unrecorded", [event("repro", "created")]),
    ],
  }).pyramid;
  assert.equal(summary.reproVerifiedTasks, 2);
});

test("truncated GitHub runs are flagged and make the result incomparable", () => {
  const { normalization, pyramid } = build({ availability: { githubRunsTruncated: true } });
  assert.deepEqual(
    [normalization.githubRunsTruncated, normalization.comparable, pyramid.summary.productionBreakdown.githubRunsTruncated],
    [true, false, true],
  );
});

test("operational aborts and unexplained gate failures never become a defect layer", () => {
  const summaryOf = (note) => {
    const { pyramid } = build({ records: [task("task-1", [gate(note)])] });
    const { totalPreMergeCatches, failedGateRuns, operationalAborts, unclassifiedGateCatches } = pyramid.summary;
    return [totalPreMergeCatches, failedGateRuns, operationalAborts, unclassifiedGateCatches];
  };
  assert.deepEqual(summaryOf("The worktree changed during the gate."), [0, 1, 1, 0]);
  assert.deepEqual(summaryOf("The worktree changed during the gate.; test:unit (execution not-run)"), [0, 1, 1, 0]);
  assert.deepEqual(summaryOf("The worktree changed during the gate.; test:unit (exit 1)"), [1, 1, 1, 0]);
  const untrusted = "requires repository trust. Review the repository and run svega trust approve.";
  assert.deepEqual(summaryOf("depcruise: .dependency-cruiser.cjs " + untrusted), [0, 1, 1, 0]);
  assert.deepEqual(summaryOf("vue-tsc: vue-tsc " + untrusted + "; test:unit (exit 1)"), [1, 1, 1, 0]);
  assert.deepEqual(summaryOf("Nothing exercised this change. Run svega pack generate."), [0, 1, 1, 0]);
  assert.deepEqual(summaryOf("disk is full"), [0, 1, 0, 1]);
  assert.deepEqual(summaryOf("test:unit (execution not-run)"), [0, 1, 0, 0]);
  assert.deepEqual(summaryOf("policy: 1 blocking findings; test:unit (execution not-run)"), [1, 1, 0, 0]);
  assert.deepEqual(summaryOf("disk is full; test:unit (execution not-run)"), [0, 1, 0, 1]);
  assert.deepEqual(summaryOf(undefined), [0, 1, 0, 0]);
});

test("a command refused for missing trust is an operational abort, not a defect catch", () => {
  const refusals = [
    "custom: Custom check my-rule requires trust approval for .svega.json. Run: svega trust approve",
    "policy: Policy verification settings require trust approval for team-checks. Run: svega trust approve",
    "verify: Pack verification commands require trust approval and a non-empty command.",
    "contract: Pack route extractors require trust approval and a non-empty command.",
    "playwright: Playwright repository configs require repository trust. Review the repository and run svega trust approve.",
    "depcruise: .dependency-cruiser.cjs requires repository trust. Review the repository and run svega trust approve.",
    "verify: Repository trust approval is required for this command.",
    "verify: Feature pack source is not approved by repository trust.",
  ];
  for (const refusal of refusals) {
    const result = build({ records: [task("task-1", [gate(refusal)])] });
    const { operationalAborts, unclassifiedGateCatches } = result.pyramid.summary;
    assert.deepEqual(
      [layer(result, "static-rules").count, layer(result, "runtime-checks").count, operationalAborts, unclassifiedGateCatches],
      [0, 0, 1, 0], refusal,
    );
  }
});

test("an untrusted repository test command is an operational abort, not a runtime catch", () => {
  for (const fix of ["svega trust approve", "svega trust add-source '/tmp/pack'"]) {
    const note = "custom: Custom check x requires trust approval for .svega.json. Run: " + fix +
      "; test:unit (Repository-defined commands require approval. Run: " + fix + ")";
    const result = build({ records: [task("task-1", [gate(note)])] });
    const { mechanicalCatches, operationalAborts, failedGateRuns, unclassifiedGateCatches } = result.pyramid.summary;
    assert.deepEqual(
      {
        staticRules: layer(result, "static-rules").count, runtimeChecks: layer(result, "runtime-checks").count,
        mechanicalCatches, operationalAborts, failedGateRuns, unclassifiedGateCatches,
      },
      {
        staticRules: 0, runtimeChecks: 0,
        mechanicalCatches: 0, operationalAborts: 1, failedGateRuns: 1, unclassifiedGateCatches: 0,
      },
      note,
    );
  }
});

test("gate failures from every supported stack reach the layer of their tool", () => {
  const tools = {
    types: ["tsc", "vue-tsc", "pyright", "mypy", "sorbet"],
    "static-rules": [
      "architecture", "js-syntax", "biome", "oxlint", "ruff", "clippy", "golangci-lint", "rubocop", "tflint", "dart-analyze", "flutter-analyze",
    ],
    "runtime-checks": ["jest", "vitest", "node-test", "pytest", "cargo-test", "go-test", "flutter-test"],
  };
  for (const [name, prefixes] of Object.entries(tools))
    for (const prefix of prefixes) {
      const result = build({ records: [task("task-1", [gate(prefix + ": 2 blocking findings")])] });
      assert.deepEqual(
        [layer(result, name).count, result.pyramid.summary.mechanicalCatches, result.pyramid.summary.unclassifiedGateCatches],
        [1, 1, 0], prefix,
      );
    }
});

test("every gate tool and proof prefix reaches exactly one mechanical layer", () => {
  const prefixes = {
    types: ["tsc", "vue-tsc"],
    "static-rules": [
      "js-syntax", "eslint", "policy", "suppression", "pattern", "depcruise", "flutter", "terraform", "custom",
    ],
    "runtime-checks": ["jest", "vitest", "node-test", "generic-test", "test-budget", "test:unit", "repro"],
    "formal-models": ["model:spec"],
  };
  const failures = Object.values(prefixes).flat().map((prefix) => gate(prefix + ": 3 blocking findings"));
  const result = build({
    records: [task("task-1", [...failures, event("verdict", "in-progress", "wrong total")])],
  });
  assert.deepEqual(counts(result), {
    design: 0, types: 2, "static-rules": 9, "runtime-checks": 7, "formal-models": 1, review: 1, production: 0,
  });
  const { failedGateRuns, mechanicalCatches, shiftLeftPct, operationalAborts, unclassifiedGateCatches } = result.pyramid.summary;
  assert.deepEqual(
    { failedGateRuns, mechanicalCatches, shiftLeftPct, operationalAborts, unclassifiedGateCatches },
    { failedGateRuns: 19, mechanicalCatches: 19, shiftLeftPct: 95, operationalAborts: 0, unclassifiedGateCatches: 0 },
  );
  for (const [name, own] of Object.entries(prefixes))
    for (const prefix of own) {
      const single = build({ records: [task("task-1", [gate(prefix + ": 3 blocking findings")])] });
      assert.deepEqual([layer(single, name).count, single.pyramid.summary.mechanicalCatches], [1, 1], prefix);
    }
});

test("passing events and events outside the range are not catches", () => {
  const { pyramid } = build({
    records: [task("task-1", [
      event("gate", "checks-passed", "test:unit (exit 1)"),
      event("verdict", "review-passed", "no scope split needed"),
      gate("tsc: 1 error", -1), gate("tsc: 1 error", 11),
      { at: at(1), cause: "verdict", to: "stopped", note: "retry-limit-reached", noteOriginal: "needs a scope split" },
    ])],
  });
  assert.deepEqual(
    [pyramid.summary.totalPreMergeCatches, pyramid.summary.designCatches, pyramid.summary.reviewCatches], [1, 1, 0],
  );
});

test("an empty range has no shift-left rate or shares", () => {
  const { pyramid } = build();
  assert.equal(pyramid.summary.shiftLeftPct, null);
  assert.deepEqual(pyramid.layers.map(({ count, sharePct }) => [count, sharePct]), Array(7).fill([0, null]));
});

test("evidence that was never recorded is reported as missing instead of zero", () => {
  const runs = [{ conclusion: "failure", headSha: "x", createdAt: at(1) }];
  const partial = build({ runs, availability: { regressions: false } });
  assert.deepEqual(partial.pyramid.summary.productionBreakdown, {
    recordedRegressions: null, postMergeCiFailures: 1, regressionsAvailable: false, githubRunsAvailable: true, githubRunsTruncated: false,
  });
  assert.equal(layer(partial, "production").count, 1);
  assert.equal(partial.normalization.comparable, false);

  const none = build({ runs: null, availability: { regressions: false, githubRuns: false } });
  assert.deepEqual(layer(none, "production"), {
    layer: "production", available: false, count: null, taskCount: 0, sharePct: null, taskIds: [],
  });
  assert.equal(none.pyramid.summary.productionLeaks, null);

  const tasks = build({ availability: { tasks: false } });
  assert.deepEqual([layer(tasks, "types").count, tasks.pyramid.summary.totalPreMergeCatches], [null, null]);
  assert.equal(tasks.normalization.denominatorTasks, null);

  const absent = build({ availability: { backtests: false, structuralFixes: false } });
  assert.deepEqual(absent.backtests, {
    status: "unavailable", windowRuns: 0, totalRuns: 0, passedRuns: 0, promotedRules: 0, totalSamples: 0,
    truePositives: 0, trueNegatives: 0, falsePositives: 0, falseNegatives: 0,
    falsePositiveRate: null, falseNegativeRate: null, items: [],
  });
  assert.deepEqual(absent.structuralFixes, {
    status: "unavailable", total: 0, inWindow: 0, verifiedHeld: 0, recurredAfterFix: 0, unverifiedCoverage: 0,
    recurrenceSources: { regressions: true, interventions: true, gitHistory: true },
    byLayer: { design: 0, types: 0, "static-rules": 0, "runtime-checks": 0, "formal-models": 0, review: 0 }, items: [],
  });

  const empty = build();
  assert.deepEqual([empty.backtests.status, empty.backtests.items], ["measured", []]);
  assert.deepEqual([empty.structuralFixes.status, empty.structuralFixes.items], ["measured", []]);
  assert.equal(empty.normalization.comparable, true);
});

test("detector error rates use only runs in the range while the rule inventory is durable", () => {
  const { backtests } = build({
    backtests: [
      backtest("old", -5, { promoted: true, falsePositives: 100 }),
      backtest("a", 1, { promoted: true, sampleCount: 10, truePositives: 3, falseNegatives: 1, trueNegatives: 5, falsePositives: 1 }),
      backtest("b", 2, { passed: false, sampleCount: 6, truePositives: 2, trueNegatives: 3, falsePositives: 1 }),
    ],
  });
  assert.deepEqual([backtests.falsePositiveRate, backtests.falseNegativeRate], [20, 16.7]);
  assert.deepEqual(
    [backtests.windowRuns, backtests.passedRuns, backtests.promotedRules, backtests.totalSamples], [2, 1, 1, 16],
  );
  assert.deepEqual([backtests.allTimeTotalRuns, backtests.allTimePromotedRules], [3, 2]);
  assert.deepEqual(backtests.items.map(({ id }) => id), ["b", "a"]);
  const positivesOnly = build({ backtests: [backtest("a", 1, { truePositives: 2 })] }).backtests;
  assert.deepEqual([positivesOnly.falsePositiveRate, positivesOnly.falseNegativeRate], [null, 0]);
});

test("a structural fix holds until its cause recurs strictly after it", () => {
  const evidence = {
    regressions: [{ id: "r", taskId: "task-1", detectedAt: at(5), causeId: "money.rounding" }],
    interventions: [{ id: "i", taskId: "task-2", startedAt: at(6), causeId: "money.rounding" }],
    gitCorrections: [
      correction("c1", 7, { invariant: "money.rounding" }),
      correction("c2", 7, { invariant: "tax.region" }),
      correction("c3", 7),
    ],
  };
  const fixesAt = (days, extra) => build({ ...evidence, structuralFixes: [fix("f", "money.rounding", days, extra)] }).structuralFixes;
  const recurred = fixesAt(4);
  assert.deepEqual([recurred.verifiedHeld, recurred.recurredAfterFix, recurred.byLayer.types], [0, 1, 1]);
  const [item] = recurred.items;
  assert.deepEqual([item.held, item.postFixOccurrences, item.postFixTaskIds], [false, 3, ["task-2", "task-1"]]);
  assert.equal(fixesAt(5).items[0].postFixOccurrences, 2);
  const held = fixesAt(7);
  assert.deepEqual([held.verifiedHeld, held.items[0].held, held.items[0].postFixOccurrences], [1, true, 0]);
  const before = fixesAt(-20);
  assert.deepEqual([before.total, before.inWindow, before.items[0].postFixOccurrences], [1, 0, 3]);
});

test("a fix older than truncated git history is unverified unless its cause is known to have recurred", () => {
  const auditAt = (days, { recurs = false, ...input } = {}) => {
    const { structuralFixes } = build({
      gitCoverage: { available: true, truncated: true, scannedCommits: 5000, oldestCommitAt: T0 + 3 * DAY },
      gitCorrections: recurs ? [correction("c1", 5, { invariant: "money.rounding" })] : [],
      structuralFixes: [fix("f", "money.rounding", days)], ...input,
    });
    const { verifiedHeld, recurredAfterFix, unverifiedCoverage, items } = structuralFixes;
    return [items[0].held, verifiedHeld, recurredAfterFix, unverifiedCoverage];
  };
  assert.deepEqual(auditAt(2), [null, 0, 0, 1]);
  assert.deepEqual(auditAt(2, { recurs: true }), [false, 0, 1, 0]);
  assert.deepEqual(auditAt(3), [null, 0, 0, 1]);
  assert.deepEqual(auditAt(4), [true, 1, 0, 0]);
  const complete = { available: true, truncated: false, scannedCommits: 9, oldestCommitAt: T0 + 3 * DAY };
  assert.deepEqual(auditAt(2, { gitCoverage: complete }), [true, 1, 0, 0]);
  const shallow = { ...complete, truncated: true, shallow: true };
  assert.deepEqual(auditAt(4, { gitCoverage: shallow }), [null, 0, 0, 1]);
  assert.deepEqual(auditAt(4, { gitCoverage: shallow, recurs: true }), [false, 0, 1, 0]);
});

test("a fix is verified only when some feed could have reported a recurrence", () => {
  const auditWith = (availability) => build({
    availability: { regressions: false, interventions: false, gitHistory: false, ...availability },
    structuralFixes: [fix("f", "money.rounding", 2)],
  }).structuralFixes;
  const none = auditWith({});
  assert.deepEqual([none.items[0].held, none.verifiedHeld, none.unverifiedCoverage], [null, 0, 1]);
  assert.deepEqual(none.recurrenceSources, { regressions: false, interventions: false, gitHistory: false });
  for (const source of ["regressions", "interventions", "gitHistory"]) {
    const audited = auditWith({ [source]: true });
    assert.deepEqual([audited.items[0].held, audited.recurrenceSources[source]], [true, true], source);
  }
});

test("malformed structural fixes and backtests are ignored", () => {
  const { backtests, structuralFixes, recurring } = build({
    regressions: [{ id: "r", taskId: "task-1", detectedAt: at(1), causeId: "money.rounding" }],
    structuralFixes: [
      fix("ok", "money.rounding", 2, { ruleId: "@team/no-console" }),
      fix("no-time", "money.rounding", 2, { recordedAt: undefined }),
      fix("bad-time", "money.rounding", 2, { recordedAt: "soon" }),
      fix("no-cause", undefined, 2), fix("number-cause", 5, 2), fix("prose-cause", "not an identifier", 2),
      fix("bad-layer", "money.rounding", 2, { layer: "production" }), fix(" ", "money.rounding", 2),
    ],
    backtests: [
      backtest("ok", 2, {
        ruleId: "@team/no-console", causeId: "money.rounding", promoted: true, sampleCount: 4, trueNegatives: 3, falsePositives: 1,
      }),
      backtest("string-count", 2, { sampleCount: "10" }),
      backtest("missing-count", 2, { falsePositives: undefined }),
      backtest("negative-count", 2, { truePositives: -1 }),
      backtest("fraction-count", 2, { trueNegatives: 0.5 }),
      backtest("no-time", 2, { recordedAt: undefined }),
      backtest("no-result", 2, { passed: undefined, causeId: "money.rounding", promoted: true }),
      backtest("blank-rule", 2, { ruleId: " " }),
      backtest("string-promoted", 2, { promoted: "false", causeId: "money.rounding" }),
    ],
  });
  assert.deepEqual([structuralFixes.total, structuralFixes.verifiedHeld, structuralFixes.unverifiedCoverage], [1, 1, 0]);
  assert.deepEqual(structuralFixes.items.map(({ id, ruleId }) => [id, ruleId]), [["ok", "@team/no-console"]]);
  assert.deepEqual(backtests.items.map(({ id }) => id), ["ok"]);
  assert.deepEqual(
    [backtests.windowRuns, backtests.allTimeTotalRuns, backtests.totalSamples, backtests.falsePositives, backtests.falsePositiveRate],
    [1, 1, 4, 1, 25],
  );
  assert.deepEqual([recurring[0].promotedRuleIds, recurring[0].fixedLayers], [["@team/no-console"], ["types"]]);
});

test("the commit that lands a structural fix is not a recurrence of its cause", () => {
  const landed = correction("abcdef123", 3, { invariant: "a.b", subject: "fix: round (#42)" });
  const heldWith = (extra) => build({
    gitCorrections: [landed], structuralFixes: [fix("f", "a.b", 2, extra)],
  }).structuralFixes.items[0].held;
  assert.equal(heldWith({ commitSha: "abcdef1" }), true);
  assert.equal(heldWith({ prNumber: 42 }), true);
  assert.equal(heldWith({ prNumber: 4 }), false);
  assert.equal(heldWith({}), false);
});

test("recurring causes unify evidence and git corrections and report detector coverage", () => {
  const { recurring } = build({
    records: [task("task-3", [], { landing: { prNumber: 7, mergeCommitSha: "other" } })],
    regressions: [
      { id: "r1", taskId: "task-1", prNumber: 5, detectedAt: at(1), causeId: "money.rounding", summary: "off by one" },
      { id: "r2", taskId: "task-1", detectedAt: at(1), causeId: "free text" },
    ],
    interventions: [
      { id: "i1", taskId: "task-2", startedAt: at(2), causeId: "money.rounding", reason: "manual fix" },
      { id: "i2", taskId: "task-2", startedAt: at(2) },
    ],
    gitCorrections: [
      correction("c1", 3, { invariant: "money.rounding", subject: "fix: round (#7)" }),
      correction("c2", 4), correction("c3", 5),
      correction("c4", 4, { source: "git-revert", subject: 'Revert "feat: x"' }),
      correction("c5", 6, { invariant: "queue.lifecycle" }),
      correction("c6", 11, { invariant: "later.case" }),
    ],
    backtests: [backtest("a", -30, { causeId: "money.rounding", promoted: true })],
    structuralFixes: [fix("f", "queue.lifecycle", 1, { layer: "formal-models" })],
  });
  assert.deepEqual(recurring.map(({ id, count }) => [id, count]), [
    ["money.rounding", 3], ["git/fix-without-invariant", 2],
    ["queue.lifecycle", 1], ["git/revert", 1], ["untagged/regression", 1],
  ]);
  assert.deepEqual(recurring[0], {
    id: "money.rounding", tagged: true, basis: "cause-id", count: 3,
    sources: { regressions: 1, interventions: 1, gitCorrections: 1 },
    recommendedLayer: "types", detectorStatus: "promoted",
    hasBacktest: true, promotedRuleIds: ["rule-a"], fixedLayers: [],
    taskIds: ["task-3", "task-2", "task-1"], refs: ["c1", "#5"], latestAt: at(3), latestSummary: "fix: round (#7)",
  });
  assert.deepEqual(recurring.slice(1).map(({ tagged, basis, detectorStatus }) => [tagged, basis, detectorStatus]), [
    [false, "git-subject", "open"], [true, "invariant", "fixed"], [false, "git-subject", "open"], [false, "cause-id", "open"],
  ]);
});

test("the recommended layer follows the cause and skips layers that already cover it", () => {
  const recommend = (causeId, layers = [], extra = {}) => build({
    regressions: [{ id: "r", taskId: "task-1", detectedAt: at(1), causeId }],
    structuralFixes: layers.map((name) => fix(name, causeId, 0, { layer: name })), ...extra,
  }).recurring[0];
  assert.equal(recommend("money.rounding").recommendedLayer, "static-rules");
  assert.equal(recommend("api.schema-drift").recommendedLayer, "types");
  assert.equal(recommend("queue.lock").recommendedLayer, "formal-models");
  assert.equal(recommend("ui.block-clock").recommendedLayer, "static-rules");
  assert.equal(recommend(undefined).recommendedLayer, "runtime-checks");
  assert.equal(recommend("money.rounding", ["static-rules", "types"]).recommendedLayer, "runtime-checks");
  assert.equal(recommend("money.rounding", ["static-rules"]).detectorStatus, "promoted");
  const passing = recommend("money.rounding", [], { backtests: [backtest("a", 1, { causeId: "money.rounding" })] });
  assert.equal(passing.detectorStatus, "backtested");
});

test("git history yields only corrections with stable invariant trailers", () => {
  const entry = (sha, subject, trailers = "") => [sha, "1700000000", subject, trailers, ""].join("\0");
  const log = [
    entry("a", "fix(ui): x", "Invariant: money.rounding\nFeature: billing\nRepro: npm test\nCo-Authored-By: someone <s@example.org>\n"),
    entry("b", 'Revert "feat: y"'),
    entry("c", "feat: z", "Invariant: ui.focus\n"),
    entry("d", "feat: prose", "Invariant: not an identifier\n"),
    entry("e", "fixture: rename"),
  ].join("");
  const committedAt = 1_700_000_000_000;
  const { gitCorrections, gitCoverage } = parseGitHistory(log, 5);
  assert.deepEqual(gitCorrections, [
    { sha: "a", committedAt, source: "git-fix", subject: "fix(ui): x", invariant: "money.rounding", feature: "billing", repro: "npm test" },
    { sha: "b", committedAt, source: "git-revert", subject: 'Revert "feat: y"' },
    { sha: "c", committedAt, source: "git-fix", subject: "feat: z", invariant: "ui.focus" },
  ]);
  assert.deepEqual(gitCoverage, {
    available: true, truncated: false, shallow: false, scannedCommits: 5, oldestCommitAt: committedAt,
  });
  const limited = parseGitHistory(log, 2);
  assert.deepEqual(limited.gitCorrections.map(({ sha }) => sha), ["a", "b"]);
  assert.deepEqual([limited.gitCoverage.truncated, limited.gitCoverage.scannedCommits], [true, 2]);
  const { gitCoverage: grafted } = parseGitHistory(log, 5, { shallow: true });
  assert.deepEqual([grafted.shallow, grafted.truncated, grafted.scannedCommits], [true, true, 5]);
  assert.deepEqual(parseGitHistory("", 5), {
    gitCorrections: [], gitCoverage: { available: false, truncated: false, shallow: false, scannedCommits: 0, oldestCommitAt: null },
  });
});

test("normalization states the unit, window, denominator and sources", () => {
  const { normalization } = build({
    records: [
      task("task-1"),
      task("task-2", [gate("tsc: x", 5)], { createdAt: at(-9), updatedAt: at(20), landing: { mergedAt: at(6) } }),
      task("task-3", [], { createdAt: at(-9), updatedAt: at(-8) }),
    ],
    availability: { backtests: false },
    gitCoverage: { available: true, truncated: true, scannedCommits: 5000, oldestCommitAt: T0 },
  });
  assert.deepEqual(normalization, {
    schemaVersion: 1, unit: "prevention-event", windowDays: 10, denominatorTasks: 2, mergedTasks: 1,
    layers: ["design", "types", "static-rules", "runtime-checks", "formal-models", "review", "production"],
    sources: { ...all, backtests: false },
    gitCoverage: { available: true, truncated: true, shallow: false, oldestCommitAt: T0 },
    githubRunsTruncated: false, comparable: true,
  });
});

async function serve(t, collect) {
  const server = dashboard(collect);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port + "/api/v2/evolution?days=7";
}

async function repository(t, cloneArgs) {
  const temporary = await mkdtemp(join(tmpdir(), "vega-evolution-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const cwd = join(temporary, "repo");
  const cache = join(temporary, "cache");
  await mkdir(cwd);
  const git = (args, input) => execFileSync("git", [
    "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd, input });
  git(cloneArgs ? ["clone", "--quiet", ...cloneArgs, "."] : ["init", "--quiet"]);
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).toString().trim();
  const key = createHash("sha256").update(resolve(common)).digest("hex").slice(0, 12);
  const evidence = join(cache, "repos", key, "evidence");
  await mkdir(evidence, { recursive: true });
  const collect = await collector(cwd, { ...process.env, SVEGA_CACHE_DIR: cache, VEGA_OFFLINE: "1", VEGA_TRANSLATE: "0" });
  return { cwd, evidence, git, collect };
}

function importCommits(git, count, start, messageOf) {
  const branch = git(["symbolic-ref", "HEAD"]).toString().trim();
  git(["fast-import", "--quiet"], Array.from({ length: count }, (_, index) => {
    const message = messageOf(index);
    return `commit ${branch}\ncommitter t <t@example.org> ${start + index} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n`;
  }).join(""));
}

test("GET /api/v2/evolution reads evidence and git history and revalidates when either changes", async (t) => {
  const { evidence, git, collect } = await repository(t);
  const recent = new Date(Date.now() - 60_000).toISOString();
  await writeFile(join(evidence, "work.json"), JSON.stringify({
    items: [{ id: "task-1", createdAt: recent, updatedAt: recent, history: [{ at: recent, cause: "gate", to: "in-progress", note: "tsc: 1 error" }] }],
  }));
  const url = await serve(t, collect);
  const stamp = await collect.liveStamp();

  const first = await fetch(url);
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(layer(body, "types").count, 1);
  assert.deepEqual([body.recurring, body.backtests.status, body.structuralFixes.status], [[], "unavailable", "unavailable"]);
  assert.equal(body.pyramid.summary.productionBreakdown.recordedRegressions, null);

  await writeFile(join(evidence, "backtests.json"), JSON.stringify({ version: 1, items: [] }));
  await writeFile(join(evidence, "structural-fixes.json"), JSON.stringify({
    version: 1, items: [fix("f", "money.rounding", 0, { recordedAt: recent })],
  }));
  assert.notEqual(await collect.liveStamp(), stamp);
  const second = await (await fetch(url)).json();
  assert.deepEqual(
    [second.backtests.status, second.structuralFixes.items[0].held, second.structuralFixes.unverifiedCoverage], ["measured", null, 1],
  );
  assert.equal(second.availability.gitHistory, false);

  git(["commit", "--quiet", "--allow-empty", "-m", "fix: round totals\n\nprivate body\n\nInvariant: money.rounding"]);
  const third = await fetch(url);
  const text = await third.text();
  const next = JSON.parse(text);
  assert.deepEqual(next.recurring.map(({ id, sources }) => [id, sources.gitCorrections]), [["money.rounding", 1]]);
  assert.equal(next.structuralFixes.items[0].held, false);
  assert.doesNotMatch(text, /private body/);
});

test("GET /api/v2/evolution finds a recurrence more than 200 commits ago", async (t) => {
  const { evidence, git, collect } = await repository(t);
  const start = Math.floor(Date.now() / 1000) - 3600;
  importCommits(git, 210, start, (index) => "fix: step " + index + (index ? "" : "\n\nInvariant: money.rounding"));
  await writeFile(join(evidence, "structural-fixes.json"), JSON.stringify({
    version: 1, items: [fix("f", "money.rounding", 0, { recordedAt: new Date((start - 60) * 1000).toISOString() })],
  }));
  const body = await (await fetch(await serve(t, collect))).json();
  assert.equal(body.recurring.reduce((sum, { sources }) => sum + sources.gitCorrections, 0), 210);
  assert.equal(body.structuralFixes.items[0].held, false);
  assert.deepEqual(body.normalization.gitCoverage, {
    available: true, truncated: false, shallow: false, oldestCommitAt: start * 1000,
  });
});

test("GET /api/v2/evolution reports git history beyond its scan limit as truncated", async (t) => {
  const { evidence, git, collect } = await repository(t);
  const start = Math.floor(Date.now() / 1000) - 7200;
  importCommits(git, 5001, start, (index) => "feat: step " + index + (index ? "" : "\n\nInvariant: money.rounding"));
  const fixAt = (id, seconds) => fix(id, "money.rounding", 0, { recordedAt: new Date(seconds * 1000).toISOString() });
  await writeFile(join(evidence, "structural-fixes.json"), JSON.stringify({
    version: 1, items: [fixAt("before", start - 60), fixAt("boundary", start + 1), fixAt("covered", start + 2)],
  }));
  const body = await (await fetch(await serve(t, collect))).json();
  assert.deepEqual(body.normalization.gitCoverage, {
    available: true, truncated: true, shallow: false, oldestCommitAt: (start + 1) * 1000,
  });
  assert.deepEqual(body.structuralFixes.items.map(({ id, held }) => [id, held]), [["covered", true], ["boundary", null], ["before", null]]);
});

test("GET /api/v2/evolution never verifies a fix from a shallow clone and refreshes once it is deepened", async (t) => {
  const origin = await repository(t);
  const start = Math.floor(Date.now() / 1000) - 3600;
  importCommits(origin.git, 3, start, (index) => "feat: step " + index + (index === 1 ? "\n\nInvariant: money.rounding" : ""));
  const { evidence, git, collect } = await repository(t, ["--depth", "1", pathToFileURL(origin.cwd).href]);
  await writeFile(join(evidence, "structural-fixes.json"), JSON.stringify({
    version: 1, items: [fix("f", "money.rounding", 0, { recordedAt: new Date(start * 1000).toISOString() })],
  }));
  const url = await serve(t, collect);
  const read = async () => {
    const { normalization, structuralFixes } = await (await fetch(url)).json();
    return [normalization.gitCoverage, structuralFixes.items[0].held, structuralFixes.unverifiedCoverage];
  };
  assert.deepEqual(await read(), [
    { available: true, truncated: true, shallow: true, oldestCommitAt: (start + 2) * 1000 }, null, 1,
  ]);
  const head = git(["rev-parse", "HEAD"]).toString();
  const stamp = await collect.liveStamp();
  git(["fetch", "--quiet", "--unshallow"]);
  assert.equal(git(["rev-parse", "HEAD"]).toString(), head);
  assert.notEqual(await collect.liveStamp(), stamp);
  assert.deepEqual(await read(), [
    { available: true, truncated: false, shallow: false, oldestCommitAt: start * 1000 }, false, 0,
  ]);
});

test("GET /api/v2/evolution answers a collector without evolution data and supports ETag revalidation", async (t) => {
  const collect = async () => ({});
  collect.v2 = async () => ({
    stamp: "s", repo: "r", syncedAt: null, warnings: [],
    load: async () => ({ rows: [], records: [], samples: [], prs: [], runs: null }),
  });
  const url = (await serve(t, collect)).replace("days=7", "from=" + range.from + "&to=" + range.to);
  const first = await fetch(url);
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.normalization.windowDays, 10);
  assert.deepEqual([layer(body, "production").count, body.backtests.status], [null, "unavailable"]);
  const cached = await fetch(url, { headers: { "if-none-match": first.headers.get("etag") } });
  assert.equal(cached.status, 304);
});
