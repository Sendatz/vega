import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJobTimingStore } from "./job-timing-store.mjs";

const repo = "acme/widgets";
const sample = (runId, overrides = {}) => ({
  kind: "macos", jobId: runId * 10, runId, durationMs: 3000, waitMs: 500, checkMs: 2000,
  checkStatus: "pass", status: "pass", ...overrides,
});
const entry = (runId, overrides) => ({ samples: [sample(runId, overrides)], partial: false });

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "vega-job-timings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function onlyFile(root) {
  const files = await readdir(root);
  assert.equal(files.length, 1);
  return join(root, files[0]);
}

test("completed job measurements survive a restart without unknown properties", async (t) => {
  const root = await temporary(t);
  const cancelled = {
    samples: [sample(2, { kind: "windows", durationMs: null, checkMs: null, checkStatus: "other", status: "preStartCancelled" })],
    partial: true,
  };
  const noisy = { ...entry(1, { runnerName: "private-host" }), payload: "private-payload" };
  assert.equal(await createJobTimingStore(root, repo).save(new Map([
    ["1/1", noisy], ["2/1", cancelled], ["3/1", { samples: [], partial: false }],
  ])), true);
  assert.deepEqual([...await createJobTimingStore(root, repo).load()], [
    ["1/1", entry(1)], ["2/1", cancelled], ["3/1", { samples: [], partial: false }],
  ]);
  const file = await onlyFile(root);
  assert.doesNotMatch(file + await readFile(file, "utf8"), /private|acme|widgets/);
});

test("malformed measurements are skipped while saved entries stay usable", async (t) => {
  const root = await temporary(t);
  const store = createJobTimingStore(root, repo);
  assert.equal(await store.save(new Map([["1/1", entry(1)]])), true);
  const malformed = [
    ["1/1", { retryAt: 30_000 }],
    ["01/1", entry(1)], ["0/1", entry(0)], ["9007199254740992/1", entry(9007199254740992)], ["2", entry(2)],
    ["2/1", entry(3)], ["2/1", { samples: [sample(2)] }], ["2/1", { samples: [null], partial: false }],
    ["2/1", { samples: [sample(2), sample(2)], partial: false }],
    ...[
      { kind: "linux" }, { jobId: 0 }, { durationMs: -1 }, { waitMs: "5" }, { checkMs: undefined },
      { checkStatus: "preStartCancelled" }, { status: "running" }, { status: "preStartCancelled" },
    ].map((overrides) => ["2/1", entry(2, overrides)]),
  ];
  for (const pair of malformed) assert.equal(await store.save(new Map([pair])), true);
  assert.deepEqual([...await store.load()], [["1/1", entry(1)]]);

  const file = await onlyFile(root);
  const saved = JSON.parse(await readFile(file, "utf8"));
  saved.entries.push(null, ...malformed);
  await writeFile(file, JSON.stringify(saved));
  assert.deepEqual([...await store.load()], [["1/1", entry(1)]]);
  await writeFile(file, "{");
  assert.equal((await store.load()).size, 0);
  assert.equal(await store.save(new Map([["4/1", entry(4)]])), true);
  assert.deepEqual([...await store.load()], [["4/1", entry(4)]]);
});

test("measurements from another origin are never returned", async (t) => {
  const root = await temporary(t);
  const first = createJobTimingStore(root, repo);
  const second = createJobTimingStore(root, "acme/gadgets");
  await first.save(new Map([["1/1", entry(1)]]));
  const firstFile = await onlyFile(root);
  assert.equal((await second.load()).size, 0);
  await second.save(new Map([["2/1", entry(2)]]));
  assert.deepEqual([...(await first.load()).keys()], ["1/1"]);
  assert.deepEqual([...(await second.load()).keys()], ["2/1"]);
  const secondFile = (await readdir(root)).map((name) => join(root, name)).find((file) => file !== firstFile);
  await writeFile(secondFile, await readFile(firstFile));
  assert.equal((await second.load()).size, 0);
});

test("a new attempt replaces measurements from earlier attempts of the run", async (t) => {
  const store = createJobTimingStore(await temporary(t), repo);
  const retried = entry(1, { jobId: 11, durationMs: 4000 });
  await store.save(new Map([["1/1", entry(1)], ["2/1", entry(2)]]));
  await store.save(new Map([["1/2", retried]]));
  await store.save(new Map([["1/1", entry(1)]]));
  assert.deepEqual([...await store.load()], [["2/1", entry(2)], ["1/2", retried]]);
});

test("the newest 5000 entries are kept and replacements count as new", async (t) => {
  const store = createJobTimingStore(await temporary(t), repo);
  const empty = { samples: [], partial: false };
  await store.save(new Map(Array.from({ length: 5001 }, (_, index) => [index + 1 + "/1", empty])));
  const saved = await store.load();
  assert.equal(saved.size, 5000);
  assert.equal(saved.has("1/1"), false);
  await store.save(new Map([["2/1", entry(2)], ["6000/1", empty]]));
  const refreshed = await store.load();
  assert.equal(refreshed.size, 5000);
  assert.equal(refreshed.has("3/1"), false);
  assert.deepEqual([...refreshed].slice(-2), [["2/1", entry(2)], ["6000/1", empty]]);
});

test("overlapping saves merge and an unavailable directory reports failure", async (t) => {
  const root = await temporary(t);
  const stores = [createJobTimingStore(root, repo), createJobTimingStore(root, repo)];
  const results = await Promise.all([1, 2, 3, 4].map((id) =>
    stores[id % 2].save(new Map([[id + "/1", entry(id)]]))));
  assert.deepEqual(results, [true, true, true, true]);
  assert.deepEqual([...(await stores[0].load()).keys()], ["1/1", "2/1", "3/1", "4/1"]);

  const blocked = createJobTimingStore(await onlyFile(root), repo);
  assert.equal((await blocked.load()).size, 0);
  assert.equal(await blocked.save(new Map([["1/1", entry(1)]])), false);
});
