import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';
import { economicsSamplesPath } from './core/economics-store.js';

const model = 'vendor-model-1';
const header = 'harness\tmodel\treviewed runs\tpassed\tfailed\tpriced\tunpriced\tknown cost (USD)\ttotal cost (USD)';

function sample(runId: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return { runId, targetId: 'retired-target', passed: true, timestamp: '2026-01-01T00:00:00Z', ...overrides };
}

function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega identities é ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
  };
  const agents = async (...args: string[]) => runCliInProcess(
    ['agents', ...args, '--cwd', repo, '--home', home], { cwd: repo, env, timeoutMs: 60_000 });
  const report = async (samples: readonly unknown[], ...args: string[]) => {
    writeFileSync(join(repo, 'samples.json'), JSON.stringify(samples));
    return agents('identities', '--samples', 'samples.json', ...args);
  };
  const wroteState = () => existsSync(home) || existsSync(join(root, 'cache'));
  return { root, repo, home, env, agents, report, wroteState };
}

function row(harness: string | null, name: string | null, passed: number, failed: number,
  priced: number, pricedCostUsd: number | null, totalCostUsd: number | null) {
  const totalRuns = passed + failed;
  return { harness, model: name, totalRuns, passedRuns: passed, failedRuns: failed,
    pricedRuns: priced, unpricedRuns: totalRuns - priced, pricedCostUsd, totalCostUsd };
}

const mixed = [
  sample('a', { harness: 'claude', model, costUsd: 0 }),
  sample('b', { harness: 'codex', model, jobId: 'job', attempt: 0, passed: false, costUsd: 2 }),
  sample('b', { harness: 'codex', model, jobId: 'job', attempt: 1 }),
  sample('b', { harness: 'codex', model, jobId: 'job', attempt: 1, timestamp: '2026-01-02T00:00:00Z' }),
  sample('c', { model }),
  sample('d', { model: 'sonnet', costUsd: 0.00001 }),
  sample('e'),
];

test('agents identities keeps each harness and model pair apart as JSON', async (t) => {
  const { report, wroteState } = setup(t);
  const result = await report(mixed, '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { identities: [
    row('claude', model, 1, 0, 1, 0, 0),
    row('codex', model, 1, 1, 1, 2, null),
    row(null, model, 1, 0, 0, null, null),
    row(null, null, 2, 0, 1, 0.00001, null),
  ] });
  assert.equal(wroteState(), false);
});

test('agents identities prints unknown, zero and tiny costs differently', async (t) => {
  const { report } = setup(t);
  const result = await report(mixed);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    header,
    `claude\t${model}\t1\t1\t0\t1\t0\t0.0000\t0.0000`,
    `codex\t${model}\t2\t1\t1\t1\t1\t2.0000\tunknown`,
    `unknown\t${model}\t1\t1\t0\t0\t1\tunknown\tunknown`,
    'unknown\tunknown\t2\t2\t0\t1\t1\t<0.0001\tunknown',
    '',
  ].join('\n'));
});

test('agents identities reports an empty query without state', async (t) => {
  const { report, wroteState } = setup(t);
  assert.equal((await report([])).stdout, `${header}\n`);
  assert.deepEqual(JSON.parse((await report([], '--json')).stdout), { identities: [] });
  assert.equal(wroteState(), false);
});

test('agents identities reads the repository store and ignores agent routing', async (t) => {
  const { root, repo, home, env, agents } = setup(t);
  initCommittedGitRepo(repo, {});
  mkdirSync(join(home, '.config', 'svega'), { recursive: true });
  writeFileSync(join(home, '.config', 'svega', 'agents.json'), '{ broken');

  const empty = await agents('identities', '--json');
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { identities: [] });
  assert.equal(existsSync(join(root, 'cache')), false);

  const cacheRoot = join(root, 'cache');
  const repoId = basename(dirname(resolveRepoStateDir(join(repo, '.git'), env)));
  const path = economicsSamplesPath(cacheRoot, repoId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(sample('stored', { harness: 'claude', model }))}\n`);
  const stored = await agents('identities', '--json');
  assert.equal(stored.status, 0, stored.stderr);
  assert.deepEqual(JSON.parse(stored.stdout), { identities: [row('claude', model, 1, 0, 0, null, null)] });
});

test('agents identities rejects a bad pair or run identity by index without echoing it', async (t) => {
  const { report } = setup(t);
  const invalid = [
    { harness: 'secret-tool', model },
    { harness: null, model },
    { harness: 'claude' },
    { harness: 'claude', model: 'sonnet' },
    { jobId: '  ' },
    { jobId: 7 },
    { jobId: null },
    { attempt: -1 },
    { attempt: 1.5 },
    { attempt: '1' },
    { attempt: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const overrides of invalid) {
    const result = await report([sample('fine'), sample('bad', overrides)], '--json');
    assert.equal(result.status, 1, JSON.stringify(overrides));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^svega: --samples entry 1 /);
    assert.doesNotMatch(result.stderr, /secret-tool|sonnet|bad/);
  }
});

test('agents identities rejects other options and extra arguments', async (t) => {
  const { agents, report } = setup(t);
  for (const args of [['--recommend'], ['--input', 'samples.json'], ['extra']]) {
    const result = await report([], ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
  }
  assert.match((await agents('--help')).stdout, /identities \[--samples <path>\]/);
});

test('agents identities rejects --input without --samples in a valid repository', async (t) => {
  const { repo, agents } = setup(t);
  initCommittedGitRepo(repo, {});
  writeFileSync(join(repo, 'samples.json'), '[]');
  assert.equal((await agents('identities')).status, 0);
  const result = await agents('identities', '--input', 'samples.json');
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Unknown option '--input'/);
});

test('agents identities rejects a blank runId instead of merging observations', async (t) => {
  const { report, wroteState } = setup(t);
  const measured = { harness: 'claude', model, jobId: 'job', attempt: 0 };
  for (const runId of ['', '  \t']) {
    const result = await report([sample(runId, { ...measured, costUsd: 1 }), sample(runId, { ...measured, costUsd: 2 })], '--json');
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'svega: --samples entry 0 has an invalid runId: expected a nonblank string\n');
  }
  const distinct = await report([sample('a', { ...measured, costUsd: 1 }), sample('b', { ...measured, costUsd: 2 })], '--json');
  assert.equal(distinct.status, 0, distinct.stderr);
  assert.deepEqual(JSON.parse(distinct.stdout), { identities: [row('claude', model, 2, 0, 2, 3, 3)] });
  assert.equal(wroteState(), false);
});
