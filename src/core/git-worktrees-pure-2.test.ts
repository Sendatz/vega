import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commondirFailure,
  listArgs,
  lockedFailure,
  makePureFixture,
  skip,
  unrelated,
} from './git-worktrees.test.fixture.js';

for (const [name, failure] of [
  ['an unrelated failure', unrelated],
  ['another metadata file', { stderr: 'fatal: failed to read .git/worktrees/peer/gitdir: Success\n' }],
  ['a nested path', commondirFailure('.git/worktrees/peer/nested')],
  ['a suffixed file name', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir.lock: Success\n' }],
  ['a path below commondir', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir/extra: Success\n' }],
  ['a distinct file named after commondir', {
    stderr: 'fatal: failed to read .git/worktrees/peer/commondir:backup: No such file or directory\n',
  }],
  ['a distinct file name without a reason', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir:backup\n' }],
  ['a distinct file name ending in a colon', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir:backup: message\n' }],
  ['a line after the reason', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir: Success\nmore\n' }],
  ['an empty worktree identifier', commondirFailure('.git/worktrees/')],
  ['a commondir path in a later warning', {
    stderr: 'fatal: failed to read .git/HEAD: Success\nwarning: /srv/worktrees/peer/commondir: Success\n',
  }],
  ['a commondir path in a later error', {
    stderr: 'fatal: failed to read .git/config\nerror: /srv/worktrees/peer/commondir: Success\n',
  }],
  ['a commondir failure before an unrelated fatal', {
    stderr: `${commondirFailure('.git/worktrees/peer').stderr}${unrelated.stderr}`,
  }],
  ['another exit status', { ...commondirFailure('.git/worktrees/peer'), exitCode: 1 }],
] as const) {
  test(`worktree list does not retry ${name}`, { skip }, async (t) => {
    const fx = makePureFixture(t, [failure]);
    await fx.assertFails(fx.repo, listArgs, failure);
    assert.equal(fx.calls().length, 1);
  });
}

for (const [location, dir] of [
  ['worktree identifier', (s: string) => `.git/worktrees/task-3${s}warning`],
  ['common directory', (s: string) => `/srv/repo${s}/common.git/worktrees/task-3`],
] as const) {
  const name = 'a line break';
  test(`worktree list does not retry a locked path with ${name} in the ${location}`, { skip }, async (t) => {
    const failures = ['\r', '\n', '\v', '\f', '\u0085', '\u2028', '\u2029', '\0'].map((s) => lockedFailure(dir(s)));
    const fx = makePureFixture(t, failures);
    for (const [i, failure] of failures.entries()) {
      await fx.assertFails(fx.repo, listArgs, failure);
      assert.equal(fx.calls().length, i + 1);
    }
  });
}

for (const args of [
  ['worktree', 'add', '-q', '--detach', '../second'],
  ['worktree', 'remove', '../peer'],
  ['worktree', 'list', '--porcelain'],
  [...listArgs, '--verbose'],
]) {
  test(`git ${args.join(' ')} is never retried on a commondir failure`, { skip }, async (t) => {
    const failure = commondirFailure('.git/worktrees/peer');
    const fx = makePureFixture(t, [failure]);
    await fx.assertFails(fx.repo, args, failure);
    assert.deepEqual(fx.calls(), [args.join(' ')]);
  });
}

for (const [attempt, failures] of [
  [2, [lockedFailure('.git/worktrees/task-3')]],
  [3, [lockedFailure('.git/worktrees/task-3'), lockedFailure('.git/worktrees/task-3')]],
] as const) {
  test(`worktree list retries a transient locked read through attempt ${attempt}`, { skip }, async (t) => {
    const fx = makePureFixture(t, failures);
    assert.equal(await fx.exec(fx.repo, listArgs), fx.listing);
    assert.equal(fx.calls().length, attempt);
  });
}

test('worktree list preserves the third locked read error', { skip }, async (t) => {
  const last = lockedFailure('.git/worktrees/task-3');
  const fx = makePureFixture(t, [
    lockedFailure('.git/worktrees/task-1'),
    lockedFailure('.git/worktrees/task-2'),
    last,
  ]);
  await fx.assertFails(fx.repo, listArgs, last);
  assert.equal(fx.calls().length, 3);
});

for (const [name, failure] of [
  ['a permission error', lockedFailure('.git/worktrees/task-3', 'Permission denied')],
  ['an empty worktree identifier', lockedFailure('.git/worktrees/')],
  ['a dot worktree identifier', lockedFailure('.git/worktrees/.')],
  ['a dot-dot worktree identifier', lockedFailure('.git/worktrees/..')],
  ['a suffix after locked', { stderr: "fatal: failed to read '.git/worktrees/task-3/locked.backup': No such file or directory\n" }],
  ['a trailing diagnostic', { stderr: `${lockedFailure('.git/worktrees/task-3').stderr}more\n` }],
  ['a path outside worktrees', lockedFailure('.git/locked')],
  ['a nested worktree identifier', lockedFailure('.git/worktrees/task-3/nested')],
  ['a non-128 exit status', { ...lockedFailure('.git/worktrees/task-3'), exitCode: 1 }],
] as const) {
  test(`worktree list does not retry ${name} for a locked read`, { skip }, async (t) => {
    const fx = makePureFixture(t, [failure]);
    await fx.assertFails(fx.repo, listArgs, failure);
    assert.equal(fx.calls().length, 1);
  });
}

for (const args of [
  ['worktree', 'add', '-q', '--detach', '../second'],
  ['worktree', 'list', '--porcelain'],
]) {
  test(`git ${args.join(' ')} is never retried on a locked read`, { skip }, async (t) => {
    const failure = lockedFailure('.git/worktrees/task-3');
    const fx = makePureFixture(t, [failure]);
    await fx.assertFails(fx.repo, args, failure);
    assert.deepEqual(fx.calls(), [args.join(' ')]);
  });
}
