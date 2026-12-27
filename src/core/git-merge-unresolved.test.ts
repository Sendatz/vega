import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

interface Versions {
  readonly base: string;
  readonly main: string;
  readonly topic: string;
}

const updates: Readonly<Record<string, readonly string[]>> = {
  merge: ['merge', '-q', '--no-edit', 'main'],
  cherryPick: ['cherry-pick', '-q', 'main'],
  rebase: ['rebase', '-q', 'main'],
};
const mergeTree = ['merge-tree', '--write-tree', 'topic', 'main'];
const oneLine: Versions = { base: 'base\n', main: 'from main\n', topic: 'from the topic\n' };
const threeLines: Versions = {
  base: 'first\nbase\nlast\n',
  main: 'first\nfrom main\nlast\n',
  topic: 'first\nfrom the topic\nlast\n',
};

function makeFixture(t: TestContext, format: 'sha1' | 'sha256', versions: Versions) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-merge-unresolved-')));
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
  const git = (...args: readonly string[]) => tryExecGitSyncInProcess(
    repo,
    ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    env,
  );
  const text = (): string => readFileSync(join(repo, 'only.txt'), 'utf8');
  const commit = (message: string, content: string): string => {
    writeFileSync(join(repo, 'only.txt'), content);
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message }));
    assert.ok(sha !== undefined);
    return sha;
  };
  const checkout = () => ({
    text: text(),
    git: ['index', 'HEAD', 'refs/heads/main', 'refs/heads/topic'].map((name) => readFileSync(join(repo, '.git', name), 'base64')),
  });
  const state = () => ({ ...checkout(), paths: readdirSync(repo, { recursive: true }).map(String).sort() });

  assert.equal(git('init', '-q', '-b', 'main', `--object-format=${format}`), '');
  const base = commit('base', versions.base);
  commit('main', versions.main);
  assert.equal(git('checkout', '-q', '-b', 'topic', base), '');
  const topic = commit('topic', versions.topic);
  return { repo, git, topic, text, checkout, state };
}

for (const [label, format, versions] of [
  ['a one-line SHA-1 file', 'sha1', oneLine],
  ['a three-line SHA-1 file', 'sha1', threeLines],
  ['a one-line SHA-256 file', 'sha256', oneLine],
] as const) {
  test(`competing changes to ${label} reach native Git with nothing changed`, (t) => {
    const { git, state } = makeFixture(t, format, versions);
    const before = state();
    assert.equal(before.text, versions.topic);
    for (const [name, args] of Object.entries({ ...updates, plainMerge: ['merge', 'main'], mergeTree })) {
      assert.equal(git(...args), undefined, name);
      assert.deepEqual(state(), before, name);
    }
  });
}

test('separate changes to the only file still merge and replay in process', (t) => {
  const { repo, git, topic, text, checkout } = makeFixture(t, 'sha1', {
    base: 'one\ntwo\nthree\nfour\nfive\n',
    main: 'one\ntwo\nthree\nfour\nfive from main\n',
    topic: 'one from the topic\ntwo\nthree\nfour\nfive\n',
  });
  const before = checkout();
  assert.match(git(...mergeTree) ?? '', /^[0-9a-f]{40}\n$/);
  assert.deepEqual(checkout(), before);

  for (const [name, args] of Object.entries(updates)) {
    assert.equal(git(...args), '', name);
    assert.equal(text(), 'one from the topic\ntwo\nthree\nfour\nfive from main\n', name);
    assert.notEqual(readFileSync(join(repo, '.git', 'refs', 'heads', 'topic'), 'utf8').trim(), topic, name);
    assert.equal(existsSync(join(repo, '.git', 'MERGE_HEAD')), false, name);
    assert.equal(git('reset', '-q', '--hard', topic), '', name);
    assert.equal(text(), before.text, name);
  }
});
