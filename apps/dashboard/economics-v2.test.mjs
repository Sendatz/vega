import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildEconomics } from "./economics-v2.mjs";
import { collector, dashboard } from "./server.mjs";

const DAY = 86_400_000;
const T0 = Date.parse("2026-11-01T00:00:00Z");
const at = (days) => new Date(T0 + days * DAY).toISOString();
const range = { from: T0, to: T0 + 40 * DAY, observedNow: T0 + 40 * DAY };
const all = { samples: true, executions: true, interventions: true, regressions: true };
const build = (input = {}) => buildEconomics({ availability: all, ...range, ...input });
const sample = (task, attempt, passed, extra = {}) =>
  ({ runId: task, jobId: task, attempt, model: "m", passed, timestamp: at(1), ...extra });
const execution = (task, attempt, charge, phase = "implementation") =>
  ({ runId: task, jobId: task, attempt, phase, executionId: phase, charge, model: { observed: "m", harness: "codex" } });
const merged = (id, days, extra = {}) =>
  ({ id, kind: "change", createdAt: at(0), landing: { mergedAt: at(days), prNumber: Number(id.slice(5)) }, ...extra });

test("failed retries are charged to the outcome and split by bug and change cohorts", () => {
  const result = build({
    records: [{ id: "task-1", kind: "bug" }, { id: "task-2", kind: "change" }],
    samples: [
      sample("task-1", 1, false, { costUsd: 9 }),
      sample("task-1", 2, true, { costUsd: 2 }),
      sample("task-2", 1, true, { costUsd: 4 }),
      sample("task-2", 1, true, { costUsd: 4 }),
    ],
    executions: [
      execution("task-1", 1, { kind: "measured", usd: 0.5 }),
      execution("task-1", 1, { kind: "estimated", usd: 0.5 }, "review"),
    ],
  });
  const [model] = result.models;
  assert.equal(model.harness, "codex");
  assert.deepEqual(
    [model.attempts, model.passedAttempts, model.failedRetries, model.successfulOutcomes, model.costedAttempts],
    [3, 2, 1, 2, 3],
  );
  assert.deepEqual([model.totalUsd, model.failedUsd, model.costPerSuccessUsd], [7, 1, 3.5]);
  assert.equal(model.cohorts.bug.costPerSuccessUsd, 3);
  assert.equal(model.cohorts.change.costPerSuccessUsd, 4);
});

test("a missing charge or cost leaves totals unknown instead of zero", () => {
  const [model] = build({
    samples: [sample("task-1", 1, false, { costUsd: 3 }), sample("task-1", 2, true)],
    executions: [execution("task-1", 1, { kind: "missing", reason: "no usage" })],
  }).models;
  assert.deepEqual(
    [model.costedAttempts, model.completeCostCoverage, model.totalUsd, model.failedUsd, model.costPerSuccessUsd],
    [0, false, null, null, null],
  );
});

test("a recorded cost is added to spend outside implementation and never to implementation spend", () => {
  const verification = execution("task-1", 1, { kind: "measured", usd: 0.1 }, "verification");
  const implementation = execution("task-1", 1, { kind: "measured", usd: 1.5 });
  const charged = (extra, ...executions) =>
    coverage(build({ samples: [sample("task-1", 1, true, extra)], executions }).models);
  assert.deepEqual(charged({ costUsd: 2 }, verification), { m: [1, true, 2.1, 2.1] });
  assert.deepEqual(charged({ costUsd: 2 }, implementation, verification), { m: [1, true, 1.6, 1.6] });
});

test("spend outside implementation without a recorded cost leaves totals unknown", () => {
  for (const phase of ["verification", "review", "ci"]) {
    const { models } = build({
      samples: [sample("task-1", 1, true)],
      executions: [execution("task-1", 1, { kind: "measured", usd: 0.1 }, phase)],
    });
    assert.deepEqual(coverage(models), { m: [1, false, null, null] });
    assert.equal(models[0].costedAttempts, 0);
  }
});

test("an execution-only retry is charged as a failed attempt of the successful outcome", () => {
  const [model] = build({
    samples: [sample("task-1", 2, true, { costUsd: 1 })],
    executions: [execution("task-1", 1, { kind: "measured", usd: 9 })],
  }).models;
  assert.deepEqual(
    [model.attempts, model.failedRetries, model.totalUsd, model.failedUsd, model.costPerSuccessUsd, model.completeCostCoverage],
    [2, 1, 10, 9, 10, true],
  );
});

test("a stopped task's execution charge is dated by its task record", () => {
  const stopped = [execution("task-2", 1, { kind: "measured", usd: 90 })];
  const [model] = build({
    records: [{ id: "task-2", kind: "bug", createdAt: at(-9), updatedAt: at(3) }],
    samples: [sample("task-1", 1, true, { costUsd: 1 })],
    executions: stopped,
  }).models;
  assert.deepEqual(
    [model.attempts, model.failedRetries, model.totalUsd, model.failedUsd, model.cohorts.bug.attempts],
    [2, 1, 91, 90, 1],
  );
  assert.deepEqual(build({ records: [{ id: "task-2", createdAt: at(-9) }], executions: stopped }).models, []);
});

test("an undatable execution charge makes the model's totals unknown", () => {
  const orphan = [execution("run-x", 1, { kind: "measured", usd: 5 })];
  const [model] = build({ samples: [sample("task-1", 1, true, { costUsd: 1 })], executions: orphan }).models;
  assert.deepEqual(
    [model.attempts, model.completeCostCoverage, model.totalUsd, model.failedUsd, model.costPerSuccessUsd],
    [1, false, null, null, null],
  );
  const [alone] = build({ executions: orphan }).models;
  assert.deepEqual([alone.model, alone.attempts, alone.completeCostCoverage, alone.totalUsd], ["m", 0, false, null]);
});

const phased = (task, phase, usd, model) => ({ ...execution(task, 1, { kind: "measured", usd }, phase), model });
const observed = (model, harness = "codex") => ({ observed: model, harness });
const unreported = { missing: "unrecorded" };
const stoppedTask = (model) => ({ id: "task-2", kind: "bug", model, createdAt: at(0), updatedAt: at(3) });
const success = (task, model) => sample(task, 1, true, { model, costUsd: 1 });
const coverage = (models) => Object.fromEntries(models.map((row) =>
  [row.model, [row.attempts, row.completeCostCoverage, row.totalUsd, row.costPerSuccessUsd]]));

test("a stopped task's review and verification spend is charged to its implementation model", () => {
  for (const phase of ["review", "verification"]) {
    const { models } = build({
      records: [stoppedTask("モデル未記録")],
      samples: [success("task-1", "m-c")],
      executions: [
        phased("task-2", phase, 5, observed("m-reviewer", "claude")),
        phased("task-2", "implementation", 70, observed("m-c")),
      ],
    });
    assert.deepEqual(coverage(models), { "m-c": [2, true, 76, 76] });
    assert.deepEqual([models[0].failedUsd, models[0].harness], [75, "codex"]);
  }
});

test("a stopped task's unreported execution model falls back to the task's implementer", () => {
  const charged = (...executions) => coverage(build({
    records: [stoppedTask("m-c")], samples: [success("task-1", "m-c")], executions,
  }).models);
  const implementation = phased("task-2", "implementation", 50, unreported);
  assert.deepEqual(charged(implementation), { "m-c": [2, true, 51, 51] });
  assert.deepEqual(
    charged(implementation, phased("task-2", "verification", 5, observed("m-verifier", "claude"))),
    { "m-c": [2, true, 56, 56] },
  );
});

test("a sibling verdict names the implementer before the task record or a verifier does", () => {
  const { models } = build({
    records: [stoppedTask("m-task")],
    samples: [sample("task-2", 2, true, { model: "m-c", costUsd: 1 })],
    executions: [phased("task-2", "verification", 5, observed("m-verifier"))],
  });
  assert.deepEqual(coverage(models), { "m-c": [2, false, null, null] });
});

test("a verdict without a model resolves its implementer like an execution-only attempt", () => {
  const { models } = build({
    records: [stoppedTask("m-task")],
    samples: [sample("task-2", 1, true, { model: "モデル未記録" })],
    executions: [
      phased("task-2", "review", 5, observed("m-reviewer", "claude")),
      phased("task-2", "implementation", 70, observed("m-c")),
    ],
  });
  assert.deepEqual(coverage(models), { "m-c": [1, true, 75, 75] });
  assert.equal(models[0].harness, "codex");
});

test("spend split between candidate models leaves each candidate's totals unknown", () => {
  const candidates = (phases, task) => coverage(build({
    records: [stoppedTask(task)],
    samples: [success("task-1", "m-1"), success("task-3", "m-2"), success("task-4", "m-3")],
    executions: phases.map((phase, index) => ({
      ...phased("task-2", phase, 10, observed("m-" + (index + 1))), executionId: "e" + index,
    })),
  }).models);
  const unknown = {
    "m-1": [1, false, null, null], "m-2": [1, false, null, null], "m-3": [1, true, 1, 1],
    "モデル未記録": [1, true, 20, null],
  };
  assert.deepEqual(candidates(["implementation", "implementation"], "m-3"), unknown);
  assert.deepEqual(candidates(["review", "verification"], undefined), {
    "m-1": [1, true, 1, 1], "m-2": [1, true, 1, 1], "m-3": [1, true, 1, 1],
    "モデル未記録": [1, false, null, null],
  });
});

test("a verifier's model is never charged for an implementation without a recorded model", () => {
  for (const phase of ["verification", "review", "ci"]) {
    const { models } = build({
      records: [stoppedTask(undefined)],
      samples: [sample("task-1", 1, true, { model: "m-B", costUsd: 4 })],
      executions: [
        phased("task-2", "implementation", 50, unreported),
        phased("task-2", phase, 3, observed("m-B", "claude")),
      ],
    });
    assert.deepEqual(coverage(models), { "m-B": [1, true, 4, 4], "モデル未記録": [1, true, 53, null] });
    assert.deepEqual(models.map(({ harness }) => harness), [null, null]);
  }
});

test("a verifier's harness is never reported as the implementer's harness", () => {
  for (const phase of ["verification", "review", "ci"]) {
    for (const harness of ["codex", undefined]) {
      const { models } = build({
        records: [{ ...stoppedTask("m-C"), harness }],
        executions: [
          phased("task-2", "implementation", 50, unreported),
          phased("task-2", phase, 3, observed("m-B", "claude")),
        ],
      });
      assert.deepEqual(coverage(models), { "m-C": [1, true, 53, null] });
      assert.equal(models[0].harness, harness ?? null);
    }
  }
});

test("undatable spend leaves only its implementer models with unknown totals", () => {
  const { models } = build({
    samples: [success("task-1", "m-c"), success("task-3", "m-reviewer"), success("task-4", "m-other")],
    executions: [
      phased("run-x", "implementation", 70, observed("m-c")),
      phased("run-x", "review", 5, observed("m-reviewer")),
    ],
  });
  assert.deepEqual(coverage(models), {
    "m-c": [1, false, null, null], "m-reviewer": [1, true, 1, 1], "m-other": [1, true, 1, 1],
  });
});

test("a 30 day preset measures tasks whose observation window matured inside it", () => {
  const records = [merged("task-1", 55), merged("task-2", 30), merged("task-3", 90)];
  const { window30d } = build({
    records, from: T0 + 70 * DAY, to: T0 + 100 * DAY, observedNow: T0 + 100 * DAY,
    regressions: [{ id: "r", taskId: "task-1", detectedAt: at(60) }],
  }).regressions;
  assert.deepEqual(
    [window30d.status, window30d.matureTasks, window30d.immatureTasks, window30d.rate],
    ["measured", 1, 1, 100],
  );
});

test("samples outside the range are ignored and models sort by attempts then name", () => {
  const models = build({
    samples: [
      sample("task-1", 1, true, { model: "b" }),
      sample("task-2", 1, true, { model: "a" }),
      sample("task-3", 1, true, { model: "c" }),
      sample("task-3", 2, true, { model: "c" }),
      sample("task-4", 1, true, { model: "z", timestamp: at(41) }),
      sample("task-5", 1, true, { model: " " }),
    ],
  }).models;
  assert.deepEqual(models.map(({ model }) => model), ["c", "a", "b", "モデル未記録"]);
});

test("absent intervention evidence is unavailable while present evidence is measured", () => {
  const records = [{ id: "task-1" }, { id: "task-2" }];
  const rows = [{ id: "task-1" }, { id: "task-2" }, { id: "pr-9" }];
  const unavailable = build({ records, rows, availability: { ...all, interventions: false } }).interventions;
  assert.deepEqual(
    [unavailable.status, unavailable.totalTasks, unavailable.intervenedTasks, unavailable.totalMinutes],
    ["unavailable", 2, null, null],
  );
  const row = (id, started, extra) => ({ id, taskId: "task-1", operator: "op", startedAt: at(started), ...extra });
  const measured = build({
    records, rows,
    interventions: [
      row("i1", 1, { durationMs: 600_000 }),
      row("i2", 2, { endedAt: new Date(T0 + 2 * DAY + 1_200_000).toISOString() }),
      row("i3", 3),
      row("old", -5, { durationMs: 60_000 }),
    ],
  }).interventions;
  assert.deepEqual(
    [measured.intervenedTasks, measured.interventionRate, measured.closedCount, measured.openCount],
    [1, 50, 2, 1],
  );
  assert.deepEqual([measured.totalMinutes, measured.p50Minutes], [30, 15]);
  assert.deepEqual(measured.recent.map(({ id }) => id), ["i3", "i2", "i1"]);
  assert.equal(measured.recent[0].durationMinutes, null);
});

test("regression rates use only mature cohorts and the observation time", () => {
  const records = [merged("task-1", 1), merged("task-2", 2), merged("task-3", 38)];
  const regression = (taskId, days) => ({ id: taskId + days, taskId, mergedAt: at(1), detectedAt: at(days) });
  const regressions = [regression("task-1", 3), regression("task-1", 4), regression("task-2", 20)];
  const { window7d, window30d } = build({ records, regressions }).regressions;
  assert.deepEqual(
    [window7d.status, window7d.matureTasks, window7d.immatureTasks, window7d.regressedTasks, window7d.rate],
    ["measured", 2, 1, 1, 50],
  );
  assert.equal(window7d.items.length, 2);
  assert.deepEqual([window30d.regressedTasks, window30d.rate], [2, 100]);
  const early = build({ records, regressions, observedNow: T0 + 3 * DAY }).regressions.window7d;
  assert.deepEqual([early.status, early.rate], ["insufficient-maturity", null]);
  const absent = build({ records, availability: { ...all, regressions: false } }).regressions.window7d;
  assert.deepEqual([absent.status, absent.matureTasks, absent.rate], ["unavailable", 2, null]);
});

test("cause IDs recur across interventions, regressions and stable Invariant trailers", () => {
  const records = [
    merged("task-1", 1, { contract: "Invariant: money.rounding" }),
    { id: "task-2", createdAt: at(0), history: [
      { at: at(5), note: "Invariant: money.rounding\nRepro: x" },
      { at: at(6), note: "Invariant: this is prose, not an identifier. Repro: y" },
      { at: at(50), note: "Invariant: later.case" },
    ] },
  ];
  const { causes } = build({
    records,
    interventions: [{ id: "i", taskId: "task-2", startedAt: at(2), causeId: "tax.region" }],
    regressions: [{ id: "r", taskId: "task-1", mergedAt: at(1), detectedAt: at(7), causeId: "money.rounding" }],
  });
  assert.deepEqual(causes.map(({ causeId }) => causeId), ["money.rounding", "tax.region"]);
  assert.deepEqual(causes[0], {
    causeId: "money.rounding", count: 3, interventions: 0, regressions: 1, trailCount: 2,
    taskIds: ["task-1", "task-2"], prNumbers: [1], latestAt: at(7),
  });
});

test("GET /api/v2/economics reads cache evidence and revalidates when it changes", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "vega-economics-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const cwd = join(temporary, "repo");
  const cache = join(temporary, "cache");
  await mkdir(cwd);
  execFileSync("git", ["init", "--quiet", cwd]);
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
  const key = createHash("sha256").update(resolve(common.toString().trim())).digest("hex").slice(0, 12);
  const evidence = join(cache, "repos", key, "evidence");
  await mkdir(evidence, { recursive: true });
  await mkdir(join(cache, "economics"), { recursive: true });
  const timestamp = new Date(Date.now() - 60_000).toISOString();
  await writeFile(join(cache, "economics", key + ".jsonl"),
    JSON.stringify(sample("task-1", 1, true, { timestamp })) + "\n");
  await writeFile(join(cache, "economics", key + ".executions.json"),
    JSON.stringify([execution("task-1", 1, { kind: "measured", usd: 1.25 })]));
  await writeFile(join(evidence, "work.json"), JSON.stringify({ items: [] }));
  const collect = await collector(cwd, { ...process.env, SVEGA_CACHE_DIR: cache, VEGA_OFFLINE: "1", VEGA_TRANSLATE: "0" });
  const server = dashboard(collect);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port + "/api/v2/economics?days=7";
  const first = await fetch(url);
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.deepEqual(body.availability, { samples: true, executions: true, interventions: false, regressions: false });
  assert.equal(body.models[0].costPerSuccessUsd, 1.25);
  await writeFile(join(evidence, "interventions.json"), JSON.stringify({ version: 1, items: [] }));
  await writeFile(join(evidence, "regressions.json"), "{broken");
  const second = await fetch(url, { headers: { "if-none-match": first.headers.get("etag") } });
  assert.equal(second.status, 200);
  const next = await second.json();
  assert.equal(next.interventions.status, "measured");
  assert.equal(next.regressions.window7d.status, "unavailable");
});
