import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from '../core/work.js';
import type { WorkItem } from '../types.js';
import type { WorkExecResult, WorkExecutor } from './work.js';
import { observeRemoteGroups } from './work-remote-pool.js';

const ROOT = '/repo';
const ENV = { PATH: '/bin' };
const HEAD = 'a'.repeat(40);
const REPOSITORY = 'owner/repo';
const REPO_JSON = JSON.stringify({ nameWithOwner: REPOSITORY, url: 'https://github.com/owner/repo' });

function item(id: string, branch: string, pr?: number): WorkItem {
  const created = createWork({
    title: id,
    kind: 'change',
    ownerId: 'owner',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/work', branch, baseRef: 'main', baseSha: HEAD },
  }, id, '2026-01-01T00:00:00.000Z');
  return pr === undefined ? created : { ...created, pr };
}

function result(stdout: string): WorkExecResult {
  return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), durationMs: 1 };
}

function group(branches: readonly string[], startNumber = 10): string {
  const repository: Record<string, unknown> = { nameWithOwner: REPOSITORY };
  branches.forEach((branch, index) => {
    repository[`q${index}`] = {
      nodes: [{
        number: startNumber + index,
        state: 'OPEN',
        headRefOid: HEAD,
        headRefName: branch,
        mergedAt: null,
        mergeCommit: null,
        isCrossRepository: false,
        baseRepository: { nameWithOwner: REPOSITORY },
        commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: {
          state: 'SUCCESS',
          contexts: { nodes: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }], pageInfo: { hasNextPage: false } },
        } } }] },
      }],
      pageInfo: { hasNextPage: false },
    };
  });
  return JSON.stringify({ data: { repository } });
}

function duplicateNumber(stdout: string, localIndexes: readonly number[], number: number): string {
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed !== 'object' || parsed === null || !('data' in parsed)) return stdout;
  const data = parsed.data;
  if (typeof data !== 'object' || data === null || !('repository' in data)) return stdout;
  const repository = data.repository;
  if (typeof repository !== 'object' || repository === null) return stdout;
  for (const localIndex of localIndexes) {
    const key = `q${localIndex}`;
    const entry = Reflect.get(repository, key);
    if (typeof entry !== 'object' || entry === null || !('nodes' in entry) || !Array.isArray(entry.nodes)) continue;
    const node = entry.nodes[0];
    if (typeof node === 'object' && node !== null) Reflect.set(node, 'number', number);
  }
  return JSON.stringify(parsed);
}

function branchesFrom(args: readonly string[]): string[] {
  return args.flatMap((argument) => argument.startsWith('b') && argument.includes('=') ? [argument.slice(argument.indexOf('=') + 1)] : []);
}

test('queries 151 items in stable groups with at most two requests in flight', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const items = Array.from({ length: 151 }, (_, index) => item(`id-${index}`, `feature/${index}`));
  let active = 0;
  let maximum = 0;
  let groupCalls = 0;
  const executor: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    active += 1;
    maximum = Math.max(maximum, active);
    groupCalls += 1;
    const call = groupCalls;
    await Promise.resolve();
    const output = group(branchesFrom(args), 100 + call * 20);
    active -= 1;
    return result(output);
  };
  const observed = await observeRemoteGroups(items, { cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000, executor });
  assert.equal(groupCalls, 8);
  assert.ok(maximum <= 2);
  assert.equal(observed.length, items.length);
  assert.ok(observed.every((entry) => entry.available), JSON.stringify(observed.flatMap((entry, index) => entry.available ? [] : [index])));
});

test('does not discover after an expired deadline and rejects an invalid deadline without IO', async () => {
  let calls = 0;
  const executor: WorkExecutor = async () => { calls += 1; return result(REPO_JSON); };
  const expired = await observeRemoteGroups([item('one', 'feature/one')], {
    cwd: ROOT, env: ENV, deadlineMs: 5, now: () => 10, executor,
  });
  assert.equal(expired[0]?.available, false);
  assert.equal(calls, 0);
  const invalid = await observeRemoteGroups([item('one', 'feature/one')], {
    cwd: ROOT, env: ENV, deadlineMs: Number.NaN, executor,
  });
  assert.equal(invalid[0]?.available, false);
  const nonpositive = await observeRemoteGroups([item('one', 'feature/one')], {
    cwd: ROOT, env: ENV, deadlineMs: 0, now: () => -1, executor,
  });
  assert.equal(nonpositive[0]?.available, false);
  const invalidClock = await observeRemoteGroups([item('one', 'feature/one')], {
    cwd: ROOT, env: ENV, deadlineMs: 10, now: () => { throw new Error('clock failed'); }, executor,
  });
  assert.equal(invalidClock[0]?.available, false);
  assert.equal(calls, 0);
});

test('holds when the clock becomes nonfinite after a response', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const executor: WorkExecutor = async () => result(REPO_JSON);
  const observed = await observeRemoteGroups([item('one', 'feature/one')], {
    cwd: ROOT,
    env: ENV,
    deadlineMs: 10,
    now: () => { reads += 1; return reads < 3 ? 0 : Number.NaN; },
    executor,
  });
  assert.equal(observed[0]?.available, false);
});

test('times out a stalled request and rejects a response arriving exactly at the deadline', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let markCallStarted: () => void = () => {};
  const callStarted = new Promise<void>((resolve) => { markCallStarted = resolve; });
  const stalled: WorkExecutor = async (_command, args) => args[0] === 'repo'
    ? result(REPO_JSON)
    : (markCallStarted(), new Promise<WorkExecResult>(() => undefined));
  const pendingTimeout = observeRemoteGroups([item('one', 'feature/one')], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 30, executor: stalled,
  });
  await callStarted;
  context.mock.timers.tick(30);
  const timedOut = await pendingTimeout;
  assert.equal(timedOut[0]?.available, false);

  let clock = 0;
  const exact: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    clock = 10;
    return result(group(['feature/one']));
  };
  const atCutoff = await observeRemoteGroups([item('one', 'feature/one')], {
    cwd: ROOT, env: ENV, deadlineMs: 10, now: () => clock, executor: exact,
  });
  assert.equal(atCutoff[0]?.available, false);
});

test('rejects repo and group results at or after the per-call cutoff', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const cutoff of [5_000, 5_001]) {
    for (const phase of ['repo', 'group'] as const) {
      let clock = 0;
      const executor: WorkExecutor = async (_command, args) => {
        if ((args[0] === 'repo') === (phase === 'repo')) clock = cutoff;
        return args[0] === 'repo' ? result(REPO_JSON) : result(group(['feature/one']));
      };
      const observed = await observeRemoteGroups([item('one', 'feature/one')], {
        cwd: ROOT, env: ENV, deadlineMs: 15_000, now: () => clock, executor,
      });
      assert.equal(observed[0]?.available, false, `${phase} at ${cutoff}`);
    }
  }
});

test('rejects backwards clock readings', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const executor: WorkExecutor = async (_command, args) => result(
    args[0] === 'repo' ? REPO_JSON : group(['feature/one']),
  );
  const observed = await observeRemoteGroups([item('one', 'feature/one')], {
    cwd: ROOT,
    env: ENV,
    deadlineMs: 15_000,
    now: () => { reads += 1; return reads < 3 ? 100 : 90; },
    executor,
  });
  assert.equal(observed[0]?.available, false);
});

test('stops issuing groups when the shared deadline expires in flight', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const items = Array.from({ length: 61 }, (_, index) => item(`id-${index}`, `feature/${index}`));
  let groupCalls = 0;
  let markGroupStarted: () => void = () => {};
  const groupStarted = new Promise<void>((resolve) => { markGroupStarted = resolve; });
  const executor: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    groupCalls += 1;
    if (groupCalls === 2) markGroupStarted();
    return new Promise<WorkExecResult>(() => undefined);
  };
  const pending = observeRemoteGroups(items, { cwd: ROOT, env: ENV, deadlineMs: Date.now() + 30, executor });
  await groupStarted;
  context.mock.timers.tick(30);
  const observed = await pending;
  assert.equal(groupCalls, 2);
  assert.ok(observed.every((entry) => !entry.available));
});

test('retires only a timed-out lane and keeps its peer reading later groups', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const items = Array.from({ length: 61 }, (_, index) => item(`id-${index}`, `feature/${index}`));
  let active = 0;
  let maximum = 0;
  let groupCalls = 0;
  let markSecondStarted: () => void = () => {};
  const secondStarted = new Promise<void>((resolve) => { markSecondStarted = resolve; });
  const executor: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    const branches = branchesFrom(args);
    groupCalls += 1;
    active += 1;
    maximum = Math.max(maximum, active);
    if (branches[0] === 'feature/0') {
      context.mock.timers.tick(1_000);
      return new Promise<WorkExecResult>(() => undefined);
    }
    if (branches[0] === 'feature/20') {
      markSecondStarted();
      return new Promise<WorkExecResult>((resolve) => {
        setTimeout(() => {
          active -= 1;
          resolve(result(group(branches, 120)));
        }, 4_001);
      });
    }
    active -= 1;
    const offset = Number(branches[0]?.split('/')[1] ?? '0') + 100;
    return result(group(branches, offset));
  };
  const pending = observeRemoteGroups(items, { cwd: ROOT, env: ENV, deadlineMs: 15_000, executor });
  await secondStarted;
  context.mock.timers.tick(4_001);
  const observed = await pending;
  assert.equal(groupCalls, 4);
  assert.ok(maximum <= 2);
  assert.deepEqual(observed.slice(20, 21).map((entry) => entry.available), [true]);
  assert.deepEqual(observed.slice(40, 41).map((entry) => entry.available), [true]);
  assert.deepEqual(observed.slice(60, 61).map((entry) => entry.available), [true]);
  assert.equal(observed[0]?.available, false);
});

test('keeps valid observations from other groups when one group is malformed', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const items = Array.from({ length: 21 }, (_, index) => item(`id-${index}`, `feature/${index}`));
  let groupCall = 0;
  const executor: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    groupCall += 1;
    return result(groupCall === 1 ? group(branchesFrom(args)) : JSON.stringify({ data: { repository: {} } }));
  };
  const observed = await observeRemoteGroups(items, { cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000, executor });
  assert.equal(observed[0]?.available, true);
  assert.equal(observed[20]?.available, false);
});

test('maps phase-inverted results to the original item order', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const items = Array.from({ length: 21 }, (_, index) => item(`id-${index}`, `feature/${index}`));
  let groupCall = 0;
  let releaseFirst: () => void = () => {};
  const firstFinished = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const executor: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    groupCall += 1;
    if (groupCall === 1) {
      await firstFinished;
      return result(group(branchesFrom(args), 200));
    }
    const response = result(group(branchesFrom(args), 220));
    releaseFirst();
    return response;
  };
  const observed = await observeRemoteGroups(items, { cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000, executor });
  assert.equal(observed[0]?.available, true);
  assert.equal(observed[19]?.available, true);
  assert.deepEqual(observed.slice(0, 2).map((entry) => entry.available && entry.pr?.number), [200, 201]);
  assert.equal(observed[20]?.available && observed[20].pr?.number, 220);
});

test('marks duplicate discoveries unavailable across chunk boundaries', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const items = Array.from({ length: 21 }, (_, index) => item(`id-${index}`, `feature/${index}`));
  const executor: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    return result(group(branchesFrom(args), 300));
  };
  const observed = await observeRemoteGroups(items, { cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000, executor });
  assert.equal(observed[0]?.available, false);
  assert.equal(observed[20]?.available, false);
});

test('holds all members when a raw discovery is ambiguous inside another batch', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const duplicateIndexes of [[0, 1, 20], [0, 20, 21]]) {
    const items = Array.from({ length: 22 }, (_, index) => item(`id-${index}`, `feature/${index}`));
    let releaseFirst: () => void = () => {};
    const firstFinished = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const executor: WorkExecutor = async (_command, args) => {
      if (args[0] === 'repo') return result(REPO_JSON);
      const branches = branchesFrom(args);
      const output = group(branches, 600);
      if (branches[0] === 'feature/0') {
        await firstFinished;
        return result(duplicateNumber(output, duplicateIndexes.filter((index) => index < 20), 77));
      }
      if (branches[0] === 'feature/20') {
        releaseFirst();
        return result(duplicateNumber(output, duplicateIndexes.filter((index) => index >= 20).map((index) => index - 20), 77));
      }
      return result(output);
    };
    const observed = await observeRemoteGroups(items, {
      cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000, executor,
    });
    for (const index of duplicateIndexes) assert.equal(observed[index]?.available, false, `${duplicateIndexes} at ${index}`);
    assert.equal(observed[2]?.available, true);
  }
});

test('counts repeated raw nodes for one item as one discovered index', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const items = Array.from({ length: 21 }, (_, index) => item(`id-${index}`, `feature/${index}`));
  const executor: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    const branches = branchesFrom(args);
    const output = group(branches, 800);
    if (branches[0] !== 'feature/0') return result(output);
    const parsed: unknown = JSON.parse(output);
    if (typeof parsed === 'object' && parsed !== null && 'data' in parsed) {
      const data = parsed.data;
      if (typeof data === 'object' && data !== null && 'repository' in data) {
        const repository = data.repository;
        if (typeof repository === 'object' && repository !== null) {
          const query = Reflect.get(repository, 'q0');
          if (typeof query === 'object' && query !== null && 'nodes' in query && Array.isArray(query.nodes)) {
            const first = query.nodes[0];
            if (typeof first === 'object' && first !== null) Reflect.set(first, 'number', 899);
            query.nodes.push({ ...query.nodes[0] });
          }
        }
      }
    }
    return result(JSON.stringify(parsed));
  };
  const observed = await observeRemoteGroups(items, {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000, executor,
  });
  assert.equal(observed[0]?.available, false);
  assert.equal(observed[20]?.available, true);
  assert.equal(observed[20]?.available && observed[20].pr?.number, 800);
});

test('holds across batches when an ambiguous partial discovery shares a reserved PR', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const stopped: WorkItem = {
    ...item('stopped', 'feature/stopped', 77),
    stage: 'stopped',
    stoppedFrom: 'created',
    stop: { reason: 'user-requested-stop', note: 'stopped', at: '2026-01-01T00:00:00.000Z' },
  };
  const items = [stopped, ...Array.from({ length: 20 }, (_, index) => item(`id-${index}`, `feature/${index}`)), item('tail', 'feature/tail')];
  const executor: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    const branches = branchesFrom(args);
    const output = group(branches, 700);
    if (branches[0] === 'feature/0') {
      const parsed: unknown = JSON.parse(output);
      if (typeof parsed === 'object' && parsed !== null && 'data' in parsed) {
        const data = parsed.data;
        if (typeof data === 'object' && data !== null && 'repository' in data) {
          const repository = data.repository;
          if (typeof repository === 'object' && repository !== null) {
            Reflect.set(repository, 'q0', { nodes: [{ number: 77 }, { number: 702 }], pageInfo: { hasNextPage: false } });
          }
        }
      }
      return result(JSON.stringify(parsed));
    }
    return result(duplicateNumber(output, [0], 77));
  };
  const observed = await observeRemoteGroups(items, {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000, executor,
  });
  assert.equal(observed[0]?.available, false);
  assert.equal(observed[1]?.available, false);
  assert.equal(observed[21]?.available, false);
});

test('holds duplicate task IDs, branches, and known PR reservations', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const items = [
    item('same', 'feature/one'),
    item('same', 'feature/two'),
    item('third', 'feature/three', 31),
    item('fourth', 'feature/three'),
    item('fifth', 'feature/five', 40),
    item('sixth', 'feature/six', 40),
    item('seventh', 'feature/seven'),
  ];
  const executor: WorkExecutor = async (_command, args) => args[0] === 'repo'
    ? result(REPO_JSON)
    : result(group(branchesFrom(args), 400));
  const observed = await observeRemoteGroups(items, { cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000, executor });
  for (const index of [0, 1, 2, 3, 4, 5]) assert.equal(observed[index]?.available, false);
  assert.equal(observed[6]?.available, true);
});

test('does not query terminal tasks and retains their known PR reservations', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const stopped: WorkItem = {
    ...item('stopped', 'feature/stopped', 500),
    stage: 'stopped',
    stoppedFrom: 'created',
    stop: { reason: 'user-requested-stop', note: 'stopped', at: '2026-01-01T00:00:00.000Z' },
  };
  const merged: WorkItem = {
    id: 'merged',
    title: 'merged',
    kind: 'change',
    ownerId: 'owner',
    binding: { ownership: 'vega', worktreeRoot: '/tmp/work', branch: 'feature/merged', baseRef: 'main', baseSha: HEAD },
    pr: 501,
    rebases: 0,
    failedVerdicts: 0,
    reproAttempts: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    history: [],
    stage: 'merged',
    gate: {
      headSha: HEAD,
      treeSha: HEAD,
      baseSha: HEAD,
      policyHash: HEAD,
      summary: 'passed',
      checks: [],
      ranAt: '2026-01-01T00:00:00.000Z',
    },
    verdict: {
      prRef: 'owner/repo#501',
      verifierId: 'verifier',
      decision: 'pass',
      headSha: HEAD,
      patchId: HEAD,
      recordedAt: '2026-01-01T00:00:00.000Z',
    },
    landing: { prNumber: 501, mode: 'full', mergedAt: '2026-01-01T00:00:00.000Z' },
  };
  const active = item('active', 'feature/active');
  let queriedBranches: string[] = [];
  const executor: WorkExecutor = async (_command, args) => {
    if (args[0] === 'repo') return result(REPO_JSON);
    queriedBranches = branchesFrom(args);
    return result(group(queriedBranches, 500));
  };
  const observed = await observeRemoteGroups([stopped, merged, active], {
    cwd: ROOT, env: ENV, deadlineMs: Date.now() + 60_000, executor,
  });
  assert.deepEqual(queriedBranches, ['feature/active']);
  assert.deepEqual(observed.map((entry) => entry.available), [false, false, false]);
});
