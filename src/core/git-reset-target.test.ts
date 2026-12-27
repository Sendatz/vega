import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const reset = ['reset', '-q', '--hard'];

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-reset-target-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  for (const dir of [repo, home]) mkdirSync(dir);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  const git = (...args: readonly string[]) => tryExecGitSyncInProcess(repo, args, env);
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const read = (path: string): string => readFileSync(join(repo, path), 'utf8');
  const commit = (text: string): string => {
    write('tracked.txt', text);
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: text.trim() }));
    assert.ok(sha !== undefined);
    return sha;
  };
  assert.equal(git('init', '-q', '-b', 'topic', '--object-format=sha1'), '');
  const base = commit('base\n');
  const tip = commit('tip\n');
  write('.git/refs/heads/nested/branch', `${base}\n`);

  const editLocally = (): void => {
    write('tracked.txt', 'staged edit\n');
    assert.equal(git('add', '--', 'tracked.txt'), '');
    write('tracked.txt', 'later unstaged edit\n');
  };
  const state = () => ({
    paths: readdirSync(repo, { recursive: true }).map(String).sort(),
    tracked: read('tracked.txt'),
    git: ['index', 'HEAD', 'refs/heads/topic'].map((name) => readFileSync(join(repo, '.git', name), 'base64')),
  });
  const assertAt = (sha: string, label: string): void => {
    assert.equal(read('tracked.txt'), sha === tip ? 'tip\n' : 'base\n', label);
    assert.equal(read('.git/refs/heads/topic'), `${sha}\n`, label);
    assert.equal(read('.git/HEAD'), 'ref: refs/heads/topic\n', label);
  };
  return { repo, base, tip, git, write, read, editLocally, state, assertAt };
}

test('a hard reset leaves everything alone while its target also names a file or folder', (t) => {
  const { repo, base, tip, git, write, read, editLocally, state, assertAt } = makeFixture(t);
  const cases = [
    { target: 'topic', occupant: 'topic', sha: tip },
    { target: 'HEAD', occupant: 'HEAD/kept.txt', sha: tip },
    { target: 'HEAD~1', occupant: 'HEAD~1', sha: base },
    { target: 'nested/branch', occupant: 'nested/branch/kept.txt', sha: base },
    { target: 'refs/heads/topic', occupant: 'refs/heads/topic', sha: tip },
    { target: base, occupant: base, sha: base },
  ];
  for (const { target, occupant, sha } of cases) {
    write('.git/refs/heads/topic', `${tip}\n`);
    editLocally();
    write(occupant, 'kept\n');
    const before = state();
    for (const args of [['reset', '--hard', target], [...reset, target]]) {
      assert.equal(git(...args), undefined, args.join(' '));
      assert.deepEqual(state(), before, args.join(' '));
      assert.equal(read(occupant), 'kept\n', args.join(' '));
    }
    rmSync(join(repo, occupant.split('/')[0] ?? occupant), { recursive: true });
    assert.equal(git(...reset, target), '', target);
    assertAt(sha, target);
  }
});

test('a hard reset with no target or an unambiguous one still finishes beside a file named HEAD', (t) => {
  const { base, tip, git, write, read, editLocally, assertAt } = makeFixture(t);
  write('HEAD', 'kept\n');
  write('topic.txt', 'kept\n');
  for (const [target, sha] of [[[], tip], [['topic'], tip], [['nested/branch'], base]] as const) {
    const label = ['reset', ...target].join(' ');
    editLocally();
    assert.equal(git(...reset, ...target), '', label);
    assertAt(sha, label);
    assert.equal(read('HEAD'), 'kept\n', label);
    assert.equal(read('topic.txt'), 'kept\n', label);
  }
  const besideFile = 'reset nested/branch beside a file named nested';
  write('nested', 'kept\n');
  write('.git/refs/heads/topic', `${tip}\n`);
  editLocally();
  assert.equal(git(...reset, 'nested/branch'), '', besideFile);
  assertAt(base, besideFile);
  assert.equal(read('nested'), 'kept\n', besideFile);
});

test('a hard reset with a separator goes to native Git unchanged', (t) => {
  const { git, write, editLocally, state } = makeFixture(t);
  editLocally();
  write('topic', 'kept\n');
  const before = state();
  for (const args of [['--'], ['topic', '--'], ['--', 'topic']]) {
    assert.equal(git(...reset, ...args), undefined, args.join(' '));
    assert.deepEqual(state(), before, args.join(' '));
  }
});

test('a hard reset goes to native Git when its target names a broken link or an unreadable path', (t) => {
  const { repo, git, editLocally, state } = makeFixture(t);
  editLocally();
  const targets = ['topic', 'nested/branch'];
  const assertDeferred = (): void => {
    const before = state();
    for (const target of targets) {
      assert.equal(git(...reset, target), undefined, target);
      assert.deepEqual(state(), before, target);
    }
  };
  for (const target of targets) mkdirSync(join(repo, target), { recursive: true });
  assertDeferred();
  for (const name of ['topic', 'nested']) rmSync(join(repo, name), { recursive: true });
  if (process.platform !== 'win32') {
    symlinkSync('missing', join(repo, 'topic'));
    symlinkSync('nested', join(repo, 'nested'));
    assertDeferred();
  }
});
