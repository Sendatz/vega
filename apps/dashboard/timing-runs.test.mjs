import assert from "node:assert/strict";
import test from "node:test";
import { createRunRecovery } from "./timing-runs.mjs";
import { ciTimings, createJobTimingReader } from "./timings.mjs";

const DAY = 86_400_000;
const start = Date.parse("2026-01-01T00:00:00Z");
const iso = (at) => new Date(at).toISOString();
const ids = (runs) => [...new Set(runs.map((run) => run.databaseId))].sort((a, b) => a - b);

function ciRun(databaseId, day, fields = {}) {
  const at = start + day * DAY + 3_600_000;
  return {
    databaseId, attempt: 1, workflowName: "CI", status: "completed", conclusion: "success",
    createdAt: iso(at), startedAt: iso(at + 1000), updatedAt: iso(at + 61_000), ...fields,
  };
}

function listing(source, limit) {
  const windows = [];
  const list = ({ window }) => {
    const [lo, hi] = window.split("..");
    return source
      .filter((run) => run.createdAt.slice(0, 10) >= lo && run.createdAt.slice(0, 10) <= hi)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  };
  return { windows, list, read: async (query) => { windows.push(query.window); return list(query); } };
}

function snapshot(runs, window, fields = {}) {
  return {
    runs: runs.filter((run) => run.workflowName === "CI"),
    runQuery: { workflowName: "CI", branch: "main", window },
    truncatedFeeds: { prs: true, runs: true, closed: false },
    syncedAt: "2026-03-01T12:00:00.000Z",
    ...fields,
  };
}

test("recovers every older run in timing and job summaries when the listing is capped", async () => {
  const source = Array.from({ length: 1120 }, (_, index) => ciRun(index + 1, Math.floor(index * 60 / 1120)));
  const upstream = listing(source, 1000);
  const window = "2026-01-01..2026-03-01";
  const fetched = snapshot(upstream.list({ window }), window);
  const recovered = await createRunRecovery(upstream.read, { limit: 1000 })(fetched);

  assert.equal(ciTimings(fetched.runs).length, 1000);
  assert.equal(ciTimings(recovered.runs).length, 1120);
  assert.deepEqual(recovered.truncatedFeeds, { prs: true, runs: false, closed: false });
  assert.equal(recovered.syncedAt, fetched.syncedAt);
  assert.equal(fetched.truncatedFeeds.runs, true);
  assert.deepEqual(upstream.windows, ["2026-01-01..2026-01-30", "2026-01-31..2026-03-01"]);

  const readJobs = createJobTimingReader(async () => assert.fail("unexpected job request"));
  const { coverage } = await readJobs(recovered, { from: start, to: start + 60 * DAY });
  assert.equal(coverage.total, 1120);
  assert.equal(coverage.source, "available");
});

test("makes no request when the run listing is not capped", async () => {
  const recover = createRunRecovery(async () => assert.fail("unexpected request"), { limit: 1000 });
  const complete = snapshot([ciRun(1, 0)], "2026-01-01..2026-01-02", { truncatedFeeds: { prs: true, runs: false } });
  const local = { runs: null, warnings: [] };
  assert.equal(await recover(complete), complete);
  assert.equal(await recover(local), local);
});

test("checks the cap before the workflow filter and counts the newest attempt once", async () => {
  const other = { workflowName: "Other" };
  const source = [
    ciRun(1, 0), ciRun(2, 2, other), ciRun(3, 2, other), ciRun(4, 2),
    ciRun(5, 3, other), ciRun(6, 3, { attempt: 2, conclusion: "failure" }),
  ];
  const upstream = listing(source, 4);
  const fetched = snapshot([ciRun(6, 3)], "2026-01-01..2026-01-04");
  const queries = [];
  const recovered = await createRunRecovery((query) => {
    queries.push(query);
    return upstream.read(query);
  }, { limit: 4 })(fetched);

  assert.deepEqual(upstream.windows, [
    "2026-01-01..2026-01-02", "2026-01-03..2026-01-04", "2026-01-03..2026-01-03", "2026-01-04..2026-01-04",
  ]);
  assert.ok(queries.every(({ branch }) => branch === "main"));
  assert.deepEqual(ids(recovered.runs), [1, 4, 6]);
  assert.equal(recovered.truncatedFeeds.runs, false);
  const samples = ciTimings(recovered.runs);
  assert.equal(samples.length, 3);
  assert.equal(samples.find(({ runId }) => runId === 6).status, "fail");
});

test("keeps usable rows and stays limited after a failed or malformed read", async () => {
  const base = [ciRun(9, 3)];
  const replies = [
    async () => { throw new Error("offline"); },
    async () => ({ message: "invalid" }),
    async () => [ciRun(1, 0), null, { workflowName: "CI" }, ciRun(2, 0, { updatedAt: "invalid" })],
  ];
  for (const [index, older] of replies.entries()) {
    const recover = createRunRecovery(
      ({ window }) => window.startsWith("2026-01-01") ? older() : Promise.resolve([ciRun(8, 2)]),
      { limit: 10 },
    );
    const recovered = await recover(snapshot(base, "2026-01-01..2026-01-04"));
    assert.deepEqual(ids(recovered.runs), index === 2 ? [1, 8, 9] : [8, 9]);
    assert.equal(recovered.truncatedFeeds.runs, true);
  }
});

test("stops at eight extra reads and reports limited coverage", async () => {
  const windows = [];
  const recover = createRunRecovery(async ({ window }) => {
    windows.push(window);
    return [ciRun(windows.length, 0), ciRun(windows.length + 100, 0)];
  }, { limit: 2 });
  const recovered = await recover(snapshot([ciRun(200, 59)], "2026-01-01..2026-03-01"));
  assert.equal(windows.length, 8);
  assert.equal(new Set(windows).size, 8);
  assert.equal(ids(recovered.runs).length, 17);
  assert.equal(recovered.truncatedFeeds.runs, true);
});

test("reports a saturated day or an unusable window as limited without a request", async () => {
  const recover = createRunRecovery(async () => assert.fail("unexpected request"), { limit: 1 });
  for (const window of ["2026-01-01..2026-01-01", "-271821-04..2026-01-01"]) {
    const recovered = await recover(snapshot([ciRun(1, 0)], window));
    assert.deepEqual(ids(recovered.runs), [1]);
    assert.equal(recovered.truncatedFeeds.runs, true);
  }
});

test("shares one recovery between readers until the snapshot is refreshed", async () => {
  const upstream = listing([ciRun(1, 0), ciRun(2, 3)], 10);
  const recover = createRunRecovery(upstream.read, { limit: 10 });
  const window = "2026-01-01..2026-01-04";
  const fetched = snapshot([ciRun(2, 3)], window);
  const [first, second] = await Promise.all([recover(fetched), recover(fetched)]);
  assert.equal(first, second);
  assert.equal(await recover(fetched), first);
  assert.equal(upstream.windows.length, 2);
  await recover(snapshot([ciRun(2, 3)], window));
  assert.equal(upstream.windows.length, 4);
});
