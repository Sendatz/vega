import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadVerdictLedger } from './core/verdict-ledger.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { WorkItem, WorkObservation } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

const ROOT_KEY = 'synthetic-root-key';
const REASON = /policy exception could not be confirmed/u;
const ASSERTION = "require('node:assert').strictEqual(require('./calc.cjs')(), 1)";

async function checkedTask(t: TestContext, signed: boolean) {
  const fx = makeFixture(t, {
    'package.json': `${JSON.stringify({ name: 'nest-app', private: true, dependencies: { '@nestjs/core': '11.0.0' } })}\n`,
    'calc.cjs': 'module.exports = () => 0;\n',
  });
  const env: NodeJS.ProcessEnv = signed
    ? { ...fx.env, SVEGA_ROOT_SIGNING_KEY: ROOT_KEY, SVEGA_AUTHORIZED_ROOTS: 'reviewer-root' }
    : fx.env;
  const storePath = () => defaultWorkStorePath(fx.stateDir());
  const run = async (args: readonly string[], childEnv: NodeJS.ProcessEnv = env) => {
    const result = await fx.run(args, { env: childEnv });
    assert.equal(`${result.stdout}${result.stderr}`.includes(ROOT_KEY), false);
    return result;
  };
  const stored = async (): Promise<WorkItem> => {
    const [item] = (await loadWorkStore(storePath())).items;
    assert.ok(item);
    return item;
  };
  const ok = async (args: readonly string[]) => {
    const result = await run(args);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    return result;
  };

  await ok(['task', 'add', 'Fix calc', '--bug', '--expected-result', 'calc returns 1', '--owner', 'ana']);
  const worktree = (await stored()).binding.worktreeRoot;
  await ok(['task', 'reproduce', 'task-1', '--', process.execPath, '-e', ASSERTION]);
  writeFileSync(join(worktree, 'calc.cjs'), 'module.exports = () => 1;\n');
  writeFileSync(join(worktree, 'read.ts'), signed
    ? 'export const read = (x?: number): number => x!;\n'
    : 'export const read = (x: number): number => x;\n');
  fx.git(worktree, 'add', 'calc.cjs', 'read.ts');
  fx.git(worktree, 'commit', '-m', 'fix');
  if (signed) {
    const failed = await run(['task', 'run-checks', 'task-1', '--json']);
    assert.equal(failed.code, 1, failed.stderr + failed.stdout);
    const { exceptionTargetId } = JSON.parse(failed.stdout) as { exceptionTargetId: string };
    await ok([
      'task', 'approve-exception', 'task-1', '--finding', exceptionTargetId, '--by', 'reviewer-root',
      '--reason', 'Narrowed upstream.', '--proof', 'synthetic proof', '--expires-at', '2099-01-01T00:00:00Z',
    ]);
  }
  await ok(['task', 'run-checks', 'task-1']);
  assert.equal((await stored()).stage, 'checks-passed');
  const checkedStore = readFileSync(storePath(), 'utf8');
  const restore = () => writeFileSync(storePath(), checkedStore);
  const review = (childEnv: NodeJS.ProcessEnv = env) => run(
    ['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer-third', '--evidence', 'ran the assertion'], childEnv,
  );
  const ledger = () => loadVerdictLedger(join(fx.stateDir(), 'verdicts.json'));
  return { fx, env, run, stored, restore, review, ledger };
}

async function assertStillReady(s: Awaited<ReturnType<typeof checkedTask>>) {
  const before = await s.stored();
  for (const command of ['next', 'status', 'next', 'status']) {
    const result = await s.run(['task', command]);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, REASON);
    if (command === 'next') assert.match(result.stdout, /record-review task-1/u);
  }
  assert.deepEqual(await s.stored(), before);
}

async function assertDemoted(s: Awaited<ReturnType<typeof checkedTask>>, env: NodeJS.ProcessEnv, first: 'next' | 'status') {
  const before = await s.stored();
  assert.ok(before.stage === 'checks-passed');
  const second = first === 'next' ? 'status' : 'next';
  for (const command of [first, second, first, second]) {
    const result = await s.run(['task', command], env);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /record-review|waiting for reviewer|\bMerged\b/u, `${command}: ${result.stdout}`);
    if (command === 'next') assert.match(result.stdout, /run-checks task-1/u);
  }
  const after = await s.stored();
  assert.equal(after.stage, 'in-progress');
  assert.deepEqual(after.history.slice(0, -1), before.history);
  assert.match(after.history.at(-1)?.note ?? '', REASON);
  assert.ok(after.history.some((event) => event.cause === 'exception'));
  const review = await s.review(env);
  assert.equal(review.code, 1, review.stdout);
  assert.match(review.stderr, /run-checks task-1/u);
  assert.deepEqual(await s.ledger(), []);
}

test('stops inviting a reviewer once an exception cannot be confirmed', async (t) => {
  const s = await checkedTask(t, true);
  await assertStillReady(s);

  const invalid: readonly (readonly [string, NodeJS.ProcessEnv])[] = [
    ['missing authorization', s.fx.env],
    ['revoked root', { ...s.env, SVEGA_AUTHORIZED_ROOTS: 'another-root' }],
    ['rotated key', { ...s.env, SVEGA_ROOT_SIGNING_KEY: 'rotated-synthetic-key' }],
  ];
  for (const [label, env] of invalid) {
    s.restore();
    await t.test(label, async () => {
      const direct = await s.review(env);
      assert.equal(direct.code, 1, direct.stdout);
      assert.match(direct.stderr, /Root authorization/u);
      assert.equal((await s.stored()).stage, 'checks-passed');
      await assertDemoted(s, env, 'next');
    });
  }

  s.restore();
  await t.test('changed policy', async () => {
    assert.equal((await s.run(['config', 'set', 'policy-preset', 'strict'])).code, 0);
    const direct = await s.review();
    assert.equal(direct.code, 1, direct.stdout);
    assert.match(direct.stderr, /policy changed/u);
    await assertDemoted(s, s.env, 'status');
  });
});

test('leaves a checked task without an exception ready', async (t) => {
  const s = await checkedTask(t, false);
  assert.equal((await s.run(['config', 'set', 'policy-preset', 'strict'])).code, 0);
  await assertStillReady(s);
});

test('demotes only the stale exception task when open tasks are observed in one pool', async (t) => {
  const s = await checkedTask(t, true);
  assert.equal((await s.run(['task', 'add', 'Other change', '--change', '--owner', 'ana'])).code, 0);
  const before = (await loadWorkStore(defaultWorkStorePath(s.fx.stateDir()))).items;
  const env = { ...s.env, SVEGA_AUTHORIZED_ROOTS: 'another-root' };

  const status = await s.run(['task', 'status', '--json'], env);
  assert.equal(status.code, 0, status.stderr);
  const { observed } = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, WorkObservation>> };
  assert.equal(observed['task-1']?.exceptionUnconfirmed, true);
  assert.equal(observed['task-1']?.worktreeExists, true);
  assert.equal(observed['task-1']?.clean, true);
  assert.equal(observed['task-1']?.branchHeadSha, s.fx.git(s.fx.repo, 'rev-parse', before[0]?.binding.branch ?? ''));
  assert.equal(observed['task-2']?.worktreeExists, true);
  assert.equal(observed['task-2']?.exceptionUnconfirmed, undefined);

  const next = await s.run(['task', 'next'], env);
  assert.equal(next.code, 0, next.stderr);
  assert.match(next.stdout, /run-checks task-1/u);
  assert.doesNotMatch(next.stdout, /record-review/u);
  assert.match(next.stdout, /task-2/u);

  const after = (await loadWorkStore(defaultWorkStorePath(s.fx.stateDir()))).items;
  assert.equal(after[0]?.stage, 'in-progress');
  assert.match(after[0]?.history.at(-1)?.note ?? '', REASON);
  assert.deepEqual(after[1], before[1]);
});
