import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { TestContext } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './core/git-reset-paths.test.fixture.js';
import { defaultWorkStorePath, workArtifactsDir } from './core/work.js';
import { envWithoutGh } from './work-cli.test.fixture.js';

export async function makeCheckedTask(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-scope-trigger-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(home);
  const offline = envWithoutGh({
    HOME: home,
    TMPDIR: root,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  }, root);
  const nodeBin = join(root, 'node-bin');
  mkdirSync(nodeBin);
  symlinkSync(process.execPath, join(nodeBin, 'node'));
  const env: NodeJS.ProcessEnv = {
    ...offline,
    PATH: [nodeBin, offline.PATH ?? ''].join(delimiter),
  };
  const git = (cwd: string, ...args: string[]) => {
    const fast = tryExecGitSyncInProcess(cwd, args, env);
    if (fast !== undefined) return fast.trim();
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  };
  const svega = async (...args: string[]) => {
    const res = await runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 60_000 });
    assert.equal(res.code, 0, `${args.join(' ')}\n${res.stdout}\n${res.stderr}`);
    return res.stdout;
  };

  initCommittedGitRepo(repo, {
    'notes.js': 'export const v = 1;\n',
    'old.txt': 'original file\n',
  }, 'init');
  await svega('task', 'add', 'Extend notes', '--change', '--expected-result', 'notes are extended', '--owner', 'implementer');
  if (process.platform !== 'win32') {
    await svega(
      'task', 'reproduce', 'task-1', '--accept-passing-base', '--', '/bin/sh', '-c',
      `PATH=/usr/bin:/bin; grep -Eq "export const v = [1-9]" notes.js && printf "TAP version 13\\n# Subtest: notes exports a positive integer\\nok 1 - notes exports a positive integer\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"`,
    );
  } else {
    await svega('task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '-e', `
      const assert = require('node:assert/strict');
      require('node:test')('notes exports a positive integer', async () => {
        const { v } = await import('./notes.js');
        assert.ok(Number.isInteger(v) && v > 0);
      });
    `);
  }

  const stateDir = resolveRepoStateDir(join(repo, '.git'), env);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(stateDir), 'utf8'));
  const worktree = String(store.items[0].binding.worktreeRoot);
  writeFileSync(join(worktree, 'notes.js'), 'export const v = 2;\nexport const a = 1;\nexport const b = 1;\nexport const c = 1;\nexport const d = 1;\nexport const e = 1;\n');
  writeFileSync(join(worktree, 'blob.bin'), Buffer.from([0, 1, 2, 0, 10, 10, 10]));
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-m', 'extend notes');

  return {
    runChecks: (...args: string[]) => svega('task', 'run-checks', 'task-1', ...args),
    runNext: (...args: string[]) => svega('task', 'next', ...args),
    readItem: () => JSON.parse(readFileSync(defaultWorkStorePath(stateDir), 'utf8')).items[0],
    readGateArtifact: () => JSON.parse(readFileSync(join(workArtifactsDir(stateDir, 'task-1'), 'gate.json'), 'utf8')),
    renameScopeFiles: () => {
      git(worktree, 'config', 'core.quotepath', 'false');
      git(worktree, 'mv', 'old.txt', 'new.txt');
      writeFileSync(join(worktree, '例.txt'), 'unicode file\n');
      git(worktree, 'add', '.');
      git(worktree, 'commit', '-m', 'rename and add files');
    },
    configurePinnedTwoLineRenameDiff: () => {
      git(worktree, 'reset', '--hard', 'HEAD~1');
      writeFileSync(join(worktree, 'notes.js'), 'export const v = 2;\n');
      git(worktree, 'mv', 'old.txt', 'new.txt');
      git(worktree, 'add', '.');
      git(worktree, 'commit', '-m', 'two-line change and rename');
    },
    addOtherTask: () => svega('task', 'add', 'Review other notes', '--change', '--expected-result', 'other notes are reviewed', '--owner', 'implementer'),
    disableRenameDetection: () => git(worktree, 'config', 'diff.renames', 'false'),
    mismatchStoredScopeRecord: () => {
      const storePath = defaultWorkStorePath(stateDir);
      const store = JSON.parse(readFileSync(storePath, 'utf8'));
      store.items[0].gate.scopeReview.baseSha = 'f'.repeat(40);
      writeFileSync(storePath, JSON.stringify(store));
    },
    mismatchStoredScopeCount: () => {
      const storePath = defaultWorkStorePath(stateDir);
      const store = JSON.parse(readFileSync(storePath, 'utf8'));
      store.items[0].gate.scopeReview.changedLineCount = 8;
      writeFileSync(storePath, JSON.stringify(store));
    },
  };
}
