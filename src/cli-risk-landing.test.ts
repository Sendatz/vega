import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { assessPatchRisk } from './cli-patch-risk.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseHeadSync } from './core/git.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';

const fixtureEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
  TMPDIR: process.env.TMPDIR,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

async function fixtureDir(t: test.TestContext, prefix: string): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function git(cwd: string, ...args: string[]): string {
  const fast = tryExecGitSyncInProcess(cwd, args, fixtureEnv);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', args, { cwd, env: fixtureEnv, encoding: 'utf8' }).trim();
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

let sharedRiskLandingGhShim: string | undefined;

function ensureSharedRiskLandingGhShim(): string {
  if (sharedRiskLandingGhShim !== undefined) return sharedRiskLandingGhShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-risk-landing-gh-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'gh');
  writeFileSync(shim, `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
bin_dir="\${0%/*}"
[ -f "$bin_dir/gh-state" ] || exit 1
{
  read -r log || [ -n "$log" ]
  read -r head || [ -n "$head" ]
  read -r trunk || [ -n "$trunk" ]
} < "$bin_dir/gh-state"
api_helper="$bin_dir/gh-api.cjs"
if [ "$#" -ge 2 ] && [ "$1" = api ]; then
  for a in "$@"; do
    case "$a" in --hostname|--hostname=*) exec '${process.execPath}' "$api_helper" "$@" ;; esac
  done
  if [ "$#" -eq 2 ] && [ "$2" = 'repos/org/repo/branches/main' ]; then
    printf '%s %s\\n' "$1" "$2" >> "$log"
    printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}' "$trunk"
    exit 0
  fi
  if [ "$#" -eq 4 ] && [ "$2" = 'repos/org/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then
    printf '%s %s\\n' "$1" "$2" >> "$log"
    printf '[[]]'
    exit 0
  fi
  if [ "$#" -eq 12 ] && [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=org' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ]; then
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
          printf '%s %s\\n' "$1" "$2" >> "$log"
          printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]' "$head"
          exit 0
        fi
        ;;
    esac
  fi
  exec '${process.execPath}' "$api_helper" "$@"
fi
branch=''
if [ -f .git ]; then
  IFS=' ' read -r _ gd < .git || true
  if [ -n "$gd" ] && [ -f "$gd/HEAD" ]; then
    read -r h < "$gd/HEAD" || true
    case "$h" in 'ref: refs/heads/'*) branch="\${h#ref: refs/heads/}" ;; esac
  fi
elif [ -f .git/HEAD ]; then
  read -r h < .git/HEAD || true
  case "$h" in 'ref: refs/heads/'*) branch="\${h#ref: refs/heads/}" ;; esac
fi
[ -n "$branch" ] || branch="$(git rev-parse --abbrev-ref HEAD)"
state='OPEN'; merged_at='null'; merge_commit='null'
if [ -f "$log" ]; then
  while IFS= read -r _line || [ -n "$_line" ]; do
    if [ "$_line" = 'pr merge' ]; then
      state='MERGED'; merged_at='"2026-01-01T06:00:00.000Z"'; merge_commit='{"oid":"${'9'.repeat(40)}"}'
      break
    fi
  done < "$log"
fi
log_call() { printf '%s %s\\n' "$1" "$2" >> "$log"; }
if [ "$#" -eq 4 ] && [ "$1" = repo ] && [ "$2" = view ] && [ "$3" = --json ] && [ "$4" = 'defaultBranchRef,nameWithOwner,url' ]; then
  log_call "$1" "$2"
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}' "$trunk"
  exit 0
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = "$branch" ] && [ "$4" = --json ]; then
  case "$5" in
    'number,state,headRefOid')
      log_call "$1" "$2"; printf '{"number":42,"state":"%s","headRefOid":"%s"}' "$state" "$head"; exit 0 ;;
    'number,headRefName,baseRefName,headRefOid')
      log_call "$1" "$2"; printf '{"number":42,"headRefName":"%s","baseRefName":"main","headRefOid":"%s"}' "$branch" "$head"; exit 0 ;;
    'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup')
      log_call "$1" "$2"; printf '{"number":42,"state":"%s","mergedAt":%s,"mergeCommit":%s,"headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$state" "$merged_at" "$merge_commit" "$head"; exit 0 ;;
  esac
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = 42 ] && [ "$4" = --json ]; then
  case "$5" in
    'state,mergedAt,baseRefName,headRefOid,baseRefOid')
      log_call "$1" "$2"; printf '{"number":42,"state":"%s","mergedAt":%s,"baseRefName":"main","baseRefOid":"%s","headRefOid":"%s"}' "$state" "$merged_at" "$trunk" "$head"; exit 0 ;;
    'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup')
      log_call "$1" "$2"; printf '{"number":42,"state":"%s","mergedAt":%s,"baseRefName":"main","baseRefOid":"%s","headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$state" "$merged_at" "$trunk" "$head"; exit 0 ;;
    'state,mergedAt,baseRefName,headRefOid,mergeCommit')
      log_call "$1" "$2"; printf '{"number":42,"state":"%s","mergedAt":%s,"mergeCommit":%s,"baseRefName":"main","headRefOid":"%s"}' "$state" "$merged_at" "$merge_commit" "$head"; exit 0 ;;
    'state,mergedAt,mergeCommit')
      log_call "$1" "$2"; printf '{"state":"%s","mergedAt":%s,"mergeCommit":%s}' "$state" "$merged_at" "$merge_commit"; exit 0 ;;
  esac
fi
if [ "$#" -eq 6 ] && [ "$1" = pr ] && [ "$2" = merge ] && [ "$3" = 42 ] && [ "$4" = --squash ] && [ "$5" = --match-head-commit ] && [ "$6" = "$head" ]; then
  log_call "$1" "$2"
  exit 0
fi
exec '${process.execPath}' "$api_helper" "$@"
`, { mode: 0o755 });
  sharedRiskLandingGhShim = shim;
  return shim;
}

function activateRiskFakeGh(bin: string, logFile: string, headSha: string, trunkSha: string): void {
  writeFileSync(join(bin, 'gh-api.cjs'), `const fs = require('node:fs');
const args = process.argv.slice(2);
const requiredCiFixture = (${requiredCiFixture.toString()});
const res = requiredCiFixture(args, { repo: 'org/repo', branch: 'main', head: ${JSON.stringify(headSha)}, trunk: ${JSON.stringify(trunkSha)} });
if (res !== undefined) {
  fs.appendFileSync(${JSON.stringify(logFile)}, args.slice(0, 2).join(' ') + '\\n');
  process.stdout.write(JSON.stringify(res));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(logFile)}, 'rejected ' + JSON.stringify(args.slice(0, 2)) + '\\n');
process.exit(1);
`);
  writeFileSync(join(bin, 'gh-state'), `${logFile}\n${headSha}\n${trunkSha}\n`);
}

function fixtureAssertion(baseFiles: Readonly<Record<string, string>>): string {
  if ('search.js' in baseFiles) return `
    const { empty } = await import('./search.js');
    assert.ok(empty === null || (Array.isArray(empty) && empty.length === 0));`;
  if ('large.js' in baseFiles) return `
    const files = ['./large.js', './moved.js'].filter(existsSync);
    const values = await Promise.all(files.map(async file => {
      const { value0, value150 } = await import(file);
      return [value0, value150];
    }));
    assert.deepEqual(values, [[0, 150]]);`;
  if ('.svega.json' in baseFiles) {
    const patterns = `const paths = JSON.parse(readFileSync('.svega.json', 'utf8')).guard.protectedPaths.map(rule => rule.pattern);`;
    if ('package-lock.json' in baseFiles) return String.raw`
      ${patterns}
      const locks = ['package-lock.json', 'old-lock.txt'].filter(existsSync).map(file => readFileSync(file, 'utf8'));
      assert.deepEqual([paths, locks], [['secrets/**'], ['{\n  "a": 1\n}\n']]);`;
    return `
      ${patterns}
      assert.deepEqual(paths, ['.env', 'secrets/']);`;
  }
  if ('src/secret.ts' in baseFiles) return String.raw`
    const text = readFileSync('src/secret.ts', 'utf8');
    assert.ok(text === 'export const empty = null;\n' || text === 'export const empty = [];\n');`;
  throw new Error('Missing assertion for landing fixture');
}

function shellFixtureProbe(baseFiles: Readonly<Record<string, string>>): string | undefined {
  const tapOk = `printf "TAP version 13\\n# Subtest: landing fixture\\nok 1 - landing fixture\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"`;
  if ('search.js' in baseFiles) {
    return `(grep -qx 'export const empty = null;' search.js || grep -qx 'export const empty = \\[\\];' search.js) && ${tapOk}`;
  }
  if ('src/secret.ts' in baseFiles) {
    return `(grep -qx 'export const empty = null;' src/secret.ts || grep -qx 'export const empty = \\[\\];' src/secret.ts) && ${tapOk}`;
  }
  if ('large.js' in baseFiles) {
    return `((test -f large.js && ! test -f moved.js && grep -q 'value150 = 150;' large.js) || (! test -f large.js && test -f moved.js && grep -q 'value150 = 150;' moved.js)) && ${tapOk}`;
  }
  return undefined;
}

async function reviewedTask(
  t: test.TestContext,
  baseFiles: Readonly<Record<string, string>>,
  change: (worktree: string, succeed: (...args: string[]) => Promise<void>) => void | Promise<void>,
) {
  const root = await fixtureDir(t, 'svega-risk-landing-');
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const ghLog = join(root, 'gh.log');
  for (const dir of [home, bin]) mkdirSync(dir);
  initCommittedGitRepo(repo, baseFiles, 'init');

  const env: NodeJS.ProcessEnv = {
    ...fixtureEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${fixtureEnv.PATH}`,
  };
  symlinkSync(ensureSharedRiskLandingGhShim(), join(bin, 'gh'));

  const run = (...args: string[]) =>
    runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 60_000 });
  const succeed = async (...args: string[]) => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  };

  await succeed('task', 'add', 'Change search', '--change', '--owner', 'implementer');
  const fastProbe = process.platform !== 'win32' ? shellFixtureProbe(baseFiles) : undefined;
  if (fastProbe !== undefined) {
    await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', 'sh', '-c', fastProbe);
  } else {
    await succeed('task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '-e', `
      const assert = require('node:assert/strict');
      const { existsSync, readFileSync } = require('node:fs');
      require('node:test')('landing fixture', async () => {
        ${fixtureAssertion(baseFiles)}
      });
    `);
  }
  const commonDir = join(repo, '.git');
  const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
  const worktree = store.items[0].binding.worktreeRoot as string;
  await change(worktree, succeed);
  if (tryCommitAllLooseSync(worktree, { message: 'change search' }) === undefined) {
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-m', 'change search');
  }
  await succeed('task', 'run-checks', 'task-1');
  await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified');
  activateRiskFakeGh(
    bin,
    ghLog,
    tryResolveLooseHeadSync(worktree) ?? git(worktree, 'rev-parse', 'HEAD'),
    tryResolveLooseHeadSync(repo) ?? git(repo, 'rev-parse', 'main'),
  );

  const ghCalls = () => existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : [];
  return { run, ghCalls };
}

const source = 'export const empty = null;\n';
const changedSource = 'export const empty = [];\n';
const testSource = "import test from 'node:test';\ntest('search', () => {});\n";

test('small change with a test is low risk and merges with --risk-auto', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource, 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  const report = JSON.parse(preview.stdout);
  assert.equal(report.risk.tier, 'low');
  assert.equal(report.risk.decision, 'auto-merge');
  assert.equal(report.next, 'svega task merge task-1');

  const merged = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.equal(JSON.parse(merged.stdout).risk.decision, 'auto-merge');
  assert.ok(task.ghCalls().includes('pr merge'));
});

test('change without a test needs human review and --risk-auto blocks before landing calls gh', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource });
  });

  const gated = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(gated.code, 1, `${gated.stdout}\n${gated.stderr}`);
  assert.match(JSON.parse(gated.stdout).next, /human review/);

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  assert.match(report.result.reason, /Risk policy \(medium\/human-review\)/);
  assert.equal(report.risk.decision, 'human-review');
  assert.deepEqual(task.ghCalls().filter((call) => call !== 'pr view'), []);

  const preview = await task.run('task', 'check-merge', 'task-1');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  assert.match(preview.stdout, /^Risk: medium \(human-review\) — non-doc change without test changes$/m);
  assert.match(preview.stdout, /^next: svega task merge task-1$/m);
  assert.equal(task.ghCalls().includes('pr merge'), false);

  const merged = await task.run('task', 'merge', 'task-1');
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.ok(task.ghCalls().includes('pr merge'));
});

test('deleting a test does not count as a test change', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source, '__tests__/search.js': testSource }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource });
    rmSync(join(worktree, '__tests__/search.js'));
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 1, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.deepEqual(risk, { tier: 'medium', decision: 'human-review', reasons: ['non-doc change without test changes'] });
});

test('patch risk keeps both protected rename paths and counts only added and deleted text lines', async (t) => {
  const worktreeRoot = await fixtureDir(t, 'svega-patch-risk-');
  const run = (...args: string[]) => git(worktreeRoot, ...args);
  run('init', '-q');
  run('config', 'diff.renames', 'false');
  writeFiles(worktreeRoot, { 'secrets/first key.txt': 'unchanged\n'.repeat(151), 'search.test.js': 'old();\n'.repeat(150) });
  run('add', '.');
  const baseSha = run('write-tree');
  run('mv', 'secrets/first key.txt', 'secrets/second key.txt');
  writeFiles(worktreeRoot, { 'search.test.js': 'newTest();\n'.repeat(150), 'image.bin': '\0binary' });
  run('add', '.');
  const patch = { worktreeRoot, baseSha, headSha: run('write-tree'), gateLoosening: [] };
  assert.equal((await assessPatchRisk({ ...patch, protectedPaths: [] })).decision, 'auto-merge');
  assert.deepEqual(await assessPatchRisk({ ...patch, protectedPaths: [{
    id: 'secrets', pattern: 'secrets/**', reason: 'Secrets need review.', suggestedCommand: 'ask', enforce: 'default',
    origin: { packId: 'fixture', scope: 'project' },
  }] }), {
    tier: 'high', decision: 'human-review', reasons: ['protected paths changed: secrets/second key.txt, secrets/first key.txt'],
  });

  writeFiles(worktreeRoot, { 'search.test.js': 'newTest();\n'.repeat(151) });
  run('add', '.');
  const risk = await assessPatchRisk({ ...patch, headSha: run('write-tree'), protectedPaths: Promise.resolve([]) });
  assert.deepEqual(risk.reasons, ['301 changed lines exceed the auto-merge limit of 300']);
});

test('renames keep the previous path for protected-path and lockfile risk, and binary files count no lines', async (t) => {
  const overlay = JSON.stringify({
    guard: { protectedPaths: [{ id: 'secrets', pattern: 'secrets/**', reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' }] },
  });
  const baseFiles = { '.svega.json': overlay, 'secrets/a b.txt': 'one\ntwo\nthree\n', 'package-lock.json': '{\n  "a": 1\n}\n' };
  const task = await reviewedTask(t, baseFiles, (worktree) => {
    git(worktree, 'mv', 'secrets/a b.txt', 'moved.txt');
    git(worktree, 'mv', 'package-lock.json', 'old-lock.txt');
    writeFiles(worktree, { 'image.bin': '\0\u0001\u0002', 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.equal(risk.tier, 'high');
  assert.deepEqual(risk.reasons, ['protected paths changed: secrets/a b.txt', 'lockfile changed']);
});

test('protected paths match like the write guard and block --risk-auto', async (t) => {
  const rule = { reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' };
  const overlay = JSON.stringify({
    guard: { protectedPaths: [{ ...rule, id: 'env', pattern: '.env' }, { ...rule, id: 'secrets', pattern: 'secrets/' }] },
  });
  const task = await reviewedTask(t, { '.svega.json': overlay }, (worktree) => {
    writeFiles(worktree, { 'config/.env': 'MODE=test\n', 'secrets/key.txt': 'placeholder\n', 'search.test.js': testSource });
  });
  const expected = { tier: 'high', decision: 'human-review', reasons: ['protected paths changed: config/.env, secrets/key.txt'] };

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 1, `${preview.stdout}\n${preview.stderr}`);
  assert.deepEqual(JSON.parse(preview.stdout).risk, expected);

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  assert.deepEqual(report.risk, expected);
  assert.deepEqual(task.ghCalls().filter((call) => call !== 'pr view'), []);
});

test('an absolute exact protected path rates high and blocks --risk-auto', async (t) => {
  const packDir = await fixtureDir(t, 'svega-risk-pack-');
  const task = await reviewedTask(t, { 'src/secret.ts': source }, async (worktreeRoot, succeed) => {
    const rule = { id: 'secret', pattern: join(worktreeRoot, 'src/secret.ts'), matchMode: 'exact', reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' };
    writeFiles(packDir, {
      'svega-pack.json': JSON.stringify({ version: 1, id: 'secret-pack', name: 'Secret pack', scope: 'personal', guard: { protectedPaths: [rule] } }),
    });
    await succeed('pack', 'add', packDir);
    writeFiles(worktreeRoot, { 'src/secret.ts': changedSource, 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 1, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.equal(risk.tier, 'high');
  assert.equal(risk.decision, 'human-review');
  assert.ok(risk.reasons.includes('protected paths changed: src/secret.ts'), preview.stdout);

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  assert.deepEqual(report.risk, risk);
  assert.deepEqual(task.ghCalls().filter((call) => call !== 'pr view'), []);
});

test('merge --risk-auto blocks without invoking gh', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource });
  });

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const { result } = JSON.parse(blocked.stdout);
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /Risk policy \(medium\/human-review\)/);
  assert.deepEqual(task.ghCalls(), []);
});

test('a large pure rename counts no changed lines when diff.renames is disabled', async (t) => {
  const large = Array.from({ length: 151 }, (_, index) => `export const value${index} = ${index};\n`).join('');
  const task = await reviewedTask(t, { 'large.js': large }, (worktree) => {
    git(worktree, 'config', 'diff.renames', 'false');
    git(worktree, 'mv', 'large.js', 'moved.js');
    writeFiles(worktree, { 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.equal(risk.tier, 'low');
  assert.equal(risk.decision, 'auto-merge');
});

test('check-merge accepts a tracked filename that is a single space', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { ' ': 'space\n', 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  assert.ok(JSON.parse(preview.stdout).risk);
});
