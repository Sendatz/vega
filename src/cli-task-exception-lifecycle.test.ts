import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { exceptionSummary } from './core/task-exception-text.js';
import { tryCommitAllLooseSync } from './core/git.js';
import { loadVerdictLedger } from './core/verdict-ledger.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

const ROOT_KEY = 'synthetic-root-key';
const EXPIRES = '2099-01-01T00:00:00Z';
const PASSED_WITH_EXCEPTION = /Checks passed with an exception/;
const ASSERTION_SH = 'PATH=/usr/bin:/bin; v=0; grep -q "() => 1" calc.cjs && v=1; b=${BREAK:-0}; [ "$((v + b))" -eq 1 ] || { echo "AssertionError [ERR_ASSERTION]: $((v + b)) !== 1" >&2; exit 1; }';

async function scenario(t: TestContext) {
  const fx = makeFixture(t, {
    'package.json': `${JSON.stringify({ name: 'nest-app', private: true, dependencies: { '@nestjs/core': '11.0.0' } })}\n`,
    'calc.cjs': 'module.exports = () => 0;\n',
  });
  const env: NodeJS.ProcessEnv = { ...fx.env, SVEGA_ROOT_SIGNING_KEY: ROOT_KEY, SVEGA_AUTHORIZED_ROOTS: 'reviewer-root' };
  const storePath = () => defaultWorkStorePath(fx.stateDir());
  const stored = async (id = 'task-1'): Promise<WorkItem> => {
    const item = (await loadWorkStore(storePath())).items.find((entry) => entry.id === id);
    assert.ok(item);
    return item;
  };
  const task = (args: readonly string[], childEnv: NodeJS.ProcessEnv = env) => fx.run(['task', ...args], { env: childEnv });
  const commit = (worktree: string, name: string, content: string): void => {
    writeFileSync(join(worktree, name), content);
    if (tryCommitAllLooseSync(worktree, { message: name }) !== undefined) return;
    fx.git(worktree, 'add', name);
    fx.git(worktree, 'commit', '-m', name);
  };
  const start = async (id: string, source = 'export const read = (x?: number): number => x!;\n'): Promise<string> => {
    const added = await task(['add', `Fix calc ${id}`, '--bug', '--expected-result', 'calc returns 1', '--owner', 'ana']);
    assert.equal(added.code, 0, added.stderr);
    const worktree = (await stored(id)).binding.worktreeRoot;
    const red = await task(['reproduce', id, '--', '/bin/sh', '-c', ASSERTION_SH]);
    assert.equal(red.code, 0, red.stderr + red.stdout);
    writeFileSync(join(worktree, 'calc.cjs'), 'module.exports = () => 1;\n');
    writeFileSync(join(worktree, 'read.ts'), source);
    if (tryCommitAllLooseSync(worktree, { message: 'read.ts' }) === undefined) {
      fx.git(worktree, 'add', 'calc.cjs', 'read.ts');
      fx.git(worktree, 'commit', '-m', 'read.ts');
    }
    return worktree;
  };
  const failCheck = async (id = 'task-1'): Promise<string> => {
    const result = await task(['run-checks', id, '--json']);
    assert.equal(result.code, 1, result.stderr + result.stdout);
    const output = JSON.parse(result.stdout) as { exceptionTargetId?: string; next: string };
    assert.match(output.exceptionTargetId ?? '', /^[0-9a-f]{64}$/u, result.stdout);
    assert.match(output.next, /^fix /u);
    return output.exceptionTargetId ?? '';
  };
  const approve = (id: string, targetId: string) => task([
    'approve-exception', id, '--finding', targetId, '--by', 'reviewer-root', '--reason', 'Narrowed upstream.',
    '--proof', 'synthetic proof', '--expires-at', EXPIRES,
  ]);
  const review = (decision: string, by: string, childEnv: NodeJS.ProcessEnv = env, extra: readonly string[] = []) =>
    task(['record-review', 'task-1', decision, '--by', by, '--evidence', 'ran the assertion', ...extra], childEnv);
  const ledger = () => loadVerdictLedger(join(fx.stateDir(), 'verdicts.json'));
  return { fx, env, storePath, stored, task, commit, start, failCheck, approve, review, ledger };
}

test('carries one approval through the recheck into an independent review', async (t) => {
  const s = await scenario(t);
  await s.start('task-1');

  const text = await s.task(['run-checks', 'task-1']);
  assert.equal(text.code, 1, text.stderr + text.stdout);
  const targetId = await s.failCheck();
  assert.ok(text.stdout.includes(`Exception target ${targetId}.`), text.stdout);
  assert.match(text.stdout, /read\.ts:1:\d+ violates ts\/no-non-null-assertion\. Prefer fixing/u);
  assert.match(text.stdout, /next: fix /u);

  const approved = await s.approve('task-1', targetId);
  assert.equal(approved.code, 0, approved.stderr);
  assert.equal((await s.stored()).stage, 'in-progress');
  const early = await s.review('--pass', 'reviewer-third');
  assert.equal(early.code, 1, early.stdout);
  assert.match(early.stderr, /run-checks task-1/u);

  const checked = await s.task(['run-checks', 'task-1']);
  assert.equal(checked.code, 0, checked.stderr + checked.stdout);
  assert.match(checked.stdout, PASSED_WITH_EXCEPTION);
  assert.match(checked.stdout, /never pass on the approval alone/u);
  assert.match(checked.stdout, /signer cannot review/u);
  assert.equal(checked.stdout.includes(ROOT_KEY), false);
  const item = await s.stored();
  assert.ok(item.stage === 'checks-passed' && item.gate.exception);
  const receipt = item.gate.exception;
  assert.ok(checked.stdout.includes(exceptionSummary(receipt)), checked.stdout);

  const signer = await s.review('--pass', 'reviewer-root');
  assert.equal(signer.code, 1, signer.stdout);
  assert.match(signer.stderr, /other than its signer/u);

  const config = await s.fx.run(['config', 'set', 'policy-preset', 'off'], { env: s.env });
  assert.equal(config.code, 0, config.stderr);
  const stale = await s.review('--pass', 'reviewer-third');
  assert.equal(stale.code, 1, stale.stdout);
  assert.match(stale.stderr, /policy changed/u);
  const restored = await s.fx.run(['config', 'set', 'policy-preset', 'standard'], { env: s.env });
  assert.equal(restored.code, 0, restored.stderr);

  const unrooted = await s.review('--pass', 'reviewer-third', s.fx.env);
  assert.equal(unrooted.code, 1, unrooted.stdout);
  assert.match(unrooted.stderr, /Root authorization/u);
  assert.deepEqual(await s.ledger(), []);

  const reviewed = await s.review('--pass', 'reviewer-third', s.env, ['--json']);
  assert.equal(reviewed.code, 0, reviewed.stderr);
  const [record] = await s.ledger();
  assert.deepEqual(record?.exception, receipt);
  assert.equal(record?.gateSummary, item.gate.summary);
  const passed = await s.stored();
  assert.ok(passed.stage === 'review-passed');
  assert.deepEqual(passed.gate.exception, receipt);
});

test('keeps blocking other failures and never reuses an approval', async (t) => {
  const s = await scenario(t);
  const worktree = await s.start('task-1');
  const first = await s.failCheck();
  assert.equal((await s.approve('task-1', first)).code, 0);

  const broken = await s.task(['run-checks', 'task-1'], { ...s.env, BREAK: '1' });
  assert.equal(broken.code, 1, broken.stdout);
  assert.match(broken.stdout, /repro: exited 1/u);
  assert.equal(broken.stdout.includes('Exception target'), false, broken.stdout);
  assert.equal(await s.failCheck(), first);

  assert.equal((await s.approve('task-1', first)).code, 0);
  s.commit(worktree, 'later.cjs', 'module.exports = 2;\n');
  const second = await s.failCheck();
  assert.notEqual(second, first);
  const reused = await s.approve('task-1', first);
  assert.equal(reused.code, 1, reused.stdout);
  assert.match(reused.stderr, /does not match/u);

  assert.equal((await s.approve('task-1', second)).code, 0);
  await s.start('task-2');
  const other = await s.failCheck('task-2');
  assert.notEqual(other, second);
  const crossed = await s.approve('task-2', second);
  assert.equal(crossed.code, 1, crossed.stdout);
  assert.match(crossed.stderr, /does not match/u);

  s.commit(worktree, 'more.ts', 'export const again = (y?: number): number => y!;\n');
  const two = await s.task(['run-checks', 'task-1', '--json']);
  assert.equal(two.code, 1, two.stdout);
  assert.equal(Object.hasOwn(JSON.parse(two.stdout) as object, 'exceptionTargetId'), false, two.stdout);
});

test('leaves unsigned checks and reviews unchanged', async (t) => {
  const s = await scenario(t);
  await s.start('task-1', 'export const read = (x: number): number => x;\n');
  const checked = await s.task(['run-checks', 'task-1'], s.fx.env);
  assert.equal(checked.code, 0, checked.stderr + checked.stdout);
  assert.match(checked.stdout, /· Checks passed \(/u);
  assert.doesNotMatch(checked.stdout, /with an exception|Exception target|policy:exception/u);
  const reviewed = await s.review('--pass', 'reviewer-third', s.fx.env);
  assert.equal(reviewed.code, 0, reviewed.stderr);
  const [record] = await s.ledger();
  assert.ok(record);
  assert.equal(Object.hasOwn(record, 'exception'), false);
});
