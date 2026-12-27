import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { inflateSync } from 'node:zlib';
import { clearSyncTurnGitCache, tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-merge-subject-')));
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
  const git = (args: readonly string[], globalConfig = '/dev/null') => tryExecGitSyncInProcess(
    repo,
    ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    { ...env, GIT_CONFIG_GLOBAL: globalConfig },
  );
  const gitPath = (name: string): string => join(repo, '.git', name);
  const read = (name: string): string => readFileSync(gitPath(name), 'utf8');
  const write = (name: string, text: string): void => {
    mkdirSync(dirname(gitPath(name)), { recursive: true });
    writeFileSync(gitPath(name), text);
    clearSyncTurnGitCache();
  };
  const commit = (name: string): string => {
    writeFileSync(join(repo, `${name}.txt`), `${name}\n`);
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: name }));
    assert.ok(sha !== undefined);
    return sha;
  };

  assert.equal(git(['init', '-q', '-b', 'main']), '');
  const base = commit('base');
  const feature = commit('feature');
  write('refs/heads/feature', `${feature}\n`);
  assert.equal(git(['checkout', '-q', '-b', 'start', base]), '');
  const tip = commit('own');
  const index = readFileSync(gitPath('index'));
  const place = (destination: string): string => {
    rmSync(join(repo, 'feature.txt'), { force: true });
    writeFileSync(gitPath('index'), index);
    const detached = destination === 'HEAD';
    const tipFile = detached ? 'HEAD' : `refs/heads/${destination}`;
    write(tipFile, `${tip}\n`);
    if (!detached) write('HEAD', `ref: ${tipFile}\n`);
    return tipFile;
  };
  const state = () => ({
    files: readdirSync(repo).sort(),
    objects: readdirSync(gitPath('objects'), { recursive: true }).map(String).sort(),
    index: readFileSync(gitPath('index'), 'base64'),
    refs: ['HEAD', 'refs/heads/topic', 'refs/heads/feature'].map(read),
  });
  return { root, repo, git, read, write, feature, tip, place, state };
}

test('automatic merge subjects match Git, and uncertain ones reach native Git with nothing changed', (t) => {
  const { root, repo, git, read, write, feature, tip, place, state } = makeFixture(t);
  const automatic = (target: string): readonly string[] => ['merge', '-q', '--no-edit', target];
  const assertMerged = (tipFile: string, tree: string, subject: string): void => {
    const sha = read(tipFile).trim();
    const raw = inflateSync(readFileSync(join(repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2)))).toString('utf8');
    const body = raw.slice(raw.indexOf('\0') + 1);
    assert.deepEqual(body.split('\n').slice(0, 3), [`tree ${tree}`, `parent ${tip}`, `parent ${feature}`], subject);
    assert.equal(body.slice(body.indexOf('\n\n') + 2), `${subject}\n`);
    assert.equal(readFileSync(join(repo, 'feature.txt'), 'utf8'), 'feature\n', subject);
    assert.equal(readFileSync(join(repo, 'own.txt'), 'utf8'), 'own\n', subject);
  };

  place('topic');
  write('refs/tags/v1', `${feature}\n`);
  write('refs/remotes/origin/feature', `${feature}\n`);
  write('refs/heads/alias', 'ref: refs/remotes/origin/feature\n');
  const before = state();
  for (const target of ['refs/tags/v1', 'origin/feature', 'alias']) {
    assert.equal(git(automatic(target)), undefined, target);
    assert.deepEqual(state(), before, target);
  }

  const localConfig = read('config');
  for (const setting of ['[merge]\n\tlog = true\n', '[branch "topic"]\n\tmergeOptions = --log\n']) {
    write('config', `${localConfig}${setting}`);
    assert.equal(git(automatic('feature')), undefined, setting);
    assert.deepEqual(state(), before, setting);
  }
  write('config', localConfig);

  const globalConfig = join(root, 'global-config');
  writeFileSync(globalConfig, '[merge]\n\tsuppressDest = other\n');
  assert.equal(git(automatic('feature'), globalConfig), undefined);
  assert.deepEqual(state(), before);

  const tree = (git(['merge-tree', '--write-tree', tip, feature]) ?? '').trim();
  assert.match(tree, /^[0-9a-f]{40}$/);
  assert.equal(git(['merge', '-q', '-m', 'chosen', 'feature'], globalConfig), '');
  assertMerged('refs/heads/topic', tree, 'chosen');

  for (const [destination, target, subject] of [
    ['main', 'feature', "Merge branch 'feature'"],
    ['master', feature, `Merge commit '${feature}'`],
    ['topic', 'feature', "Merge branch 'feature' into topic"],
    ['review/topic', 'refs/heads/feature', "Merge branch 'refs/heads/feature' into review/topic"],
    ['HEAD', feature, `Merge commit '${feature}' into HEAD`],
  ] as const) {
    const tipFile = place(destination);
    assert.equal(git(automatic(target)), '', subject);
    assertMerged(tipFile, tree, subject);
    assert.equal(existsSync(join(repo, '.git', 'MERGE_HEAD')), false, subject);
  }

  write('config', `${localConfig}[remote "team"]\n\turl = ../team.git\n\tfetch = +refs/heads/*:refs/remotes/team/*\n`);
  write('refs/remotes/team/feature', `${feature}\n`);
  write('refs/remotes/team/HEAD', 'ref: refs/remotes/team/feature\n');
  place('topic');
  const unmerged = state();
  for (const target of ['team/HEAD', 'origin/feature']) {
    assert.equal(git(automatic(target)), undefined, target);
    assert.deepEqual(state(), unmerged, target);
  }
  for (const [destination, target, subject] of [
    ['topic', 'team/feature', "Merge remote-tracking branch 'team/feature' into topic"],
    ['main', 'refs/remotes/team/feature', "Merge remote-tracking branch 'refs/remotes/team/feature'"],
  ] as const) {
    const tipFile = place(destination);
    assert.equal(git(automatic(target)), '', subject);
    assertMerged(tipFile, tree, subject);
    assert.equal(git(['status', '--porcelain']), '', subject);
  }

  write('refs/heads/team/feature', `${feature}\n`);
  const shadowedTip = place('topic');
  assert.equal(git(automatic('team/feature')), '');
  assertMerged(shadowedTip, tree, "Merge branch 'team/feature' into topic");
});
