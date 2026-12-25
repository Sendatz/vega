import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { previewLanding } from './inverted-pyramid-preview.test.fixture.js';
import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';

test('linked worktrees share fleet items and verdicts while enforcing checkout policy', async (t) => {
  const main = fixture(t);
  const a = main.checkout(join(main.root, 'worktree-a'));
  const b = main.checkout(join(main.root, 'worktree-b'));
  main.git('worktree', 'add', '-qb', 'branch-a', a.cwd);
  main.git('worktree', 'add', '-qb', 'branch-b', b.cwd);
  const headA = a.commit('a.txt', 'A\n', 'Change A');
  const headB = b.commit('b.txt', 'B\n', 'Change B');

  for (const [worktree, branch, pr] of [[a, 'branch-a', '41'], [b, 'branch-b', '42']] as const) {
    await worktree.json(['fleet', 'add', '--id', branch, '--title', branch, '--branch', branch, '--owner', 'builder']);
    await worktree.json(recordArgs(pr));
    assert.partialDeepStrictEqual(await worktree.json(['verdict', 'check', '--pr', pr]), { valid: true });
    assert.partialDeepStrictEqual(await previewLanding(main, worktree, pr), { action: 'merge' });
  }
  const fleet = await a.json(['fleet', 'list']);
  const verdicts = await a.json(['verdict', 'list']);
  assert.partialDeepStrictEqual(fleet, [{ id: 'branch-a' }, { id: 'branch-b' }]);
  assert.partialDeepStrictEqual(verdicts, [{ prRef: '41', headSha: headA }, { prRef: '42', headSha: headB }]);
  const alias = join(main.root, 'repo-alias');
  symlinkSync(main.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const worktree of [b, main, main.checkout(alias)]) {
    assert.deepEqual(await worktree.json(['fleet', 'list']), fleet);
    assert.deepEqual(await worktree.json(['verdict', 'list']), verdicts);
  }

  for (const command of [recordArgs('43'), ['verdict', 'check', '--pr', '42'], ['land', 'check', '--pr', '42']]) {
    const mismatch = await a.cli(...command, '--head', headB);
    assert.equal(mismatch.status, 1, mismatch.stdout);
    assert.match(mismatch.stderr, /Checked-out worktree differs/);
  }
  const other = fixture(t);
  other.env.SVEGA_CACHE_DIR = main.cache;
  assert.deepEqual(await other.json(['fleet', 'list']), []);
  assert.deepEqual(await other.json(['verdict', 'list']), []);

  main.env.SVEGA_CACHE_DIR = join(b.cwd, 'nested-cache');
  const unsafeCache = await a.cli('fleet', 'list');
  assert.equal(unsafeCache.status, 1, unsafeCache.stdout);
  assert.match(unsafeCache.stderr, /must be outside the target repository worktrees/);
});
