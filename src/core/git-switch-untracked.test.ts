import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { clearSyncTurnGitCache, tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const tracked = 'a/tracked.txt';
const ignored = 'a/ignored.txt';
const visible = 'visible.txt';

function place(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function makeFixture(t: TestContext, format: 'sha1' | 'sha256') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-switch-untracked-')));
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
  const commit = (text: string): string => {
    place(join(repo, tracked), text);
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'Save' }));
    assert.ok(sha !== undefined);
    return sha;
  };
  assert.equal(git('init', '-q', '-b', 'main', `--object-format=${format}`), '');
  const base = commit('one\n');
  commit('two\n');
  place(join(repo, '.git', 'refs', 'heads', 'side'), `${base}\n`);
  place(join(repo, '.git', 'info', 'exclude'), 'ignored.txt\n');
  clearSyncTurnGitCache();
  const state = () => ['.git/HEAD', '.git/index', tracked].map((path) => readFileSync(join(repo, path), 'base64'));
  return { repo, git, state };
}

function observe(t: TestContext, repo: string, run: () => string | undefined) {
  const original = fs.readFileSync;
  const candidates = new Map([tracked, ignored, visible].map((path) => [join(repo, path), path] as const));
  const reads = new Set<string>();
  const mocked = t.mock.method(fs, 'readFileSync', (...args: unknown[]): unknown => {
    const path = candidates.get(String(args[0]));
    if (path !== undefined) reads.add(path);
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  try {
    return { result: run(), reads };
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const format of ['sha1', 'sha256'] as const) {
  test(`a ${format} branch switch leaves untracked files unopened before it is handed to native Git`, (t) => {
    const { repo, git, state } = makeFixture(t, format);
    const before = state();
    const cases = [
      { args: ['switch', '-q', 'side'], untracked: visible },
      { args: ['checkout', '-q', 'side'], untracked: ignored },
      { args: ['switch', '-q', '--detach', 'side'], untracked: visible },
    ];
    for (const { args, untracked } of cases) {
      const label = `${args.join(' ')} with ${untracked}`;
      place(join(repo, untracked), 'keep\n');
      const { result, reads } = observe(t, repo, () => git(...args));
      assert.equal(result, undefined, label);
      assert.equal(reads.has(untracked), false, label);
      assert.deepEqual(state(), before, label);
      assert.equal(readFileSync(join(repo, untracked), 'utf8'), 'keep\n', label);
      rmSync(join(repo, untracked));
    }

    place(join(repo, tracked), 'dirty\n');
    const dirty = state();
    const rejected = observe(t, repo, () => git('switch', '-q', 'side'));
    assert.equal(rejected.result, undefined);
    assert.equal(rejected.reads.has(tracked), true);
    assert.deepEqual(state(), dirty);

    place(join(repo, tracked), 'two\n');
    const switched = observe(t, repo, () => git('switch', '-q', 'side'));
    assert.equal(switched.result, '');
    assert.equal(switched.reads.has(tracked), true);
    assert.equal(readFileSync(join(repo, tracked), 'utf8'), 'one\n');
    assert.equal(readFileSync(join(repo, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/side\n');
  });
}
