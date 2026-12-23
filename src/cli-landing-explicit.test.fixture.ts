import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type test from 'node:test';
import { initCommittedGitRepo, runCliInProcess, linkHostTools } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';

export interface Run { readonly code: number; readonly stdout: string; readonly stderr: string }

function write(root: string, path: string, content: string): void {
  writeFileSync(join(root, path), content);
}

export const lib = (n: number) => `export function value() {\n  return ${n};\n}\n`;
export const caller = (extra = '') => `import { value } from './lib.mjs';\n\nexport const doubled = () => value() * 2;\n${extra}`;
export const notes = () => `${Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
const libTest = "import test from 'node:test';\nimport { value } from './lib.mjs';\ntest('value', () => { if (value() !== 2) throw new Error('value'); });\n";

const shimDir = mkdtempSync(join(tmpdir(), 'svega-landing-explicit-gh-'));
process.once('exit', () => {
  try { rmSync(shimDir, { recursive: true, force: true }); } catch {}
});
const shim = { fake: join(shimDir, 'gh'), unavailable: join(shimDir, 'gh-unavailable') };
writeFileSync(shim.fake, `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
bin_dir="\${0%/*}"
root_dir="\${bin_dir%/*}"
read -r branch < "$root_dir/branch" || [ -n "$branch" ]
if [ -f "$root_dir/repo/.git/refs/heads/$branch" ]; then
  read -r head < "$root_dir/repo/.git/refs/heads/$branch" || [ -n "$head" ]
else
  head="$(git rev-parse "refs/heads/$branch")"
fi
if [ -f "$root_dir/repo/.git/refs/remotes/origin/release" ]; then
  read -r trunk < "$root_dir/repo/.git/refs/remotes/origin/release" || [ -n "$trunk" ]
else
  trunk="$(git rev-parse refs/remotes/origin/release)"
fi
if [ "$1" = "api" ]; then
  case "$2" in
    repos/lab/repo/branches/release)
      printf '{"name":"release","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}' "$trunk" ;;
    'repos/lab/repo/rules/branches/release?per_page=100')
      printf '[[]]' ;;
    graphql)
      printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]' "$head" ;;
    *) exit 1 ;;
  esac
elif [ "$1" = "repo" ]; then
  printf '{"defaultBranchRef":{"name":"release","target":{"oid":"%s"}},"nameWithOwner":"lab/repo","url":"https://github.com/lab/repo"}' "$trunk"
elif [ "$2" = "view" ]; then
  printf '{"number":42,"state":"OPEN","baseRefName":"release","baseRefOid":"%s","headRefOid":"%s","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}]}' "$trunk" "$head"
else
  exit 1
fi
`, { mode: 0o755 });
writeFileSync(shim.unavailable, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

function linkGh(root: string, target: string): void {
  const ghTarget = join(root, 'bin', 'gh');
  rmSync(ghTarget, { force: true });
  symlinkSync(target, ghTarget);
}

export async function reviewedTask(t: test.TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-landing-explicit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const toolBin = join(root, 'tools');
  const origin = join(root, 'origin.git');
  for (const dir of [repo, home, bin, toolBin]) mkdirSync(dir);
  const tools = linkHostTools(toolBin);
  const env: NodeJS.ProcessEnv = {
    ...tools,
    PATH: `${bin}${delimiter}${tools.PATH}`,
    TMPDIR: root,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (cwd: string, ...args: string[]): string => {
    const fast = tryExecGitSyncInProcess(cwd, args, env);
    if (fast !== undefined) return fast.trim();
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  };
  linkGh(root, shim.fake);
  initCommittedGitRepo(repo, {
    'lib.mjs': lib(1),
    'caller.mjs': caller(),
    'notes.txt': notes(),
  }, 'init');
  git(root, 'init', '-b', 'main', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin.replaceAll('\\', '/'));
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'push', 'origin', 'main:refs/heads/release');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const run = (...args: string[]): Promise<Run> =>
    runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 90_000 });
  const succeed = async (...args: string[]): Promise<Run> => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result;
  };
  const added = await succeed('task', 'add', 'Change value', '--change', '--owner', 'implementer');
  const worktree = /^Worktree {2}(.+)$/m.exec(added.stdout)?.[1];
  assert.ok(worktree, added.stdout);
  const branch = git(worktree, 'symbolic-ref', '--short', 'HEAD');
  writeFileSync(join(root, 'branch'), branch);
  const valueTapProbe = `PATH=/usr/bin:/bin
if grep -Eq '^  return [12];$' lib.mjs; then
  printf "TAP version 13\\n# Subtest: value\\nok 1 - value\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: value\\nnot ok 1 - value\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: 'unexpected value'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;
  if (process.platform !== 'win32') {
    await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', '/bin/sh', '-c', valueTapProbe);
  } else {
    await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap', '--input-type=module', '-e',
      "import test from 'node:test'; import assert from 'node:assert/strict'; import * as lib from './lib.mjs'; test('value', () => { assert.equal(typeof lib.value, 'function'); assert.ok([1, 2].includes(lib.value())); });");
  }
  write(worktree, 'lib.mjs', lib(2));
  write(worktree, 'lib.test.mjs', libTest);
  if (tryCommitAllLooseSync(worktree, { message: 'change value' }) === undefined) {
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-m', 'change value');
  }
  git(worktree, 'push', 'origin', branch);
  await succeed('task', 'run-checks', 'task-1');
  await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified value() returns 2');
  const trunkCommit = (files: Readonly<Record<string, string>>): string => {
    for (const [path, content] of Object.entries(files)) write(repo, path, content);
    const fast = tryCommitAllLooseSync(repo, { message: 'trunk change' });
    if (fast === undefined) {
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'trunk change');
    }
    git(repo, 'push', 'origin', 'HEAD:refs/heads/release');
    return git(repo, 'rev-parse', 'origin/release');
  };
  const update = (): void => {
    git(worktree, 'merge', '--no-edit', 'origin/release');
    git(worktree, 'push', '-f', 'origin', branch);
  };
  const checkMerge = () => run('task', 'check-merge', 'task-1', '--trunk', 'origin/release');
  const stateDir = resolveRepoStateDir(join(repo, '.git'), env);
  const items = async () =>
    (JSON.parse(readFileSync(defaultWorkStorePath(stateDir), 'utf8')) as { items: Array<{ stage: string; rebases: number }> }).items;
  return {
    run,
    succeed,
    trunkCommit,
    update,
    checkMerge,
    items,
    useUnavailableGh: () => linkGh(root, shim.unavailable),
    git: (...args: string[]) => git(worktree, ...args),
    repoGit: (...args: string[]) => git(repo, ...args),
  };
}
