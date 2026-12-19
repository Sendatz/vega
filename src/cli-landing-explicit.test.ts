import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { copyDirSync, ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';

const gitEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
  TMPDIR: process.env.TMPDIR,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, ...args: string[]): string {
  const fast = tryExecGitSyncInProcess(cwd, args, gitEnv);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
}

function write(root: string, path: string, content: string): void {
  writeFileSync(join(root, path), content);
}

const lib = (n: number) => `export function value() {\n  return ${n};\n}\n`;
const caller = (extra = '') => `import { value } from './lib.mjs';\n\nexport const doubled = () => value() * 2;\n${extra}`;
const notes = () => `${Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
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

interface Run { readonly code: number; readonly stdout: string; readonly stderr: string }

interface ReviewedTemplate {
  readonly root: string;
  readonly branch: string;
  readonly relWorktree: string;
}

let reviewedTemplate: Promise<ReviewedTemplate> | undefined;
process.on('exit', () => {
  void reviewedTemplate?.then((tpl) => {
    try { rmSync(tpl.root, { recursive: true, force: true }); } catch {}
  }, () => undefined);
});

function sha256Prefix(input: string, len: number): string {
  return createHash('sha256').update(input).digest('hex').slice(0, len);
}

function cloneTemplateRoot(tpl: ReviewedTemplate, root: string): string {
  copyDirSync(tpl.root, root);
  const hashMap = new Map<string, string>();
  const oldCandidates = [
    join(tpl.root, 'repo'),
    join(tpl.root, 'repo', '.git'),
    join(tpl.root, tpl.relWorktree),
    join(tpl.root, 'repo', '.git', 'worktrees', basename(tpl.relWorktree)),
  ];
  for (const oldPath of oldCandidates) {
    const newPath = join(root, relative(tpl.root, oldPath));
    for (const len of [12, 16]) {
      const oldH = sha256Prefix(oldPath, len);
      const newH = sha256Prefix(newPath, len);
      if (oldH !== newH) hashMap.set(oldH, newH);
    }
  }
  const renameDirsBottomUp = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = join(dir, entry.name);
      renameDirsBottomUp(full);
      const mapped = hashMap.get(entry.name);
      if (mapped !== undefined) {
        renameSync(full, join(dir, mapped));
      }
    }
  };
  renameDirsBottomUp(join(root, 'cache'));
  let relWt = tpl.relWorktree;
  for (const [oldH, newH] of hashMap) relWt = relWt.replaceAll(oldH, newH);
  const rewriteFiles = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'objects' || entry.name === 'index') continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        rewriteFiles(full);
      } else if (st.isFile() && st.size > 0 && st.size < 262_144) {
        const buf = readFileSync(full);
        if (buf.includes(0)) continue;
        let text = buf.toString('utf8');
        let changed = false;
        if (text.includes(tpl.root)) {
          text = text.replaceAll(tpl.root, root);
          changed = true;
        }
        for (const [oldH, newH] of hashMap) {
          if (text.includes(oldH)) {
            text = text.replaceAll(oldH, newH);
            changed = true;
          }
        }
        if (changed) writeFileSync(full, text);
      }
    }
  };
  rewriteFiles(root);
  linkGh(root, shim.fake);
  return join(root, relWt);
}

async function buildReviewedTemplate(cacheRoot: string): Promise<ReviewedTemplate> {
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-landing-explicit-tpl-')));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const origin = join(root, 'origin.git');
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  const env: NodeJS.ProcessEnv = {
    ...gitEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${gitEnv.PATH}`,
  };
  linkGh(root, shim.fake);
  initCommittedGitRepo(repo, {
    'lib.mjs': lib(1),
    'caller.mjs': caller(),
    'notes.txt': notes(),
  }, 'init');
  git(root, 'init', '-b', 'main', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'push', 'origin', 'main:refs/heads/release');
  git(repo, 'fetch', 'origin');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const succeed = async (...args: string[]): Promise<Run> => {
    const result = await runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 90_000 });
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
  await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', '/bin/sh', '-c', valueTapProbe);
  write(worktree, 'lib.mjs', lib(2));
  write(worktree, 'lib.test.mjs', libTest);
  if (tryCommitAllLooseSync(worktree, { message: 'change value' }) === undefined) {
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-m', 'change value');
  }
  git(worktree, 'push', 'origin', branch);
  await succeed('task', 'run-checks', 'task-1');
  await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified value() returns 2');
  return { root, branch, relWorktree: relative(root, worktree) };
}

async function reviewedTask(t: test.TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  reviewedTemplate ??= buildReviewedTemplate(cacheRoot);
  const tpl = await reviewedTemplate;
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-landing-explicit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = cloneTemplateRoot(tpl, root);
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const { branch } = tpl;
  const env: NodeJS.ProcessEnv = {
    ...gitEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${join(root, 'bin')}${delimiter}${gitEnv.PATH}`,
  };
  const run = (...args: string[]): Promise<Run> =>
    runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 90_000 });
  const succeed = async (...args: string[]): Promise<Run> => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result;
  };
  const trunkCommit = (files: Readonly<Record<string, string>>): string => {
    for (const [path, content] of Object.entries(files)) write(repo, path, content);
    const fast = tryCommitAllLooseSync(repo, { message: 'trunk change' });
    if (fast === undefined) {
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'trunk change');
    }
    git(repo, 'push', 'origin', 'HEAD:refs/heads/release');
    git(repo, 'fetch', 'origin');
    return git(repo, 'rev-parse', 'origin/release');
  };
  const update = (): void => {
    git(worktree, 'merge', '--no-edit', 'origin/release');
    git(worktree, 'push', '-f', 'origin', branch);
  };
  const checkMerge = () => run('task', 'check-merge', 'task-1', '--trunk', 'origin/release');
  const stateDir = resolveRepoStateDir(realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')), env);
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

test('a carried verdict compares a moved review head against the explicit landing trunk', async (t) => {
  const task = await reviewedTask(t);
  const originalDefaultTrunk = task.repoGit('rev-parse', 'origin/main');
  const explicitTrunk = task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update();
  const head = task.git('rev-parse', 'HEAD');
  assert.notEqual(task.git('merge-base', head, 'origin/main'), head);
  assert.equal(task.repoGit('rev-parse', 'origin/release'), explicitTrunk);
  assert.equal(task.repoGit('rev-parse', 'origin/main'), originalDefaultTrunk);

  for (let index = 0; index < 2; index += 1) {
    const result = await task.checkMerge();
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /^Trunk impact: merge$/m);
    assert.match(result.stdout, /Verdict carried by stable patch ID/);
  }

  const [item] = await task.items();
  assert.equal(item?.stage, 'review-passed');
  assert.equal(item?.rebases, 1);
});

test('an invalid explicit landing trunk does not fall back to the default trunk', async (t) => {
  const task = await reviewedTask(t);
  const result = await task.run('task', 'check-merge', 'task-1', '--trunk', 'origin/missing');
  assert.notEqual(result.code, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /origin\/missing|Could not resolve/);
  const [item] = await task.items();
  assert.equal(item?.stage, 'review-passed');
});

test('a moved head with a changed caller is not carried on the explicit landing trunk', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.update();
  for (let index = 0; index < 2; index += 1) {
    const result = await task.checkMerge();
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(`${result.stdout}\n${result.stderr}`, /Fresh independent verification is required|in stage in-progress/);
  }
});

test('a moved head with changed policy is not carried on the explicit landing trunk', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ '.svega.json': '{"policyPreset":"off"}\n' });
  task.update();
  const result = await task.checkMerge();
  assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
  const [item] = await task.items();
  assert.equal(item?.stage, 'in-progress');
  assert.equal(item?.rebases, 0);
});

test('an explicit trunk containing the head does not replace default ancestry when remote control is unavailable', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update();
  const head = task.git('rev-parse', 'HEAD');
  task.git('push', 'origin', 'HEAD:refs/heads/release');
  task.git('fetch', 'origin');
  assert.equal(task.git('merge-base', head, 'origin/release'), head);
  assert.notEqual(task.git('merge-base', head, 'origin/main'), head);
  task.useUnavailableGh();
  const result = await task.run('task', 'check-merge', 'task-1', '--trunk', 'origin/release');
  assert.notEqual(result.code, 0);
  const [item] = await task.items();
  assert.notEqual(item?.stage, 'merged');
});
