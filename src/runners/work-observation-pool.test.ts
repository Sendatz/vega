import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from '../core/work.js';
import type { WorkItem, WorkObservation } from '../types.js';
import type { WorkExecResult, WorkExecutor } from './work.js';
import { observeTaskPool } from './work-observation-pool.js';

const ROOT = '/repo';
const ENV = { PATH: '/bin' };
const HEAD = 'a'.repeat(40);
const MERGE = 'b'.repeat(40);
const REPOSITORY = 'owner/repo';
const REPO_JSON = JSON.stringify({ nameWithOwner: REPOSITORY, url: 'https://github.com/owner/repo' });

function item(id: string, branch: string, pr?: number, reviewed = false): WorkItem {
  const created = createWork({
    title: id,
    kind: 'change',
    ownerId: 'owner',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/work', branch, baseRef: 'main', baseSha: HEAD },
  }, id, '2026-01-01T00:00:00.000Z');
  const bound = pr === undefined ? created : { ...created, pr };
  if (!reviewed) return bound;
  if (bound.kind !== 'change' || bound.stage !== 'created') throw new Error('expected created change item');
  return {
    ...bound,
    stage: 'review-passed',
    gate: {
      headSha: HEAD,
      treeSha: HEAD,
      baseSha: HEAD,
      policyHash: HEAD,
      summary: '',
      checks: [],
      ranAt: '2026-01-01T00:00:00.000Z',
    },
    verdict: { prRef: String(pr), verifierId: 'reviewer', decision: 'pass', headSha: HEAD, patchId: HEAD, recordedAt: '2026-01-01T00:00:00.000Z' },
  };
}

function result(stdout: string): WorkExecResult {
  return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), durationMs: 1 };
}

function branchesFrom(args: readonly string[]): string[] {
  return args.flatMap((argument) => argument.startsWith('b') && argument.includes('=') ? [argument.slice(argument.indexOf('=') + 1)] : []);
}

function pullRequest(branch: string, number: number, state: 'OPEN' | 'MERGED', headSha = HEAD): Record<string, unknown> {
  const merged = state === 'MERGED';
  return {
    number,
    state,
    headRefOid: headSha,
    headRefName: branch,
    mergedAt: merged ? '2026-01-02T00:00:00Z' : null,
    mergeCommit: merged ? { oid: MERGE } : null,
    isCrossRepository: false,
    baseRepository: { nameWithOwner: REPOSITORY },
    commits: { nodes: [{ commit: { oid: headSha, statusCheckRollup: {
      state: 'SUCCESS',
      contexts: { nodes: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }], pageInfo: { hasNextPage: false } },
    } } }] },
  };
}

function grouped(branches: readonly string[], state: 'OPEN' | 'MERGED' = 'OPEN', firstNumber = 10): string {
  const repository: Record<string, unknown> = { nameWithOwner: REPOSITORY };
  branches.forEach((branch, index) => {
    repository[`q${index}`] = {
      nodes: [pullRequest(branch, firstNumber + index, state)],
      pageInfo: { hasNextPage: false },
    };
  });
  return JSON.stringify({ data: { repository } });
}

function executor(response: (branches: readonly string[]) => string): WorkExecutor {
  return async (_command, args) => args[0] === 'repo' ? result(REPO_JSON) : result(response(branchesFrom(args)));
}

function local(headSha = HEAD): WorkObservation {
  return {
    worktreeExists: true,
    branchHeadSha: headSha,
    clean: false,
    headIsAncestorOfTrunk: true,
    verdictValid: { valid: true, carriedByPatchId: false, reason: 'valid' },
    remote: { available: false, reason: 'local remote skipped' },
  };
}

test('observes 151 items with four local calls at most and preserves input keyed results under reversed completion', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const items = Array.from({ length: 151 }, (_, index) => item(`id-${index}`, `feature/${index}`));
  const releases: Array<() => void> = [];
  let entered = 0;
  let resolveStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
  let active = 0;
  let maximum = 0;
  const observedPromise = observeTaskPool(items, {
    cwd: ROOT,
    env: ENV,
    deadlineMs: Date.now() + 60_000,
    executor: executor(() => JSON.stringify({ data: { repository: { nameWithOwner: REPOSITORY } } })),
    local: async (entry) => {
      const index = Number(entry.id.slice(3));
      active += 1;
      maximum = Math.max(maximum, active);
      if (index < 4) {
        entered += 1;
        if (entered === 4) resolveStarted();
        await new Promise<void>((resolve) => { releases[index] = resolve; });
      }
      active -= 1;
      return local(index.toString(16).padStart(40, '0'));
    },
  });
  await started;
  for (const release of releases.slice(0, 4).reverse()) release?.();
  const observed = await observedPromise;
  assert.equal(maximum, 4);
  assert.deepEqual(Object.keys(observed), items.map(({ id }) => id));
  for (const [index, entry] of items.entries()) assert.equal(observed[entry.id]?.branchHeadSha, index.toString(16).padStart(40, '0'));
});

test('keeps local fields and replaces only remote with the grouped observation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entry = item('one', 'feature/one', 10);
  const observed = await observeTaskPool([entry], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000,
    executor: executor((branches) => grouped(branches, 'OPEN', 10)),
    local: async () => local(),
  });
  assert.deepEqual(observed.one, {
    ...local(),
    remote: { available: true, pr: { number: 10, state: 'open', headSha: HEAD, ci: 'passing' } },
  });
});

test('preserves a genuine absence of a pull request and local ancestry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const observed = await observeTaskPool([item('one', 'feature/one')], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000,
    executor: executor(() => JSON.stringify({ data: { repository: {
      nameWithOwner: REPOSITORY,
      q0: { nodes: [], pageInfo: { hasNextPage: false } },
    } } })),
    local: async () => local(),
  });
  assert.deepEqual(observed.one, { ...local(), remote: { available: true } });
});

test('holds ambiguous remote observations and omits local ancestry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const observed = await observeTaskPool([item('one', 'feature/one')], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000,
    executor: executor(() => JSON.stringify({ data: { repository: {} } })),
    local: async () => local(),
  });
  assert.ok(observed.one);
  assert.equal(observed.one.worktreeExists, true);
  assert.equal(observed.one.branchHeadSha, HEAD);
  assert.equal(observed.one.clean, false);
  assert.equal(observed.one.verdictValid?.valid, true);
  assert.equal('headIsAncestorOfTrunk' in observed.one, false);
  assert.equal(observed.one.remote.available, false);
});

test('holds a merged PR whose actual local branch head is stale', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entry = item('one', 'feature/one', 10, true);
  const observed = await observeTaskPool([entry], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000,
    executor: executor((branches) => grouped(branches, 'MERGED', 10)),
    local: async () => local('c'.repeat(40)),
  });
  assert.deepEqual(observed.one, {
    worktreeExists: true,
    branchHeadSha: 'c'.repeat(40),
    clean: false,
    verdictValid: { valid: true, carriedByPatchId: false, reason: 'valid' },
    remote: { available: false, reason: 'merged pull request does not match local branch head' },
  });
});

test('keeps an exact merged observation and does not mutate the input item', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entry = item('one', 'feature/one', 10, true);
  const before = structuredClone(entry);
  const observed = await observeTaskPool([entry], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000,
    executor: executor((branches) => grouped(branches, 'MERGED', 10)),
    local: async () => local(),
  });
  assert.equal(observed.one?.remote.available, true);
  assert.equal(observed.one?.headIsAncestorOfTrunk, true);
  assert.deepEqual(entry, before);
});

test('rejects any local callback error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await assert.rejects(observeTaskPool([item('one', 'feature/one')], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000,
    executor: executor(() => JSON.stringify({ data: { repository: { nameWithOwner: REPOSITORY } } })),
    local: async () => { throw new Error('local observation failed'); },
  }), /local observation failed/);
});

test('rejects duplicate IDs before observations can overwrite each other', async () => {
  let calls = 0;
  await assert.rejects(observeTaskPool([item('same', 'feature/one'), item('same', 'feature/two')], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000,
    executor: async () => { calls += 1; return result(REPO_JSON); },
    local: async () => { calls += 1; return local(); },
  }), /duplicate work item ID/);
  assert.equal(calls, 0);
});

test('empty input makes no local or remote calls', async () => {
  let calls = 0;
  const observed = await observeTaskPool([], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000,
    executor: async () => { calls += 1; return result(REPO_JSON); },
    local: async () => { calls += 1; return local(); },
  });
  assert.deepEqual(observed, {});
  assert.equal(calls, 0);
});
