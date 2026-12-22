import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { defaultInterventionStorePath, defaultRegressionStorePath } from './core/intervention-store.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

async function json(fx: ReturnType<typeof makeFixture>, args: readonly string[]): Promise<unknown> {
  const result = await fx.run([...args, '--json']);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function refuses(fx: ReturnType<typeof makeFixture>, args: readonly string[], message: RegExp): Promise<void> {
  const result = await fx.run(args);
  assert.equal(result.code, 1);
  assert.match(result.stderr, message);
}

async function addTask(fx: ReturnType<typeof makeFixture>): Promise<void> {
  const added = await fx.run(['task', 'add', 'Chart sync', '--change', '--owner', 'worker']);
  assert.equal(added.code, 0, added.stderr);
}

function markMerged(path: string): void {
  const store = JSON.parse(readFileSync(path, 'utf8')) as { items: Record<string, unknown>[] };
  const at = '2026-01-02T00:00:00Z';
  const sha = 'b'.repeat(40);
  Object.assign(store.items[0] ?? {}, {
    stage: 'merged',
    pr: 7,
    gate: { headSha: sha, treeSha: sha, baseSha: sha, policyHash: 'p', summary: 'ok', checks: [], ranAt: at },
    verdict: { prRef: 'pr-7', verifierId: 'reviewer', decision: 'pass', headSha: sha, patchId: sha, recordedAt: at },
    landing: { prNumber: 7, mode: 'full', mergedAt: at },
  });
  writeFileSync(path, JSON.stringify(store));
}

test('task intervention records start and end outside the repository and keeps never-recorded distinct', async (t) => {
  const fx = makeFixture(t);
  await addTask(fx);
  const path = defaultInterventionStorePath(fx.stateDir());
  assert.deepEqual(await json(fx, ['task', 'intervention', 'list']), { available: false, items: [] });
  await refuses(fx, ['task', 'intervention', 'start', 'task-9', '--by', 'alex'], /Task not found: task-9/);
  await refuses(fx, ['task', 'intervention', 'start', 'task-1'], /--by is required/);
  await refuses(fx, ['task', 'intervention', 'end', 'task-1'], /No open intervention/);
  assert.equal(existsSync(path), false);

  await json(fx, ['task', 'intervention', 'start', 'task-1', '--by', 'alex', '--cause', 'dashboard/sync', '--at', '2026-01-02T10:00:00Z']);
  const ended = await json(fx, ['work', 'intervention', 'end', 'task-1', '--at', '2026-01-02T10:15:00Z']);
  const item = {
    id: 'int-1', taskId: 'task-1', operator: 'alex', startedAt: '2026-01-02T10:00:00.000Z', causeId: 'dashboard/sync',
    endedAt: '2026-01-02T10:15:00.000Z', durationMs: 900_000, outcome: 'resolved',
  };
  assert.deepEqual(ended, item);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1, items: [item] });
  assert.deepEqual(await json(fx, ['task', 'intervention', 'list', 'task-1']), { available: true, items: [item] });
  const text = await fx.run(['task', 'intervention', 'list']);
  assert.match(text.stdout, /int-1 task-1 alex 2026-01-02T10:00:00.000Z resolved/);
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
});

test('task intervention refuses misplaced arguments and a corrupt store', async (t) => {
  const fx = makeFixture(t);
  await addTask(fx);
  await refuses(fx, ['task', 'intervention', 'start', 'task-1', '--by', 'alex', '--outcome', 'resolved'], /--outcome is not valid/);
  await refuses(fx, ['task', 'intervention', 'list', 'task-1', 'extra'], /Unexpected argument: extra/);
  await refuses(fx, ['task', 'intervention', 'pause', 'task-1'], /start, end, list/);
  const path = defaultInterventionStorePath(fx.stateDir());
  writeFileSync(path, '{"version":2,"items":[]}');
  await refuses(fx, ['task', 'intervention', 'start', 'task-1', '--by', 'alex'], /Invalid record store/);
  assert.equal(readFileSync(path, 'utf8'), '{"version":2,"items":[]}');
});

test('task record-regression records only against merged tasks', async (t) => {
  const fx = makeFixture(t);
  await addTask(fx);
  const path = defaultRegressionStorePath(fx.stateDir());
  assert.deepEqual(await json(fx, ['task', 'regressions']), { available: false, items: [] });
  await refuses(fx, ['task', 'record-regression', 'task-1', '--by', 'alex'], /only be recorded on merged tasks/);
  markMerged(defaultWorkStorePath(fx.stateDir()));
  await refuses(fx, ['task', 'record-regression', 'task-1', '--by', 'alex', '--at', '2026-01-03T00:00:00Z'], /--at is not valid/);
  assert.equal(existsSync(path), false);

  const recorded = await json(fx, ['task', 'record-regression', 'task-1', '--by', 'alex', '--detected-at', '2026-01-03T00:00:00Z',
    '--fix-pr', '8', '--revert-sha', 'c'.repeat(40), '--cause', 'dashboard/sync', '--summary', 'Tooltip clipped']);
  const item = {
    id: 'reg-1', taskId: 'task-1', prNumber: 7, mergedAt: '2026-01-02T00:00:00.000Z', detectedAt: '2026-01-03T00:00:00.000Z',
    reportedBy: 'alex', causeId: 'dashboard/sync', fixPrNumber: 8, revertSha: 'c'.repeat(40), summary: 'Tooltip clipped',
  };
  assert.deepEqual(recorded, item);
  assert.deepEqual(await json(fx, ['task', 'regressions', 'task-1']), { available: true, items: [item] });
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
});
