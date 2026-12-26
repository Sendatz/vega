import assert from 'node:assert/strict';
import fs, {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  computeChangedScope, enterGitCliTurnScope, leaveGitCliTurnScope, tryCommitAllLooseSync, tryExecGitSyncInProcess,
  tryListWorkingChangedFilesFast, tryListWorktreeFilesFast, tryWriteSnapshotTreeInProcess,
} from './git.js';
import { withAmbientEnv } from './signing-env.js';

const tracked = 'tmp/tracked.txt';
const ignored = 'tmp/ignored.txt';
const visible = 'visible.txt';
const status = ['status', '--porcelain', '--untracked-files=all'];
const worktreeSettings = '[extensions]\n\tworktreeConfig = true\n';
const inlineRule = '[core] excludesFile = rules\n';
const adjacentRule = '[user][core] excludesFile = rules\n';
const multilineRule = '[core]\n\texcludesFile = rules\n';
const include = '[include]\n\tpath = rules.inc\n';

function place(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, 1_700_000_000, 1_700_000_000);
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-repo-ignore-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const common = join(repo, '.git');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(root, 'home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  mkdirSync(repo);
  assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main'], env), undefined);
  place(join(repo, tracked), 'one\n');
  const head = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'base' }));
  assert.ok(head !== undefined);
  place(join(repo, tracked), 'one\ntwo\n');
  for (const path of [ignored, visible]) place(join(repo, path), 'one\n');
  const config = join(common, 'config');
  const plain = readFileSync(config, 'utf8');
  const configure = (text: string): void => place(config, `${plain}${text}`);
  const git = (cwd: string, ...args: string[]): string | undefined => tryExecGitSyncInProcess(cwd, args, env);
  const list = (cwd: string, mode: 'untracked' | 'cached-and-others' = 'untracked') =>
    withAmbientEnv(env, () => tryListWorktreeFilesFast(cwd, mode));
  const stored = () => ({
    index: readFileSync(join(common, 'index')),
    head: readFileSync(join(common, 'refs', 'heads', 'main'), 'utf8'),
    objects: readdirSync(join(common, 'objects'), { recursive: true }).map(String).sort(),
  });
  const assertDeferred = async (label: string): Promise<void> => {
    const before = stored();
    assert.equal(await list(repo), undefined, label);
    assert.equal(await list(repo, 'cached-and-others'), undefined, label);
    assert.equal(await withAmbientEnv(env, () => tryListWorkingChangedFilesFast(repo)), undefined, label);
    assert.equal(git(repo, ...status), undefined, label);
    assert.equal(await withAmbientEnv(env, () => tryWriteSnapshotTreeInProcess(repo)), undefined, label);
    assert.equal(withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'change' })), undefined, label);
    assert.equal(git(repo, 'add', '-A'), undefined, label);
    assert.equal(git(repo, 'add', '--', ignored), undefined, label);
    for (const flags of ['-fd', '-qfd']) assert.equal(git(repo, 'clean', flags), undefined, `${label}: ${flags}`);
    for (const path of [ignored, visible]) assert.equal(existsSync(join(repo, path)), true, `${label}: ${path}`);
    assert.deepEqual(stored(), before, label);
  };
  return { root, repo, common, env, head, configure, git, list, assertDeferred };
}

test('ignore settings in repository or worktree config leave every untracked decision to native Git', async (t) => {
  const { common, configure, assertDeferred } = makeFixture(t);
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['inline repository rule', inlineRule, ''],
    ['adjacent repository rule', adjacentRule, ''],
    ['multiline repository rule', multilineRule, ''],
    ['inline worktree rule', worktreeSettings, inlineRule],
    ['multiline worktree rule', worktreeSettings, multilineRule],
    ['worktree include', worktreeSettings, include],
  ];
  for (const [label, repository, worktree] of cases) {
    configure(repository);
    place(join(common, 'config.worktree'), worktree);
    await assertDeferred(label);
  }
});

test('settings changed after a snapshot in the same turn apply despite equal length and time', async (t) => {
  const { repo, common, env, configure, assertDeferred } = makeFixture(t);
  place(join(common, 'config.worktree'), inlineRule);
  for (const setting of [inlineRule, multilineRule, include, worktreeSettings]) {
    configure(`#${'x'.repeat(setting.length - 2)}\n`);
    enterGitCliTurnScope();
    try {
      const tree = await withAmbientEnv(env, () => tryWriteSnapshotTreeInProcess(repo));
      assert.match(tree ?? '', /^[0-9a-f]{40}$/, setting);
      configure(setting);
      await assertDeferred(setting);
    } finally {
      leaveGitCliTurnScope();
    }
  }
});

test('only the active worktree settings affect a linked checkout', async (t) => {
  const { root, repo, common, head, configure, list } = makeFixture(t);
  const linked = join(root, 'linked');
  const admin = join(common, 'worktrees', 'linked');
  place(join(admin, 'gitdir'), `${join(linked, '.git')}\n`);
  place(join(admin, 'commondir'), '../..\n');
  place(join(admin, 'HEAD'), `${head}\n`);
  mkdirSync(linked);
  writeFileSync(join(admin, 'index'), readFileSync(join(common, 'index')));
  place(join(linked, '.git'), `gitdir: ${admin}\n`);
  place(join(linked, tracked), 'one\n');
  place(join(linked, ignored), 'one\n');
  configure(worktreeSettings);

  place(join(admin, 'config.worktree'), inlineRule);
  assert.deepEqual(await list(repo), [ignored, visible]);
  assert.equal(await list(linked), undefined);

  rmSync(join(admin, 'config.worktree'));
  place(join(common, 'config.worktree'), inlineRule);
  assert.equal(await list(repo), undefined);
  assert.deepEqual(await list(linked), [ignored]);
});

test('ordinary settings and tracked edits stay in process', async (t) => {
  const { repo, common, env, configure, git, list } = makeFixture(t);
  const worktreeConfig = join(common, 'config.worktree');
  place(worktreeConfig, inlineRule);
  assert.deepEqual(await list(repo), [ignored, visible], 'worktree settings are not enabled');

  configure(worktreeSettings);
  place(worktreeConfig, '[user]\n\tname = test\n');
  assert.deepEqual(await list(repo, 'cached-and-others'), [ignored, tracked, visible]);
  const scope = await withAmbientEnv(env, () => computeChangedScope(repo));
  assert.deepEqual(scope.changedFiles, [ignored, tracked, visible]);
  assert.deepEqual([...scope.changedLines], [
    [ignored, [{ start: 1, end: 1 }]],
    [tracked, [{ start: 2, end: 2 }]],
    [visible, [{ start: 1, end: 1 }]],
  ]);

  configure('');
  place(join(repo, '.gitignore'), 'ignored.txt\n');
  assert.deepEqual(await list(repo), ['.gitignore', visible]);
  place(join(repo, '.gitignore'), `ignored.txt\n!/${ignored}\n`);
  assert.equal(await list(repo), undefined, 're-included path');
  rmSync(join(repo, '.gitignore'));

  assert.equal(git(repo, 'clean', '-qfd'), '');
  for (const path of [ignored, visible]) assert.equal(existsSync(join(repo, path)), false, path);
  configure(inlineRule);
  assert.equal(git(repo, ...status), ` M ${tracked}\n`);
  const commit = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'change', onlyTracked: true }));
  assert.match(commit ?? '', /^[0-9a-f]{40}$/);
  assert.deepEqual(await list(repo), []);
});

test('directory settings defer listing and snapshots without opening them as files', async (t) => {
  const { repo, common, configure, env } = makeFixture(t);
  configure(worktreeSettings);
  const reads = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    const opened: string[] = [];
    for (const name of ['config.worktree', 'config']) {
      const path = join(common, name);
      rmSync(path, { force: true });
      mkdirSync(path);
      const start = reads.mock.callCount();
      assert.equal(await withAmbientEnv(env, () => tryListWorkingChangedFilesFast(repo)), undefined);
      assert.equal(await withAmbientEnv(env, () => tryWriteSnapshotTreeInProcess(repo)), undefined);
      if (reads.mock.calls.slice(start).some((call) => call.arguments[0] === path)) opened.push(name);
      rmSync(path, { recursive: true });
    }
    assert.deepEqual(opened, []);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});
