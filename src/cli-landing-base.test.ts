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
import { requiredCiFixture } from './core/required-ci.test.fixture.js';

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

const lib = (n: number, extra = '') => `export function value() {\n  return ${n};\n}\n${extra}`;
const caller = (extra = '') => `import { value } from './lib.mjs';\n\nexport const doubled = () => value() * 2;\n${extra}`;
const notes = (marks: Readonly<Record<number, string>> = {}) =>
  `${Array.from({ length: 10 }, (_, i) => `line ${i + 1}${marks[i + 1] ?? ''}`).join('\n')}\n`;
const libTest = "import test from 'node:test';\nimport { value } from './lib.mjs';\ntest('value', () => { if (value() !== 2) throw new Error('value'); });\n";

let sharedLandingBaseGhShim: string | undefined;

function installFakeGh(root: string): void {
  const apiHelper = join(root, 'gh-api.cjs');
  writeFileSync(apiHelper, `const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const branch = fs.readFileSync(${JSON.stringify(join(root, 'branch'))}, 'utf8').trim();
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const head = git('rev-parse', branch);
const trunk = git('rev-parse', 'origin/main');
const requiredCiFixture = (${requiredCiFixture.toString()});
const res = requiredCiFixture(args, { repo: 'lab/repo', branch: 'main', head, trunk });
if (res !== undefined) { process.stdout.write(JSON.stringify(res)); process.exit(0); }
process.exit(1);
`);
  if (sharedLandingBaseGhShim === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'svega-landing-base-gh-'));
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
if [ "$#" -ge 2 ] && [ "$1" = api ]; then
  for a in "$@"; do
    case "$a" in --hostname|--hostname=*) exec '${process.execPath}' "$root_dir/gh-api.cjs" "$@" ;; esac
  done
  if [ "$#" -eq 2 ] && [ "$2" = 'repos/lab/repo/branches/main' ]; then
    printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}' "$trunk"
    exit 0
  fi
  if [ "$#" -eq 4 ] && [ "$2" = 'repos/lab/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then
    printf '[[]]'
    exit 0
  fi
  if [ "$#" -eq 12 ] && [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=lab' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ]; then
    case "$6" in
      query=*)
        set -f
        old_ifs="$IFS"
        IFS=' \t\r\n'
        norm_q=''
        for w in \${6#query=}; do norm_q="\${norm_q:+$norm_q }$w"; done
        IFS="$old_ifs"
        set +f
        if [ "$norm_q" = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }' ]; then
          printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]' "$head"
          exit 0
        fi
        ;;
    esac
  fi
  exit 1
fi
if [ "$#" -eq 4 ] && [ "$1" = repo ] && [ "$2" = view ] && [ "$3" = --json ] && [ "$4" = 'defaultBranchRef,nameWithOwner,url' ]; then
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"lab/repo","url":"https://github.com/lab/repo"}' "$trunk"
  exit 0
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = "$branch" ] && [ "$4" = --json ]; then
  case "$5" in
    'number,state,headRefOid')
      printf '{"number":42,"state":"OPEN","headRefOid":"%s"}' "$head"; exit 0 ;;
    'number,headRefName,baseRefName,headRefOid')
      printf '{"number":42,"headRefName":"%s","baseRefName":"main","headRefOid":"%s"}' "$branch" "$head"; exit 0 ;;
    'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup')
      printf '{"number":42,"state":"OPEN","headRefOid":"%s","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$head"; exit 0 ;;
  esac
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = 42 ] && [ "$4" = --json ]; then
  case "$5" in
    'state,mergedAt,baseRefName,headRefOid,baseRefOid'|'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup')
      printf '{"number":42,"state":"OPEN","baseRefName":"main","baseRefOid":"%s","headRefOid":"%s","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$trunk" "$head"; exit 0 ;;
    'state,mergedAt,baseRefName,headRefOid,mergeCommit')
      printf '{"number":42,"state":"OPEN","baseRefName":"main","headRefOid":"%s","mergedAt":null,"mergeCommit":null}' "$head"; exit 0 ;;
  esac
fi
exit 1
`, { mode: 0o755 });
    sharedLandingBaseGhShim = shim;
  }
  const ghTarget = join(root, 'bin', 'gh');
  rmSync(ghTarget, { force: true });
  symlinkSync(sharedLandingBaseGhShim, ghTarget);
}

interface Run { readonly code: number; readonly stdout: string; readonly stderr: string }

interface BaseReviewedTemplate {
  readonly root: string;
  readonly b0: string;
  readonly branch: string;
  readonly relWorktree: string;
}

const baseReviewedTemplates = new Map<string, Promise<BaseReviewedTemplate>>();
process.on('exit', () => {
  for (const pending of baseReviewedTemplates.values()) {
    void pending.then((tpl) => {
      try { rmSync(tpl.root, { recursive: true, force: true }); } catch {}
    }, () => undefined);
  }
});

function sha256PrefixBase(input: string, len: number): string {
  return createHash('sha256').update(input).digest('hex').slice(0, len);
}

function cloneBaseTemplateRoot(tpl: BaseReviewedTemplate, root: string): string {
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
      const oldH = sha256PrefixBase(oldPath, len);
      const newH = sha256PrefixBase(newPath, len);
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

async function buildBaseReviewedTemplate(cacheRoot: string, overlap: boolean, pinBase: boolean): Promise<BaseReviewedTemplate> {
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-landing-base-tpl-')));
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
  const added = await succeed('task', 'add', 'Change value', '--change', '--owner', 'implementer', ...(pinBase ? ['--base', b0] : []));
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

async function reviewedTask(t: test.TestContext, overlap = false, pinBase = false) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const templateKey = `${overlap}:${pinBase}`;
  let pending = baseReviewedTemplates.get(templateKey);
  if (pending === undefined) {
    pending = buildBaseReviewedTemplate(cacheRoot, overlap, pinBase);
    baseReviewedTemplates.set(templateKey, pending);
  }
  const tpl = await pending;
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-landing-base-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = cloneBaseTemplateRoot(tpl, root);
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
  return { b0, worktree, run, succeed, trunkCommit, commit, update, checkMerge, rereview, git: (...args: string[]) => git(worktree, ...args) };
}

type Task = Awaited<ReturnType<typeof reviewedTask>>;

// Trunk changes a caller (T1), the branch takes it, adds a follow-up commit, and is checked and reviewed again.
async function updatedAndReviewed(task: Task, mode: 'merge' | 'rebase') {
  const t1 = task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  const before = await task.checkMerge();
  assert.equal(before.code, 1, `${before.stdout}${before.stderr}`);
  assert.match(before.stdout, /^Trunk impact: check-merge-result$/m);
  task.update(mode);
  const head = task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'adapt after testing the combined tree');
  const status = await task.succeed('task', 'status');
  assert.match(status.stdout, /In progress \(Patch changed/);
  const checks = await task.rereview();
  return { t1, head, checks };
}

for (const mode of ['merge', 'rebase'] as const) {
  test(`a follow-up commit after ${mode} of newer trunk is gated, reviewed and landed against the trunk merge base`, async (t) => {
    const task = await reviewedTask(t);
    const { t1, head, checks } = await updatedAndReviewed(task, mode);
    assert.match(checks.stdout, new RegExp(`Base: ${t1}`));
    assert.ok(checks.stdout.includes(`\`git diff ${t1}...${head}\``), checks.stdout);

    const landed = await task.checkMerge();
    assert.equal(landed.code, 0, `${landed.stdout}\n${landed.stderr}`);
    assert.match(landed.stdout, /^Trunk impact: merge$/m);
    assert.match(landed.stdout, /^- Verdict matches the current head\.$/m);

    const listed = await task.succeed('pr', 'list-reviews', '--json');
    const records = JSON.parse(listed.stdout) as Array<Record<string, unknown>>;
    const record = records.filter((entry) => entry.prRef === '42').at(-1);
    assert.ok(record, listed.stdout);
    assert.equal(record.baseSha, t1);
    assert.equal(record.headSha, head);
  });
}

test('a rebase-required task passes check-merge after rebase, re-checks and a fresh review', async (t) => {
  const task = await reviewedTask(t, true);
  task.trunkCommit({ 'notes.txt': notes({ 9: ' (trunk)' }) });
  const blocked = await task.checkMerge();
  assert.match(blocked.stdout, /^Trunk impact: rebase-required$/m);
  task.update('rebase');
  await task.rereview();
  const landed = await task.checkMerge();
  assert.equal(landed.code, 0, `${landed.stdout}\n${landed.stderr}`);
  assert.match(landed.stdout, /^Trunk impact: merge$/m);
});

test('a content change after the re-review invalidates it', async (t) => {
  const task = await reviewedTask(t);
  await updatedAndReviewed(task, 'merge');
  task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 2;\n') }, 'edit after review');
  const status = await task.succeed('task', 'status');
  assert.match(status.stdout, /Patch changed/);
  const stale = await task.checkMerge();
  assert.equal(stale.code, 1, `${stale.stdout}\n${stale.stderr}`);
  assert.match(stale.stderr, /Cannot check merge for task-1 in stage in-progress/);
});

test('trunk moving again after the re-review still reports its impact', async (t) => {
  const callerTask = await reviewedTask(t);
  await updatedAndReviewed(callerTask, 'merge');
  callerTask.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\nexport const quadrupled = () => value() * 4;\n") });
  const impacted = await callerTask.checkMerge();
  assert.equal(impacted.code, 1, `${impacted.stdout}\n${impacted.stderr}`);
  assert.match(impacted.stdout, /^Trunk impact: check-merge-result$/m);
  assert.match(impacted.stdout, /^Changed callers: caller\.mjs$/m);
});

test('trunk moving again with an unrelated file after the re-review still merges', async (t) => {
  const task = await reviewedTask(t);
  await updatedAndReviewed(task, 'merge');
  task.trunkCommit({ 'unrelated.txt': 'unrelated\n' });
  const landed = await task.checkMerge();
  assert.equal(landed.code, 0, `${landed.stdout}\n${landed.stderr}`);
  assert.match(landed.stdout, /^Trunk impact: merge$/m);
});

test('a branch that did not take the newer trunk keeps the registered base', async (t) => {
  const task = await reviewedTask(t);
  task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
  task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'follow-up without updating');
  const checks = await task.succeed('task', 'run-checks', 'task-1');
  assert.match(checks.stdout, new RegExp(`Base: ${task.b0}`));
});

test('a fixed review base mismatch explains the checked and landing bases', async (t) => {
  for (const followUp of [false, true]) {
    const task = await reviewedTask(t, false, true);
    const landingBaseSha = task.trunkCommit({ 'caller.mjs': caller("export const tripled = () => value() * 3;\n") });
    const first = await task.run('task', 'check-merge', 'task-1', '--trunk', 'origin/main', '--json');
    assert.equal(JSON.parse(first.stdout).impact.action, 'check-merge-result');
    task.update('merge');
    if (followUp) task.commit({ 'lib.mjs': lib(2, 'export const VALUE_SCALE = 1;\n') }, 'adapt after combined check');
    await task.succeed('task', 'status');
    await task.rereview();

    for (const action of ['check-merge', 'merge']) {
      const args = ['task', action, 'task-1', '--trunk', 'origin/main'];
      const jsonResult = await task.run(...args, '--json');
      const report = JSON.parse(jsonResult.stdout);
      const textResult = await task.run(...args);
      assert.equal(jsonResult.code, 1, jsonResult.stdout);
      assert.equal(textResult.code, 1, textResult.stdout);
      assert.equal(report.impact.action, 'blocked-no-verdict');
      assert.equal(report.item.gate.baseSha, task.b0);
      assert.equal(report.item.binding.baseRef, task.b0);
      assert.deepEqual(report.baseMismatch, {
        kind: 'pinned-base-mismatch',
        checkedBaseSha: task.b0,
        landingBaseSha,
        recovery: report.baseMismatch.recovery,
      });
      assert.ok(report.baseMismatch.recovery.length > 20);
      assert.ok(textResult.stdout.includes(task.b0));
      assert.ok(textResult.stdout.includes(landingBaseSha));
      assert.ok(textResult.stdout.includes(report.baseMismatch.recovery));
    }
  }
});
