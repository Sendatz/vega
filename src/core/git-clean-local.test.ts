import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryListWorktreeFilesFast } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const tracked = 'a/b/tracked.txt';
const ignored = 'a/b/ignored.txt';
const visible = 'visible.txt';

function place(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, 1_700_000_000, 1_700_000_000);
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-clean-local-')));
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
  const git = (...args: string[]) => tryExecGitSyncInProcess(repo, args, env);
  assert.notEqual(git('init', '-q', '-b', 'main'), undefined);
  place(join(repo, tracked), 'one\n');
  assert.equal(git('add', '--', tracked), '');
  assert.equal(git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'), '');
  const fill = () => {
    for (const path of [ignored, visible]) place(join(repo, path), 'one\n');
  };
  const present = () => [tracked, ignored, visible].filter((path) => existsSync(join(repo, path)));
  fill();
  return { root, repo, env, git, fill, present };
}

test('clean honors an ignore setting added by a config edit of equal length and time', async (t) => {
  const { root, repo, env, git, fill, present } = makeFixture(t);
  const config = join(repo, '.git', 'config');
  const base = readFileSync(config, 'utf8');
  const excluding = '[core]\n\texcludesFile = ../rules\n';
  place(join(root, 'rules'), 'ignored.txt\n');
  place(join(repo, '.git', 'rules.inc'), excluding);
  place(join(repo, '.git', 'config.worktree'), excluding);
  const edits = [
    excluding,
    '[core] excludesFile = ../rules\n',
    '[user] [core] excludesFile = ../rules\n',
    '[include]\n\tpath = rules.inc\n',
    '[extensions]\n\tworktreeConfig = true\n',
  ];
  for (const edit of edits) {
    place(config, `${base}#${'x'.repeat(edit.length - 2)}\n`);
    assert.equal(git('clean', '-qfd'), '', edit);
    assert.deepEqual(present(), [tracked], edit);
    fill();
    assert.deepEqual(await withAmbientEnv(env, () => tryListWorktreeFilesFast(repo, 'untracked')), [ignored, visible], edit);
    place(config, `${base}${edit}`);
    for (const flags of ['-fd', '-qfd']) {
      assert.equal(git('clean', flags), undefined, `${edit}: ${flags}`);
      assert.deepEqual(present(), [tracked, ignored, visible], `${edit}: ${flags}`);
    }
  }
});

test('clean removes nothing before a nested ignore file sends it to native Git', (t) => {
  const { repo, git, present } = makeFixture(t);
  const early = join(repo, '0.txt');
  place(early, 'one\n');
  place(join(repo, 'a/b/.gitignore'), '*.txt\n!visible.txt\n');
  for (const flags of ['-fd', '-qfd']) {
    assert.equal(git('clean', flags), undefined, flags);
    assert.equal(existsSync(early), true, flags);
    assert.deepEqual(present(), [tracked, ignored, visible], flags);
  }
});

test('clean with an ordinary profile still removes untracked files in process', (t) => {
  const { repo, git, fill, present } = makeFixture(t);
  const config = join(repo, '.git', 'config');
  place(config, `${readFileSync(config, 'utf8')}[user]\n\tname = test\n`);
  const removed = git('clean', '-fd');
  assert.deepEqual(removed?.split('\n').sort(), ['', `Removing ${ignored}`, `Removing ${visible}`]);
  assert.deepEqual(present(), [tracked]);
  fill();
  place(join(repo, 'extra/deep/file.txt'), 'one\n');
  assert.equal(git('clean', '-qfd'), '');
  assert.equal(existsSync(join(repo, 'extra')), false);
  assert.deepEqual(present(), [tracked]);
  assert.equal(readFileSync(join(repo, tracked), 'utf8'), 'one\n');
});
