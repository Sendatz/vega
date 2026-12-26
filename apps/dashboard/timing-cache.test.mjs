import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJobTimingStore } from "./job-timing-store.mjs";
import { createJobTimingReader } from "./timings.mjs";

const repo = "acme/widgets";
const from = Date.UTC(2026, 11, 18, 12);
const range = { from, to: from + 60_000 };
const oldest = { from, to: from + 1500 };
const iso = (at) => new Date(at).toISOString();
const run = (databaseId, fields = {}) =>
  ({ databaseId, attempt: 1, status: "completed", updatedAt: iso(from + databaseId * 1000), ...fields });
const history = (count) => ({ runs: Array.from({ length: count }, (_, index) => run(index + 1)) });

function payload(runId, fields = {}) {
  const jobs = ["macos", "ubuntu", "windows"].map((os, index) => ({
    id: runId * 10 + index, name: "check", status: "completed", conclusion: "success", labels: [os + "-latest"],
    runner_id: 42, runner_name: "private-host", created_at: iso(from), started_at: iso(from + 1000),
    completed_at: iso(from + 5000), steps: [], ...fields,
  }));
  return { total_count: jobs.length, jobs };
}

function github(respond = (id) => payload(id)) {
  const calls = [];
  return {
    calls,
    fetchJobs: async (id, attempt) => {
      calls.push(id + "/" + attempt);
      return respond(id, attempt);
    },
  };
}

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "vega-timing-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("restarted readers show saved measurements and request only missing attempts", async (t) => {
  const root = await temporary(t);
  const { calls, fetchJobs } = github();
  const restart = () => createJobTimingReader(fetchJobs, createJobTimingStore(root, repo));

  const first = await restart()(history(8), range, "one");
  assert.equal(first.coverage.fetched, 4);
  const second = restart();
  assert.deepEqual(await second(history(8), range), first);
  assert.equal((await second(history(8), oldest)).coverage.pending, 1);
  assert.equal(calls.length, 4);

  const complete = await second(history(8), range, "two");
  assert.equal(complete.coverage.fetched, 8);
  assert.equal(complete.canLoad, false);
  const third = restart();
  assert.deepEqual(await third(history(8), range), complete);
  assert.deepEqual(await third(history(8), range, "three"), complete);
  assert.equal(calls.length, 8);
  assert.equal(new Set(calls).size, 8);

  const files = await readdir(root);
  assert.equal(files.length, 1);
  assert.doesNotMatch(await readFile(join(root, files[0]), "utf8"), /private|retryAt/);
});

test("a rerun never shows measurements from the attempt before it", async (t) => {
  const root = await temporary(t);
  const cancelled = { conclusion: "cancelled", runner_id: 0, runner_name: "" };
  const { calls, fetchJobs } = github((id, attempt) => payload(id, attempt === 2 ? cancelled : {}));
  const restart = () => createJobTimingReader(fetchJobs, createJobTimingStore(root, repo));
  await restart()(history(1), range, "one");

  const read = restart();
  const running = await read({ runs: [run(1), run(1, { attempt: 2, status: "in_progress" })] }, range, "running");
  assert.equal(running.coverage.total, 0);
  assert.deepEqual(running.samples, []);
  const rerun = { runs: [run(1), run(1, { attempt: 2 })] };
  const waiting = await read(rerun, range);
  assert.equal(waiting.coverage.pending, 1);
  assert.deepEqual(waiting.samples, []);

  const finished = await read(rerun, range, "two");
  assert.deepEqual(finished.coverage.preStartCancelled, { macos: 1, ubuntu: 1, windows: 1 });
  assert.deepEqual(await restart()(rerun, range), finished);
  assert.deepEqual(calls, ["1/1", "1/2"]);
});

test("failed requests are not saved and wait for the cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: from });
  const saved = [];
  const store = {
    load: async () => new Map(),
    save: async (entries) => { saved.push([...entries.keys()]); return true; },
  };
  let offline = true;
  const { calls, fetchJobs } = github((id) => {
    if (id === 2 && offline) throw new Error("offline");
    return payload(id);
  });
  const read = createJobTimingReader(fetchJobs, store);

  const partial = await read(history(2), range, "one");
  assert.equal(partial.coverage.fetched, 1);
  assert.equal(partial.coverage.failed, 1);
  assert.equal(partial.canLoad, true);
  t.mock.timers.tick(29_999);
  const cooling = await read(history(2), range, "two");
  assert.equal(cooling.coverage.failed, 1);
  assert.equal("deferred" in cooling.coverage, false);
  t.mock.timers.tick(1);
  await read(history(2), range, "three");
  assert.deepEqual(saved, [["1/1"]]);

  offline = false;
  t.mock.timers.tick(30_000);
  assert.equal((await read(history(2), range, "four")).coverage.fetched, 2);
  assert.deepEqual(saved, [["1/1"], ["2/1"]]);
  assert.equal(calls.length, 4);
});

test("an unavailable store keeps fetched measurements in memory", async () => {
  const refuse = async () => { throw new Error("unavailable"); };
  for (const store of [
    { load: async () => new Map(), save: async () => false },
    { load: refuse, save: refuse },
  ]) {
    const { calls, fetchJobs } = github();
    const read = createJobTimingReader(fetchJobs, store);
    const result = await read(history(1), range, "one");
    assert.equal(result.coverage.fetched, 1);
    assert.equal(result.coverage.cacheUnavailable, true);
    assert.deepEqual(await read(history(1), range), result);
    assert.equal(calls.length, 1);
  }
});

test("a recovered store receives every measurement kept during the outage", async () => {
  const refusals = [async () => false, async () => { throw new Error("unavailable"); }];
  for (const refuse of refusals) {
    const saved = new Map();
    const saves = [];
    let offline = true;
    const store = {
      load: async () => new Map(saved),
      save: async (entries) => {
        saves.push([...entries.keys()].sort());
        if (offline) return refuse();
        for (const [key, entry] of entries) saved.set(key, entry);
        return true;
      },
    };
    const { calls, fetchJobs } = github();
    const read = createJobTimingReader(fetchJobs, store);
    const outage = await read(history(5), range, "one");
    assert.equal(outage.coverage.fetched, 4);
    assert.equal(outage.coverage.cacheUnavailable, true);

    offline = false;
    assert.deepEqual(await read(history(5), range), outage);
    assert.equal(saves.length, 1);

    const recovered = await read(history(5), range, "two");
    assert.equal(recovered.coverage.fetched, 5);
    assert.equal("cacheUnavailable" in recovered.coverage, false);
    assert.deepEqual(saves.slice(1), [["1/1", "2/1", "3/1", "4/1", "5/1"]]);
    assert.deepEqual(await createJobTimingReader(fetchJobs, store)(history(5), range), recovered);
    assert.equal(calls.length, 5);

    await read(history(6), range, "three");
    assert.deepEqual(saves.slice(2), [["6/1"]]);
    assert.equal(calls.length, 6);
  }
});

test("overlapping ranges share one batch and a deferred token can be retried", async () => {
  const saved = new Map();
  let loads = 0;
  const store = {
    load: async () => { loads++; return new Map(); },
    save: async (entries) => { for (const [key, entry] of entries) saved.set(key, entry); return true; },
  };
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const { calls, fetchJobs } = github(async (id) => {
    started.resolve();
    await response.promise;
    return payload(id);
  });
  const read = createJobTimingReader(fetchJobs, store);
  const requests = [read(history(5), range, "wide"), read(history(5), range, "wide")];
  await started.promise;
  requests.push(read(history(5), oldest, "narrow"));
  response.resolve();

  const [wide, duplicate, narrow] = await Promise.all(requests);
  assert.equal(saved.size, 4);
  assert.equal(wide.coverage.fetched, 4);
  assert.equal("deferred" in wide.coverage, false);
  assert.deepEqual(duplicate, wide);
  assert.equal(narrow.coverage.deferred, true);
  assert.equal(narrow.coverage.pending, 1);
  assert.equal(calls.length, 4);

  const retried = await read(history(5), oldest, "narrow");
  assert.equal(retried.coverage.fetched, 1);
  assert.equal("deferred" in retried.coverage, false);
  assert.equal(calls.length, 5);
  assert.equal(loads, 1);
});

test("automatic batches start at most once every four seconds", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: from });
  const { calls, fetchJobs } = github();
  const read = createJobTimingReader(fetchJobs);
  assert.equal((await read(history(9), range, "auto-first")).coverage.fetched, 4);
  t.mock.timers.tick(3999);
  const paced = await read(history(9), range, "auto-second");
  assert.equal(paced.coverage.deferred, true);
  assert.equal(paced.coverage.pending, 5);
  assert.equal("deferred" in (await read(history(9), range)).coverage, false);
  assert.equal((await read(history(9), range, "manual")).coverage.fetched, 8);
  t.mock.timers.tick(1);
  assert.equal((await read(history(9), range, "auto-second")).coverage.fetched, 9);
  assert.equal("deferred" in (await read(history(9), range, "auto-third")).coverage, false);
  assert.equal(calls.length, 9);
});
