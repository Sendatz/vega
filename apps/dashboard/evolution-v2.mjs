import { round1 } from "./stats.mjs";

const DAY = 86_400_000;
const MAX_TASK_IDS = 100;
const MAX_CAUSES = 25;
const MAX_REFS = 10;
const MAX_BACKTESTS = 20;
const MAX_FIXES = 25;
const MECHANICAL = ["types", "static-rules", "runtime-checks", "formal-models"];
const PRE_MERGE = ["design", ...MECHANICAL, "review"];
const LAYERS = [...PRE_MERGE, "production"];
const BACKTEST_COUNTS = ["truePositives", "trueNegatives", "falsePositives", "falseNegatives", "sampleCount"];

const stableCause = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const revertSubject = /^Revert ".+"/i;
const fixSubject = /^(?:fix|bugfix|hotfix)\b/i;
const trailerLine = /^(Invariant|Feature|Repro):[ \t]*(.*?)[ \t]*$/i;
const subjectPr = /\(#(\d+)\)\s*$/;
const scopeSplit = /\bscope[- ]split\b|--scope-decision\s+split/i;
const notRun = /\(execution not-run\)/i;
const worktreeChanged = /^The worktree changed during the gate\.?$/i;
const nothingExercised = /^Nothing exercised this change\./i;
const trustRefused =
  /\b(?:svega trust (?:approve|add-source)|requires? (?:repository trust|trust approval)|repository-defined commands require approval|repository trust approval is required|not approved by repository trust)\b/i;
const gateClaim = /^repeat gate started\.?$/i;
const gatePatterns = {
  types: /^(?:tsc|typecheck|vue-tsc|pyright|mypy|sorbet):|\bTS\d{3,5}\b/i,
  "static-rules": /^(?:policy|depcruise|dependency-cruiser|pattern|suppression|custom|eslint|lint|guard|audit-architecture|architecture|js-syntax|biome|oxlint|ruff|clippy|golangci-lint|rubocop|terraform|tflint|dart-analyze|flutter|flutter-analyze):/i,
  "runtime-checks": /^(?:test|repro|verify|contract|playwright)(?::|\b)|^(?:jest|vitest|node-test|generic-test|test-budget|pytest|cargo-test|go-test|flutter-test):|\b(?:AssertionError|ERR_ASSERTION|BUDGET EXCEEDED)\b/i,
  "formal-models": /^(?:model|check-model|formal):|\b(?:quint|apalache)\b/i,
};
const typeCause = /(?:^|[^a-z])(?:typ(?:es?|ed|ing)|schemas?)(?![a-z])/i;
const stateCause = /(?:^|[^a-z])(?:lifecycles?|states?|(?:dead)?lock(?:s|ed|ing)?)(?![a-z])/i;

const distinct = (values) => [...new Set(values.filter((value) => value !== null && value !== undefined))];
const total = (items, field) => items.reduce((sum, item) => sum + item[field], 0);
const percent = (part, whole) => (whole > 0 ? round1((part / whole) * 100) : null);
const newestFirst = (items) => [...items].sort((a, b) => b.at - a.at);
const prOf = (item) => item.landing?.prNumber ?? item.prNumber ?? item.pr ?? null;
const isStableId = (value) => typeof value === "string" && stableCause.test(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const isTime = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isStructuralFix = (fix) =>
  isText(fix?.id) && isStableId(fix.causeId) && PRE_MERGE.includes(fix.layer) && isTime(fix.recordedAt);
const isBacktest = (row) =>
  isText(row?.ruleId) && isTime(row.recordedAt) && typeof row.passed === "boolean" &&
  typeof row.promoted === "boolean" &&
  BACKTEST_COUNTS.every((field) => isCount(row[field]));
const sentBack = (event) => event.to === "in-progress" || event.to === "stopped";
const isScopeSplit = (event) => sentBack(event) && (event.scopeDecision?.decision === "split" ||
  [event.note, event.noteOriginal].some((note) => scopeSplit.test(note ?? "")));
const isGateClaim = (event) => event.cause === "gate" && gateClaim.test(String(event.note ?? "").trim());
const isBaseResult = (event) => event.cause === "repro" &&
  (event.to === "base-result-recorded" || (event.to === "created" && event.note === "pass"));

export function parseGitHistory(log, maxCommits, { shallow = false } = {}) {
  const fields = log.split("\0");
  const commits = [];
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [sha, seconds, subject, trailers] = fields.slice(index, index + 4);
    commits.push({ sha, committedAt: Number(seconds) * 1000, subject, trailers });
  }
  const scanned = commits.slice(0, maxCommits);
  return {
    gitCorrections: correctionsIn(scanned),
    gitCoverage: {
      available: scanned.length > 0,
      truncated: Boolean(shallow) || commits.length > maxCommits,
      shallow: Boolean(shallow),
      scannedCommits: scanned.length,
      oldestCommitAt: scanned.at(-1)?.committedAt ?? null,
    },
  };
}

function correctionsIn(commits) {
  const corrections = [];
  for (const { sha, committedAt, subject, trailers } of commits) {
    const found = {};
    for (const line of trailers.split("\n")) {
      const [, name, value] = trailerLine.exec(line) ?? [];
      const key = name?.toLowerCase();
      if (value && !found[key] && (key !== "invariant" || stableCause.test(value))) found[key] = value;
    }
    const reverted = revertSubject.test(subject);
    if (reverted || fixSubject.test(subject) || found.invariant)
      corrections.push({
        sha, committedAt, source: reverted ? "git-revert" : "git-fix", subject, ...found,
      });
  }
  return corrections;
}

function readGate(note) {
  const clauses = String(note ?? "").split(/;\s*/).map((clause) => clause.trim()).filter(Boolean);
  const checks = clauses.filter((clause) =>
    ![worktreeChanged, nothingExercised, trustRefused].some((abort) => abort.test(clause)));
  const executed = checks.filter((clause) => !notRun.test(clause));
  const layers = MECHANICAL.filter((layer) => executed.some((clause) => gatePatterns[layer].test(clause)));
  return { layers, operational: checks.length < clauses.length, unclassified: !layers.length && executed.length > 0 };
}

function preMergeCatches(records, within) {
  const catches = [];
  const designs = new Map();
  const reproVerified = new Set();
  const gates = [];
  for (const item of records) {
    const catchDesign = (at) => designs.set(JSON.stringify([item.id, at]), { layer: "design", taskId: item.id, at });
    const stoppedAt = Date.parse(item.stop?.at ?? item.updatedAt);
    if (item.stop?.reason === "cannot-reproduce" && within(stoppedAt)) catchDesign(stoppedAt);
    for (const event of item.history ?? []) {
      const at = Date.parse(event.at);
      if (!within(at) || isGateClaim(event)) continue;
      const split = isScopeSplit(event);
      if (split || (event.cause === "repro" && event.to === "stopped")) catchDesign(at);
      if (isBaseResult(event)) reproVerified.add(item.id);
      if (event.cause === "verdict" && sentBack(event) && !split) catches.push({ layer: "review", taskId: item.id, at });
      if (event.cause !== "gate" || !sentBack(event)) continue;
      const gate = readGate(event.note);
      gates.push(gate);
      for (const layer of gate.layers) catches.push({ layer, taskId: item.id, at });
    }
  }
  return { catches: [...designs.values(), ...catches], reproVerified, gates };
}

function productionLeaks({ records, regressions, runs, availability, within }) {
  const taskByCommit = new Map(records.map((item) => [item.landing?.mergeCommitSha, item.id]));
  const leak = (taskId, at) => ({ layer: "production", taskId, at });
  const recorded = availability.regressions
    ? regressions.map((row) => leak(row.taskId, Date.parse(row.detectedAt))).filter(({ at }) => within(at))
    : null;
  const failed = availability.githubRuns
    ? (runs ?? []).filter((run) => run.conclusion === "failure")
      .map((run) => leak(run.headSha ? taskByCommit.get(run.headSha) : null, Date.parse(run.createdAt)))
      .filter(({ at }) => within(at))
    : null;
  return { recorded, failed };
}

function buildPyramid({ records, regressions, runs, availability, within }) {
  const { catches, reproVerified, gates } = preMergeCatches(records, within);
  const { recorded, failed } = productionLeaks({ records, regressions, runs, availability, within });
  const events = Map.groupBy([...catches, ...(recorded ?? []), ...(failed ?? [])], ({ layer }) => layer);
  const tasksKnown = Boolean(availability.tasks);
  const isAvailable = (layer) => (layer === "production" ? recorded !== null || failed !== null : tasksKnown);
  const countOf = (layer) => (isAvailable(layer) ? (events.get(layer) ?? []).length : null);
  const sumOf = (layers) => layers.reduce((sum, layer) => sum + countOf(layer), 0);
  const allCatches = sumOf(LAYERS);
  const layers = LAYERS.map((layer) => {
    const available = isAvailable(layer);
    const taskIds = available ? distinct(newestFirst(events.get(layer) ?? []).map(({ taskId }) => taskId)) : [];
    const count = countOf(layer);
    return {
      layer, available, count,
      taskCount: taskIds.length,
      sharePct: count === null ? null : percent(count, allCatches),
      taskIds: taskIds.slice(0, MAX_TASK_IDS),
    };
  });
  const known = (value) => (tasksKnown ? value : null);
  const totalPreMergeCatches = sumOf(PRE_MERGE);
  return {
    layers,
    summary: {
      totalPreMergeCatches: known(totalPreMergeCatches),
      mechanicalCatches: known(sumOf(MECHANICAL)),
      reviewCatches: countOf("review"),
      designCatches: countOf("design"),
      shiftLeftPct: percent(sumOf(["design", ...MECHANICAL]), totalPreMergeCatches),
      reproVerifiedTasks: known(reproVerified.size),
      failedGateRuns: known(gates.length),
      operationalAborts: known(gates.filter(({ operational }) => operational).length),
      unclassifiedGateCatches: known(gates.filter(({ unclassified }) => unclassified).length),
      productionLeaks: countOf("production"),
      productionBreakdown: {
        recordedRegressions: recorded?.length ?? null,
        postMergeCiFailures: failed?.length ?? null,
        regressionsAvailable: recorded !== null,
        githubRunsAvailable: failed !== null,
        githubRunsTruncated: Boolean(availability.githubRunsTruncated),
      },
    },
  };
}

function gitOccurrence(row, records) {
  const pr = Number(subjectPr.exec(row.subject)?.[1] ?? NaN);
  const task = records.find((item) => item.landing?.mergeCommitSha === row.sha || prOf(item) === pr);
  return {
    source: "gitCorrections",
    causeId: row.invariant ?? (row.source === "git-revert" ? "git/revert" : "git/fix-without-invariant"),
    tagged: Boolean(row.invariant),
    basis: row.invariant ? "invariant" : "git-subject",
    at: row.committedAt, taskId: task?.id, refs: [row.sha], summary: row.subject, sha: row.sha, pr,
  };
}

function causeOccurrences({ records, regressions, interventions, gitCorrections }) {
  const isTagged = (row) => stableCause.test(row.causeId ?? "");
  const prRef = (number) => (number ? "#" + number : null);
  return [
    ...regressions.map((row) => ({
      source: "regressions", causeId: isTagged(row) ? row.causeId : "untagged/regression",
      tagged: isTagged(row), basis: "cause-id", at: Date.parse(row.detectedAt), taskId: row.taskId,
      refs: [row.revertSha, prRef(row.prNumber), prRef(row.fixPrNumber)], summary: row.summary,
    })),
    ...interventions.filter(isTagged).map((row) => ({
      source: "interventions", causeId: row.causeId, tagged: true, basis: "cause-id",
      at: Date.parse(row.startedAt), taskId: row.taskId, refs: [], summary: row.reason,
    })),
    ...gitCorrections.map((row) => gitOccurrence(row, records)),
  ];
}

function recommendLayer({ id, tagged, regressions, covered }) {
  const preferred = typeCause.test(id) ? "types"
    : stateCause.test(id) ? "formal-models"
      : regressions > 0 && !tagged ? "runtime-checks" : "static-rules";
  return [preferred, ...MECHANICAL, "design", "review"].find((layer) => !covered.has(layer)) ?? preferred;
}

function recurringCauses({ occurrences, backtests, structuralFixes, within }) {
  const windowed = occurrences.filter(({ at }) => within(at));
  return [...Map.groupBy(windowed, ({ causeId }) => causeId)].map(([id, group]) => {
    const own = newestFirst(group);
    const [latest] = own;
    const count = (source) => own.filter((entry) => entry.source === source).length;
    const sources = {
      regressions: count("regressions"), interventions: count("interventions"), gitCorrections: count("gitCorrections"),
    };
    const tested = backtests.filter(({ causeId }) => causeId === id);
    const promotedRuleIds = distinct(tested.filter(({ promoted }) => promoted === true).map(({ ruleId }) => ruleId));
    const fixedLayers = distinct(structuralFixes.filter(({ causeId }) => causeId === id).map(({ layer }) => layer));
    const promoted = promotedRuleIds.length > 0 || fixedLayers.includes("static-rules");
    const tagged = own.some((entry) => entry.tagged);
    return {
      id, tagged,
      basis: ["cause-id", "invariant", "git-subject"].find((basis) => own.some((entry) => entry.basis === basis)),
      count: own.length,
      sources,
      recommendedLayer: recommendLayer({
        id, tagged, regressions: sources.regressions,
        covered: new Set(promoted ? [...fixedLayers, "static-rules"] : fixedLayers),
      }),
      detectorStatus: promoted ? "promoted"
        : tested.some(({ passed }) => passed) ? "backtested"
          : fixedLayers.length ? "fixed" : "open",
      hasBacktest: tested.length > 0,
      promotedRuleIds,
      fixedLayers,
      taskIds: distinct(own.map(({ taskId }) => taskId)),
      refs: distinct(own.flatMap(({ refs }) => refs)).slice(0, MAX_REFS),
      latestAt: new Date(latest.at).toISOString(),
      latestSummary: latest.summary ?? null,
    };
  }).sort((a, b) => b.count - a.count || Date.parse(b.latestAt) - Date.parse(a.latestAt)).slice(0, MAX_CAUSES);
}

function backtestSummary({ backtests, available, within }) {
  const own = available ? backtests.filter((row) => within(Date.parse(row.recordedAt))) : [];
  const promotedRules = (rows) => new Set(rows.filter(({ promoted }) => promoted === true).map(({ ruleId }) => ruleId)).size;
  const [truePositives, trueNegatives, falsePositives, falseNegatives, totalSamples] =
    BACKTEST_COUNTS.map((field) => total(own, field));
  return {
    status: available ? "measured" : "unavailable",
    windowRuns: own.length,
    totalRuns: own.length,
    passedRuns: own.filter(({ passed }) => passed).length,
    promotedRules: promotedRules(own),
    ...(available ? { allTimeTotalRuns: backtests.length, allTimePromotedRules: promotedRules(backtests) } : {}),
    totalSamples, truePositives, trueNegatives, falsePositives, falseNegatives,
    falsePositiveRate: percent(falsePositives, trueNegatives + falsePositives),
    falseNegativeRate: percent(falseNegatives, truePositives + falseNegatives),
    items: [...own].sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt)).slice(0, MAX_BACKTESTS),
  };
}

const landsFix = (entry, fix) => entry.source === "gitCorrections" &&
  ((fix.commitSha && entry.sha.startsWith(fix.commitSha)) || entry.pr === fix.prNumber);

function recurrenceCoverage(availability, gitCoverage) {
  const recurrenceSources = Object.fromEntries(
    ["regressions", "interventions", "gitHistory"].map((name) => [name, Boolean(availability[name])]),
  );
  const anySource = Object.values(recurrenceSources).some(Boolean);
  const gitStart = recurrenceSources.gitHistory && gitCoverage?.truncated && Number.isFinite(gitCoverage.oldestCommitAt)
    ? gitCoverage.oldestCommitAt : -Infinity;
  return { recurrenceSources, covers: (fixedAt) => anySource && !gitCoverage?.shallow && fixedAt > gitStart };
}

function structuralFixSummary({ structuralFixes, occurrences, availability, gitCoverage, within }) {
  const available = Boolean(availability.structuralFixes);
  const { recurrenceSources, covers } = recurrenceCoverage(availability, gitCoverage);
  const fixes = (available ? structuralFixes : []).map((fix) => {
    const fixedAt = Date.parse(fix.recordedAt);
    const later = occurrences.filter((entry) =>
      entry.tagged && entry.causeId === fix.causeId && entry.at > fixedAt && !landsFix(entry, fix));
    return {
      ...fix,
      held: later.length ? false : covers(fixedAt) ? true : null,
      postFixOccurrences: later.length,
      postFixTaskIds: distinct(newestFirst(later).map(({ taskId }) => taskId)),
    };
  });
  const countHeld = (value) => fixes.filter(({ held }) => held === value).length;
  return {
    status: available ? "measured" : "unavailable",
    total: fixes.length,
    inWindow: fixes.filter(({ recordedAt }) => within(Date.parse(recordedAt))).length,
    verifiedHeld: countHeld(true),
    recurredAfterFix: countHeld(false),
    unverifiedCoverage: countHeld(null),
    recurrenceSources,
    byLayer: Object.fromEntries(PRE_MERGE.map((name) => [name, fixes.filter(({ layer }) => layer === name).length])),
    items: fixes.sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt)).slice(0, MAX_FIXES),
  };
}

function normalizationOf({ records, availability, gitCoverage, from, to, within }) {
  const tasksIn = (times) => (availability.tasks
    ? new Set(records.filter((item) => times(item).some((time) => within(Date.parse(time)))).map(({ id }) => id)).size
    : null);
  return {
    schemaVersion: 1,
    unit: "prevention-event",
    windowDays: round1((to - from) / DAY),
    denominatorTasks: tasksIn((item) =>
      [item.createdAt, item.updatedAt, item.landing?.mergedAt, ...(item.history ?? []).map(({ at }) => at)]),
    mergedTasks: tasksIn((item) => [item.landing?.mergedAt]),
    layers: LAYERS,
    sources: Object.fromEntries(
      ["tasks", "reviews", "interventions", "regressions", "backtests", "structuralFixes", "githubRuns", "gitHistory"]
        .map((name) => [name, Boolean(availability[name])]),
    ),
    gitCoverage: {
      available: Boolean(availability.gitHistory),
      truncated: Boolean(gitCoverage?.truncated),
      shallow: Boolean(gitCoverage?.shallow),
      oldestCommitAt: gitCoverage?.oldestCommitAt ?? null,
    },
    githubRunsTruncated: Boolean(availability.githubRunsTruncated),
    comparable: Boolean(
      availability.tasks && availability.reviews && availability.regressions && !availability.githubRunsTruncated,
    ),
  };
}

export function buildEvolution({
  records = [], runs = [], interventions = [], regressions = [], backtests: backtestRows = [],
  structuralFixes: fixRows = [], gitCorrections = [], gitCoverage, availability, from, to,
}) {
  const backtests = backtestRows.filter(isBacktest);
  const structuralFixes = fixRows.filter(isStructuralFix);
  const within = (time) => time >= from && time <= to;
  const occurrences = causeOccurrences({ records, regressions, interventions, gitCorrections });
  return {
    range: { from, to },
    availability,
    pyramid: buildPyramid({ records, regressions, runs, availability, within }),
    recurring: recurringCauses({ occurrences, backtests, structuralFixes, within }),
    backtests: backtestSummary({ backtests, available: Boolean(availability.backtests), within }),
    structuralFixes: structuralFixSummary({ structuralFixes, occurrences, availability, gitCoverage, within }),
    normalization: normalizationOf({ records, availability, gitCoverage, from, to, within }),
  };
}
