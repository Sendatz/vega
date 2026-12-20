import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { resolveRepoStateDir } from './core/cache.js';
import { tryExecGitSyncInProcess } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';

export const suppressed = '// eslint-disable-next-line\nexport const value = 2;\n';
export const finding = {
  line: 1,
  ruleId: 'eslint-disable-next-line',
  tool: 'suppression',
  message: 'Added a eslint-disable-next-line directive',
  fixHint: 'Fix the underlying issue or narrow the rule for this project.',
};

const shortTmpBase = process.platform !== 'win32' && statSync('/tmp', { throwIfNoEntry: false })?.isDirectory()
  ? realpathSync('/tmp')
  : realpathSync(tmpdir());

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  const fast = tryExecGitSyncInProcess(cwd, args, env);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}

export function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(shortTmpBase, 'svega-fix-fb-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  for (const dir of [repo, home, join(home, '.claude'), join(home, '.codex')]) mkdirSync(dir);
  initCommittedGitRepo(repo, { 'value.js': 'export const value = 1;\n' }, 'init');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  const run = async (...args: string[]) => runCliInProcess(
    ['--cwd', repo, '--home', home, ...args],
    { cwd: repo, env, timeoutMs: 60_000 },
  );
  const commitTaskChange = (content: string) => {
    const commonDir = realpathSync(git(repo, env, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
    const worktree = store.items[0].binding.worktreeRoot as string;
    writeFileSync(join(worktree, 'value.js'), content);
    git(worktree, env, 'commit', '-am', 'change value');
  };
  return { run, commitTaskChange };
}
