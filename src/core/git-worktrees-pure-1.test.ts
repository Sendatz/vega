import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  commondirFailure,
  listArgs,
  makePureFixture,
  skip,
  unrelated,
} from './git-worktrees.test.fixture.js';

for (const [attempt, failures] of [
  [1, []],
  [2, [commondirFailure('.git/worktrees/peer')]],
  [3, [commondirFailure('.git/worktrees/peer'), commondirFailure('/srv/bare.git/worktrees/peer')]],
] as const) {
  test(`worktree list returns the untouched listing on attempt ${attempt}`, { skip }, async (t) => {
    const fx = makePureFixture(t, failures);
    assert.ok(fx.listing.includes('\0'));
    assert.equal(await fx.exec(fx.repo, listArgs), fx.listing);
    assert.equal(fx.calls().length, attempt);
  });
}

for (const [name, failure] of [
  ['a line feed in the directory', commondirFailure('/srv/line\nbreak/repo.git/worktrees/peer')],
  ['a line feed in the worktree identifier', commondirFailure('.git/worktrees/pe\ner')],
  ['no reason after the path', { stderr: 'fatal: failed to read .git/worktrees/peer/commondir\n' }],
  ['an earlier warning', { stderr: `warning: unrelated\n${commondirFailure('.git/worktrees/peer').stderr}` }],
  ['a complete commondir message on the last line', commondirFailure('meta\nfatal: failed to read x/worktrees/peer')],
] as const) {
  test(`worktree list retries a commondir failure with ${name}`, { skip }, async (t) => {
    const fx = makePureFixture(t, [failure]);
    assert.equal(await fx.exec(fx.repo, listArgs), fx.listing);
    assert.equal(fx.calls().length, 2);
  });
}

const ambiguousDirectories = [
  ['a warning token in the repository path', 'meta\nwarning: retained/worktrees/peer', true],
  ['a hint token in the worktree identifier', '.git/worktrees/pe\nhint: er', false],
  ['an error token in the worktree identifier', '.git/worktrees/pe\nerror: er', false],
  ['a fatal token in the worktree identifier', '.git/worktrees/pe\nfatal: er', false],
  ['a failed read token in the worktree identifier', '.git/worktrees/pe\nfatal: failed to read er', false],
] as const;

for (const [name, directory, absolute] of ambiguousDirectories) {
  for (const [preamble, leading] of [['', ''], [' after an earlier warning', 'warning: unrelated\n']] as const) {
    test(`worktree list retries an existing directory with ${name}${preamble}`, { skip }, async (t) => {
      const fx = makePureFixture(t, [], absolute ? 0 : 1);
      const path = absolute ? join(fx.root, directory) : directory;
      mkdirSync(resolve(fx.repo, path), { recursive: true });
      fx.fail([{ stderr: `${leading}${commondirFailure(path).stderr}` }]);
      assert.equal(await fx.exec(fx.repo, listArgs), fx.listing);
      assert.equal(fx.calls().length, 2);
    });
  }

  test(`worktree list does not retry a missing directory with ${name}`, { skip }, async (t) => {
    const fx = makePureFixture(t, [], absolute ? 0 : 1);
    const failure = commondirFailure(absolute ? join(fx.root, directory) : directory);
    fx.fail([failure]);
    await fx.assertFails(fx.repo, listArgs, failure);
    assert.equal(fx.calls().length, 1);
  });
}

test('worktree list does not retry when the ambiguous metadata directory is a file', { skip }, async (t) => {
  const fx = makePureFixture(t, [], 1);
  const directory = '.git/worktrees/pe\nwarning: er';
  mkdirSync(join(fx.repo, '.git/worktrees'), { recursive: true });
  writeFileSync(join(fx.repo, directory), '');
  const failure = commondirFailure(directory);
  fx.fail([failure]);
  await fx.assertFails(fx.repo, listArgs, failure);
  assert.equal(fx.calls().length, 1);
});

test('worktree list keeps its arguments when the caller reuses the array', { skip }, async (t) => {
  const failure = commondirFailure('.git/worktrees/peer');
  const fx = makePureFixture(t, [failure, failure]);
  const args = [...listArgs];
  const read = fx.exec(fx.repo, args);
  args.splice(0, args.length, 'worktree', 'add', '-q', '--detach', '../second');
  assert.equal(await read, fx.listing);
  assert.deepEqual(fx.calls(), Array.from({ length: 3 }, () => listArgs.join(' ')));
});

test('worktree list stops after three commondir failures with the last error', { skip }, async (t) => {
  const last = commondirFailure('.git/worktrees/third');
  const fx = makePureFixture(t, [commondirFailure('.git/worktrees/first'), commondirFailure('worktrees/second'), last]);
  await fx.assertFails(fx.repo, listArgs, last);
  assert.equal(fx.calls().length, 3);
});

test('worktree list stops at an unrelated failure after a commondir failure', { skip }, async (t) => {
  const fx = makePureFixture(t, [commondirFailure('.git/worktrees/peer'), unrelated]);
  await fx.assertFails(fx.repo, listArgs, unrelated);
  assert.equal(fx.calls().length, 2);
});
