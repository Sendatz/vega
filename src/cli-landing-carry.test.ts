import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { copyDirSync, ensureDir, resolveCacheRoot } from './core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from './core/git.js';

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

function commitPatchId(cwd: string, head: string): string {
  const patch = execFileSync('git', ['show', '--format=', '--no-ext-diff', head], {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
  });
  return execFileSync('git', ['patch-id', '--stable'], { cwd, env: gitEnv, input: patch, encoding: 'utf8' })
    .trim()
    .split(/\s+/)[0] ?? '';
}

function write(root: string, path: string, content: string): void {
  writeFileSync(join(root, path), content);
}

const lib = (n: number, extra = '') => `export function value() {\n  return ${n};\n}\n${extra}`;
const caller = (extra = '') => `import { value } from './lib.mjs';\n\nexport const doubled = () => value() * 2;\n${extra}`;
const notes = (marks: Readonly<Record<number, string>> = {}) =>
  `${Array.from({ length: 10 }, (_, i) => `line ${i + 1}${marks[i + 1] ?? ''}`).join('\n')}\n`;
const libTest = "import test from 'node:test';\nimport { value } from './lib.mjs';\ntest('value', () => { if (value() !== 2) throw new Error('value'); });\n";

let sharedLandingCarryGhShim: string | undefined;

function installFakeGh(root: string): void {
  if (sharedLandingCarryGhShim === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'svega-landing-carry-gh-'));
    process.once('exit', () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    });
    const shim = join(dir, 'gh');
    writeFileSync(shim, `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
bin_dir="\${0%/*}"
root_dir="\${bin_dir%/*}"
read -r branch < "$root_dir/branch" || [ -n "$branch" ]
if [ -d .git ]; then gd=.git
elif [ -f .git ]; then
  IFS=' ' read -r _ rawgd < .git || [ -n "$rawgd" ]
  if [ -f "$rawgd/commondir" ]; then read -r cd < "$rawgd/commondir" || [ -n "$cd" ]; gd="$rawgd/$cd"; else gd="$rawgd"; fi
else gd=''; fi
if [ -n "$gd" ] && [ -f "$gd/refs/heads/$branch" ]; then read -r head < "$gd/refs/heads/$branch" || [ -n "$head" ]; else head="$(git rev-parse "refs/heads/$branch")"; fi
if [ -n "$gd" ] && [ -f "$gd/refs/remotes/origin/main" ]; then read -r trunk < "$gd/refs/remotes/origin/main" || [ -n "$trunk" ]; else trunk="$(git rev-parse "refs/remotes/origin/main")"; fi
if [ "$1" = "api" ]; then
  case "$2" in
    repos/lab/repo/branches/main)
      printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}' "$trunk" ;;
    'repos/lab/repo/rules/branches/main?per_page=100')
      printf '[[]]' ;;
    graphql)
      printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]' "$head" ;;
    *) exit 1 ;;
  esac
elif [ "$1" = "repo" ]; then
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"lab/repo","url":"https://github.com/lab/repo"}' "$trunk"
elif [ "$2" = "view" ]; then
  printf '{"number":42,"state":"OPEN","baseRefName":"main","baseRefOid":"%s","headRefOid":"%s","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}]}' "$trunk" "$head"
else
  exit 1
fi
`, { mode: 0o755 });
    sharedLandingCarryGhShim = shim;
  }
  const ghTarget = join(root, 'bin', 'gh');
  rmSync(ghTarget, { force: true });
  symlinkSync(sharedLandingCarryGhShim, ghTarget);
}

interface Run { readonly code: number; readonly stdout: string; readonly stderr: string }

interface ReviewedTemplate {
  readonly root: string;
  readonly b0: string;
  readonly branch: string;
  readonly relWorktree: string;
}

const reviewedTemplates = new Map<boolean, Promise<ReviewedTemplate>>();
process.on('exit', () => {
  for (const pending of reviewedTemplates.values()) {
    void pending.then((tpl) => {
      try { rmSync(tpl.root, { recursive: true, force: true }); } catch {}
    }, () => undefined);
  }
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
  installFakeGh(root);
  return join(root, relWt);
}

async function buildReviewedTemplate(cacheRoot: string, overlap: boolean): Promise<ReviewedTemplate> {
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-landing-carry-tpl-')));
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
  installFakeGh(root);
  initCommittedGitRepo(repo, {
    'lib.mjs': lib(1),
    'caller.mjs': caller(),
    'notes.txt': notes(),
  }, 'init');
  git(root, 'init', '-b', 'main', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const b0 = git(repo, 'rev-parse', 'HEAD');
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
  if (process.platform !== 'win32') {
    await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', '/bin/sh', '-c', valueTapProbe);
  } else {
    await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '--test-reporter=tap', '--input-type=module', '-e',
      "import test from 'node:test'; import assert from 'node:assert/strict'; import * as lib from './lib.mjs'; test('value', () => { assert.equal(typeof lib.value, 'function'); assert.ok([1, 2].includes(lib.value())); });");
  }
  write(worktree, 'lib.mjs', lib(2));
  write(worktree, 'lib.test.mjs', libTest);
  if (overlap) write(worktree, 'notes.txt', notes({ 2: ' (task)' }));
  if (tryCommitAllLooseSync(worktree, { message: 'change value' }) === undefined) {
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-m', 'change value');
  }
  git(worktree, 'push', 'origin', branch);
  await succeed('task', 'run-checks', 'task-1');
  await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified value() returns 2');
  return { root, b0, branch, relWorktree: relative(root, worktree) };
}

async function reviewedTask(t: test.TestContext, overlap = false) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  let pending = reviewedTemplates.get(overlap);
  if (pending === undefined) {
    pending = buildReviewedTemplate(cacheRoot, overlap);
    reviewedTemplates.set(overlap, pending);
  }
  const tpl = await pending;
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-landing-base-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = cloneTemplateRoot(tpl, root);
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const { b0, branch } = tpl;
  const env: NodeJS.ProcessEnv = {
    ...gitEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${gitEnv.PATH}`,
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
    git(repo, 'push', 'origin', 'main');
    return fast ?? git(repo, 'rev-parse', 'origin/main');
  };
  const commit = (files: Readonly<Record<string, string>>, message: string): string => {
    for (const [path, content] of Object.entries(files)) write(worktree, path, content);
    const fast = tryCommitAllLooseSync(worktree, { message });
    if (fast === undefined) {
      git(worktree, 'add', '-A');
      git(worktree, 'commit', '-m', message);
    }
    git(worktree, 'push', '-f', 'origin', branch);
    return fast ?? git(worktree, 'rev-parse', 'HEAD');
  };
  const update = (mode: 'merge' | 'rebase'): void => {
    if (mode === 'merge') git(worktree, 'merge', '--no-edit', 'origin/main');
    else git(worktree, 'rebase', 'origin/main');
    git(worktree, 'push', '-f', 'origin', branch);
  };
  const checkMerge = () => run('task', 'check-merge', 'task-1', '--trunk', 'origin/main');
  const rereview = async (): Promise<Run> => {
    const checks = await succeed('task', 'run-checks', 'task-1');
    await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer2', '--evidence', 'verified updated head');
    return checks;
  };
  return {
    b0,
    repo,
    worktree,
    run,
    succeed,
    trunkCommit,
    commit,
    update,
    checkMerge,
    rereview,
    git: (...args: string[]) => git(worktree, ...args),
    repoGit: (...args: string[]) => git(repo, ...args),
    repoWrite: (path: string, content: string) => write(repo, path, content),
  };
}


test('a carried verdict stays pinned and valid on two observations after unrelated trunk movement', async (t) => {
  const task = await reviewedTask(t);
  const before = await task.succeed('task', 'status', '--json');
  const beforeItems = JSON.parse(before.stdout) as { items: Array<{ gate?: { headSha: string } }> };
  const originalGateHead = beforeItems.items[0]?.gate?.headSha;
  assert.ok(originalGateHead);
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update('merge');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 0, `${observed.stdout}\n${observed.stderr}`);
    assert.match(observed.stdout, /^Trunk impact: merge$/m);
    assert.match(observed.stdout, /Verdict carried by stable patch ID/);
  }
  const after = await task.succeed('task', 'status', '--json');
  const afterItems = JSON.parse(after.stdout) as { items: Array<{ stage: string; rebases: number; gate?: { headSha: string } }> };
  assert.equal(afterItems.items[0]?.stage, 'review-passed');
  assert.equal(afterItems.items[0]?.rebases, 1);
  assert.equal(afterItems.items[0]?.gate?.headSha, originalGateHead);
});

test('a second review for the same PR on another head invalidates the pinned gate', async (t) => {
  const task = await reviewedTask(t);
  const original = await task.checkMerge();
  assert.equal(original.code, 0, `${original.stdout}\n${original.stderr}`);

  const originalHead = task.git('rev-parse', 'HEAD');
  task.repoGit('checkout', '-b', 'alternate', task.b0);
  task.repoWrite('caller.mjs', caller("export const tripled = () => value() * 3;\n"));
  task.repoGit('add', 'caller.mjs');
  task.repoGit('commit', '-m', 'change caller');
  const alternateBase = task.repoGit('rev-parse', 'HEAD');
  task.repoGit('cherry-pick', originalHead);
  const alternateHead = task.repoGit('rev-parse', 'HEAD');
  assert.equal(commitPatchId(task.repo, alternateHead), commitPatchId(task.repo, originalHead));
  task.repoGit('checkout', '--detach', alternateHead);

  const recorded = await task.succeed(
    'pr', 'record-review', '--pr', 'work:task-1', '--owner', 'implementer', '--verifier', 'second-verifier',
    '--decision', 'pass', '--summary', 'reviewed a different head', '--evidence', 'reviewed alternate head',
    '--head', alternateHead, '--base', alternateBase,
  );
  assert.match(recorded.stdout, /Recorded pass verdict for work:task-1/);
  task.repoGit('checkout', 'main');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
    assert.doesNotMatch(observed.stdout, /^Trunk impact: merge$/m);
  }
  const after = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(after.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});

test('a carried verdict is withheld when incorporated trunk changed a tested caller', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.update('merge');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
    assert.match(`${observed.stdout}\n${observed.stderr}`, /Fresh independent verification is required|in stage in-progress/);
  }
  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
  await task.rereview();
  const reviewed = await task.checkMerge();
  assert.equal(reviewed.code, 0, `${reviewed.stdout}\n${reviewed.stderr}`);
  assert.match(reviewed.stdout, /^Trunk impact: merge$/m);
});

test('a carried verdict is withheld after the branch content changes', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  task.update('merge');
  task.commit({ 'lib.mjs': lib(3) }, 'change after carry');

  for (let index = 0; index < 2; index += 1) {
    const observed = await task.checkMerge();
    assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
  }
  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});

test('a carried verdict is withheld when trunk changes policy', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ '.svega.json': '{"policyPreset":"off"}\n' });
  task.update('merge');

  const observed = await task.checkMerge();
  assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
  const status = await task.succeed('task', 'status', '--json');
  const items = JSON.parse(status.stdout) as { items: Array<{ stage: string; rebases: number }> };
  assert.equal(items.items[0]?.stage, 'in-progress');
  assert.equal(items.items[0]?.rebases, 0);
});

test('a reviewed verdict is withheld when the bound worktree checks out a different HEAD', async (t) => {
  for (const scenario of ['after-carry', 'without-carry', 'carry-without-remote-update'] as const) {
    await t.test(scenario, async (subtest) => {
      const task = await reviewedTask(subtest);
      if (scenario !== 'without-carry') {
        task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
        task.update('rebase');
        const carried = await task.checkMerge();
        assert.equal(carried.code, 0, `${carried.stdout}\n${carried.stderr}`);
        assert.match(carried.stdout, /^Trunk impact: merge$/m);
      }

      task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
      task.git('checkout', '--detach', 'HEAD');
      task.git('merge', '--no-edit', 'origin/main');
      if (scenario !== 'carry-without-remote-update') {
        task.git('push', 'origin', 'HEAD:refs/heads/svega/task-1');
      }

      for (let index = 0; index < 2; index += 1) {
        const observed = await task.checkMerge();
        assert.equal(observed.code, 1, `${observed.stdout}\n${observed.stderr}`);
        assert.match(`${observed.stdout}\n${observed.stderr}`, /Fresh independent verification is required|in stage in-progress/);
        assert.doesNotMatch(observed.stdout, /^Trunk impact: merge$/m);
        const next = await task.run('task', 'next', 'task-1', '--trunk', 'origin/main');
        assert.doesNotMatch(next.stdout, /svega task merge task-1/);
      }

      const status = await task.succeed('task', 'status', '--json');
      const items = JSON.parse(status.stdout) as { items: Array<{ stage: string }> };
      assert.equal(items.items[0]?.stage, 'in-progress');
    });
  }
});

test('a detached checkout of the bound task head keeps its verdict valid', async (t) => {
  const task = await reviewedTask(t);
  task.git('checkout', '--detach', 'HEAD');

  const observed = await task.checkMerge();
  assert.equal(observed.code, 0, `${observed.stdout}\n${observed.stderr}`);
  assert.match(observed.stdout, /^Trunk impact: merge$/m);
});
