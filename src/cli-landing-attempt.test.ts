import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { answer, recordedGh, requiredCiReply } from './cli-required-ci-reader.test.fixture.js';
import { seedRepeatReviewTask } from './cli-repeat-review.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';

function lostResponseGh(head: string, trunk: string) {
  let merged = false;
  const { workExecutor, readCalls } = recordedGh((args) => {
    if (args[0] === 'pr' && args[1] === 'merge') return { exitCode: 1, stdout: '', stderr: 'connection reset' };
    if (args[0] === 'pr' && args[2] === 'svega/task-1') {
      return answer({
        number: 42, state: merged ? 'MERGED' : 'OPEN', headRefOid: head, mergedAt: merged ? '2026-12-15T00:00:00Z' : null,
        mergeCommit: merged ? { oid: '9'.repeat(40) } : null, statusCheckRollup: [],
      });
    }
    return requiredCiReply(args, { head, trunk, unreadable: {} });
  });
  const merges = () => readCalls().filter((args) => args[0] === 'pr' && args[1] === 'merge').length;
  return { workExecutor, merges, confirm: () => { merged = true; } };
}

test('a lost merge response is not retried from the task, the PR or a linked worktree', async (t) => {
  const { fx, worktree } = await seedRepeatReviewTask(t, 'Keep the new version');
  const storePath = defaultWorkStorePath(fx.stateDir());
  writeFileSync(join(worktree, 'app.txt'), 'version 1\n');
  fx.git(worktree, 'add', 'app.txt');
  fx.git(worktree, 'commit', '-m', 'implement');
  const gh = lostResponseGh(fx.git(worktree, 'rev-parse', 'HEAD'), fx.git(fx.repo, 'rev-parse', 'main'));
  const run = async (code: number, args: readonly string[], cwd = fx.repo): Promise<unknown> => {
    const result = await fx.run([...args, '--json'], { cwd, workExecutor: gh.workExecutor });
    assert.equal(result.code, code, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  assert.equal((await fx.run(['task', 'run-checks', 'task-1'])).code, 0);
  await run(0, ['task', 'status']);
  await run(0, ['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'checked']);
  const refused = { status: 'blocked', blocker: 'merge-requested' };

  const reviewed = readFileSync(storePath, 'utf8');
  const store = JSON.parse(reviewed) as { items: Record<string, unknown>[] };
  const landingPending = { status: 'queued', at: '2026-12-15T00:00:00.000Z' };
  writeFileSync(storePath, JSON.stringify({ ...store, items: store.items.map((item) => ({ ...item, pr: 42, landingPending })) }));
  assert.partialDeepStrictEqual(await run(1, ['task', 'merge', 'task-1']), { result: refused });
  writeFileSync(storePath, reviewed);
  assert.partialDeepStrictEqual(await run(1, ['task', 'merge', 'task-1', '--dry-run']), { result: { status: 'dry-run' } });
  assert.equal(gh.merges(), 0);
  assert.equal(existsSync(join(fx.stateDir(), 'landing-attempts')), false);

  assert.partialDeepStrictEqual(await run(1, ['task', 'merge', 'task-1']), { result: { status: 'unconfirmed' } });
  assert.equal(gh.merges(), 1);
  const hold = { action: 'hold-merge-request' };
  assert.partialDeepStrictEqual(await run(1, ['task', 'check-merge', 'task-1']), { impact: hold, next: 'svega task status' });
  assert.partialDeepStrictEqual(await run(0, ['task', 'next']), [{ actor: 'none', command: 'svega task status' }]);

  const watch = 'svega pr watch-post-merge 42';
  assert.partialDeepStrictEqual(await run(1, ['pr', 'check-merge', '--pr', '42'], worktree), { ...hold, next: watch });
  for (const flags of [[], ['--dry-run']]) {
    assert.partialDeepStrictEqual(await run(1, ['task', 'merge', 'task-1', ...flags]), { result: refused, next: 'svega task status' });
    assert.partialDeepStrictEqual(await run(1, ['pr', 'merge', '--pr', '42', ...flags], worktree), { result: refused, next: watch });
  }
  const landPreview = ['land', 'merge', '--pr', '42', '--mode', 'full', '--dry-run'];
  assert.partialDeepStrictEqual(await run(1, landPreview, worktree), { result: refused, next: watch });
  assert.equal(gh.merges(), 1);
  for (const root of [fx.repo, worktree]) assert.equal(fx.git(root, 'status', '--porcelain'), '');

  gh.confirm();
  assert.partialDeepStrictEqual(await run(0, ['task', 'status']), { items: [{ stage: 'merged' }] });
});
