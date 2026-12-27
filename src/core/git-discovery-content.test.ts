import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  clearSyncTurnGitCache, computeChangedScope, tryExecGitSyncInProcess, tryListWorkingChangedFilesFast, tryListWorktreeFilesFast,
} from './git.js';
import { withAmbientEnv } from './signing-env.js';

const tracked = 'a/tracked.txt';
const ignored = 'a/ignored.txt';
const visible = 'visible.txt';
const excluding = '[core] excludesFile = ../rules\n';
const extension = '[extensions]\n\tworktreeConfig = true\n';

function place(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-discovery-content-')));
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
  place(join(repo, tracked), 'one\ntwo\n');
  for (const path of [ignored, visible]) place(join(repo, path), 'one\n');
  place(join(root, 'rules'), 'ignored.txt\n');
  place(join(root, 'settings'), '[core]\n\texcludesFile = ../rules\n');
  const config = join(repo, '.git', 'config');
  const base = readFileSync(config, 'utf8');
  return {
    repo,
    configure: (shared: string, worktree = ''): void => {
      place(config, `${base}${shared}`);
      place(join(repo, '.git', 'config.worktree'), worktree);
      clearSyncTurnGitCache();
    },
    index: () => readFileSync(join(repo, '.git', 'index')),
    status: () => git('status', '--porcelain', '-z', '--untracked-files=all'),
    list: (mode: 'untracked' | 'cached-and-others') => withAmbientEnv(env, () => tryListWorktreeFilesFast(repo, mode)),
    changed: () => withAmbientEnv(env, () => tryListWorkingChangedFilesFast(repo)),
    scope: () => withAmbientEnv(env, () => computeChangedScope(repo)),
  };
}

async function observe<T>(t: TestContext, repo: string, run: () => T | Promise<T>) {
  const original = fs.readFileSync;
  const candidates = new Map([ignored, visible].map((path) => [join(repo, path), path] as const));
  const reads: string[] = [];
  const mocked = t.mock.method(fs, 'readFileSync', (...args: unknown[]): unknown => {
    const path = candidates.get(String(args[0]));
    if (path !== undefined) reads.push(path);
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  try {
    const result = await run();
    return { result, reads: reads.sort() };
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

test('an active exclusion setting leaves untracked contents unopened before discovery is handed to native Git', async (t) => {
  const { repo, configure, index, status, list, changed } = makeFixture(t);
  const before = index();
  const cases: ReadonlyArray<readonly [label: string, shared: string, worktree?: string]> = [
    ['separate lines', '[core]\n\texcludesFile = ../rules\n'],
    ['inline', excluding],
    ['adjacent sections', `[user] ${excluding}`],
    ['include', '[include] path = ../../settings\n'],
    ['inline worktree', extension, excluding],
    ['adjacent worktree', extension, `[user] ${excluding}`],
    ['multiline worktree', extension, '[core]\n\texcludesFile = ../rules\n'],
  ];
  const discoveries: ReadonlyArray<readonly [string, () => unknown]> = [
    ['untracked', () => list('untracked')],
    ['cached and others', () => list('cached-and-others')],
    ['changed', changed],
    ['status', status],
  ];
  for (const [label, shared, worktree] of cases) {
    configure(shared, worktree);
    for (const [name, run] of discoveries) {
      assert.deepEqual(await observe(t, repo, run), { result: undefined, reads: [] }, `${label}: ${name}`);
    }
  }
  assert.deepEqual(index(), before);
});

test('settings without an exclusion keep reading visible untracked contents in process', async (t) => {
  const { repo, configure, status, list, changed } = makeFixture(t);
  const reads = [ignored, visible];
  for (const [shared, worktree] of [['', excluding], [extension, '[user]\n\tname = test\n']] as const) {
    configure(shared, worktree);
    assert.deepEqual(await observe(t, repo, () => list('untracked')), { result: [ignored, visible], reads });
    assert.deepEqual(await observe(t, repo, changed), { result: [ignored, tracked, visible], reads });
    assert.deepEqual(await observe(t, repo, status), {
      result: ` M ${tracked}\0?? ${ignored}\0?? ${visible}\0`, reads,
    });
  }
});

test('changed scope opens only untracked files that literal repository rules leave visible', async (t) => {
  const { repo, configure, scope } = makeFixture(t);
  place(join(repo, '.git', 'info', 'exclude'), 'ignored.txt\n');
  configure('');
  const filtered = await observe(t, repo, scope);
  assert.deepEqual(filtered.result.changedFiles, [tracked, visible]);
  assert.deepEqual([...filtered.result.changedLines], [
    [tracked, [{ start: 2, end: 2 }]],
    [visible, [{ start: 1, end: 1 }]],
  ]);
  assert.deepEqual(filtered.reads, [visible]);

  rmSync(join(repo, visible));
  configure(excluding);
  const trackedOnly = await observe(t, repo, scope);
  assert.deepEqual(trackedOnly.result.changedFiles, [tracked]);
  assert.deepEqual([...trackedOnly.result.changedLines], [[tracked, [{ start: 2, end: 2 }]]]);
  assert.deepEqual(trackedOnly.reads, []);
});
