import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { cachedRealGitPath, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import type { WorkStage, WorkStore } from './types.js';

interface ModelState {
  readonly stage: WorkStage;
  readonly headSha: number;
  readonly gateHeadSha: number;
  readonly verdictHeadSha: number;
  readonly failedVerdicts: number;
  readonly protectedMergeAllowed: boolean;
}

interface SavedState {
  readonly stage: WorkStage;
  readonly head: number;
  readonly checkedHead: number | null;
  readonly reviewedHead: number | null;
  readonly failedVerdicts: number;
  readonly mergeAllowed: boolean;
}

interface Step<State> {
  readonly action: string;
  readonly state: State;
}

let sharedModelTraceGhShim: string | undefined;

function getSharedModelTraceGhShim(): string {
  if (sharedModelTraceGhShim !== undefined) return sharedModelTraceGhShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-model-trace-gh-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'gh');
  writeFileSync(shim, `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
bin_dir="\${0%/*}"
{
  read -r trunk || [ -n "$trunk" ]
  read -r expected_head || [ -n "$expected_head" ]
} < "$bin_dir/gh-state"
head=''
if [ -f .git ]; then
  IFS=' ' read -r _ gd < .git || true
  if [ -n "$gd" ] && [ -f "$gd/HEAD" ]; then
    read -r h < "$gd/HEAD" || true
    case "$h" in
      'ref: '*)
        ref="\${h#ref: }"
        if [ -f "$gd/commondir" ]; then
          read -r cd < "$gd/commondir" || true
          rp="$gd/$cd/$ref"
        else
          rp="$gd/$ref"
        fi
        [ -f "$rp" ] && read -r head < "$rp" || true
        ;;
      *) head="$h" ;;
    esac
  fi
fi
[ -n "$head" ] || head="$(git rev-parse HEAD)"
[ "$head" = "$expected_head" ] || { echo "head mismatch: $head != $expected_head" >&2; exit 1; }
if [ "$#" -eq 4 ] && [ "$1" = repo ] && [ "$2" = view ] && [ "$3" = --json ] && [ "$4" = 'defaultBranchRef,nameWithOwner,url' ]; then
  printf '{"nameWithOwner":"example/repo","defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"url":"https://github.com/example/repo"}\\n' "$trunk"
  exit 0
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = 42 ] && [ "$4" = --json ] && [ "$5" = 'state,mergedAt,baseRefName,headRefOid,baseRefOid' ]; then
  printf '{"state":"OPEN","mergedAt":null,"baseRefName":"main","headRefOid":"%s","baseRefOid":"%s"}\\n' "$head" "$trunk"
  exit 0
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = 'svega/task-1' ] && [ "$4" = --json ]; then
  if [ "$5" = 'number,state,headRefOid' ] || [ "$5" = 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup' ]; then
    printf '{"number":42,"state":"OPEN","baseRefName":"main","baseRefOid":"%s","headRefName":"svega/task-1","headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}\\n' "$trunk" "$head"
    exit 0
  fi
fi
if [ "$#" -ge 2 ] && [ "$1" = api ]; then
  for a in "$@"; do
    case "$a" in --hostname|--hostname=*) exec '${process.execPath}' "$bin_dir/gh-api.cjs" "$@" ;; esac
  done
  if [ "$#" -eq 2 ] && [ "$2" = 'repos/example/repo/branches/main' ]; then
    printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}\\n' "$trunk"
    exit 0
  fi
  if [ "$#" -eq 4 ] && [ "$2" = 'repos/example/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then
    printf '[[]]\\n'
    exit 0
  fi
  if [ "$#" -eq 12 ] && [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=example' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ]; then
    case "$6" in
      query=*)
        norm_q="$(printf '%s' "\${6#query=}" | tr '\\t\\r\\n' '   ' | tr -s ' ' | sed 's/^ //;s/ $//')"
        if [ "$norm_q" = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }' ]; then
          printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]\\n' "$head"
          exit 0
        fi
        ;;
    esac
  fi
fi
echo "Unexpected gh invocation: $*" >&2
exit 1
`, { mode: 0o755 });
  sharedModelTraceGhShim = shim;
  return shim;
}

const predicted: readonly Step<ModelState>[] = [
  { action: 'init', state: { stage: 'created', headSha: 0, gateHeadSha: -1, verdictHeadSha: -1, failedVerdicts: 0, protectedMergeAllowed: false } },
  { action: 'recordRepro', state: { stage: 'base-result-recorded', headSha: 0, gateHeadSha: -1, verdictHeadSha: -1, failedVerdicts: 0, protectedMergeAllowed: false } },
  { action: 'commitChange', state: { stage: 'in-progress', headSha: 1, gateHeadSha: -1, verdictHeadSha: -1, failedVerdicts: 0, protectedMergeAllowed: false } },
  { action: 'passChecks', state: { stage: 'checks-passed', headSha: 1, gateHeadSha: 1, verdictHeadSha: -1, failedVerdicts: 0, protectedMergeAllowed: false } },
  { action: 'recordReviewFail(2)', state: { stage: 'in-progress', headSha: 1, gateHeadSha: 1, verdictHeadSha: -1, failedVerdicts: 1, protectedMergeAllowed: false } },
  { action: 'commitChange', state: { stage: 'in-progress', headSha: 2, gateHeadSha: 1, verdictHeadSha: -1, failedVerdicts: 1, protectedMergeAllowed: false } },
  { action: 'passChecks', state: { stage: 'checks-passed', headSha: 2, gateHeadSha: 2, verdictHeadSha: -1, failedVerdicts: 1, protectedMergeAllowed: false } },
  { action: 'recordReviewPass(2)', state: { stage: 'review-passed', headSha: 2, gateHeadSha: 2, verdictHeadSha: 2, failedVerdicts: 1, protectedMergeAllowed: true } },
  { action: 'commitChange', state: { stage: 'in-progress', headSha: 3, gateHeadSha: 2, verdictHeadSha: 2, failedVerdicts: 1, protectedMergeAllowed: false } },
];

const stagesHoldingProof: ReadonlySet<WorkStage> = new Set<WorkStage>(['checks-passed', 'review-passed', 'merged']);

function project(model: ModelState): SavedState {
  const proof = (head: number) => stagesHoldingProof.has(model.stage) && head !== -1 ? head : null;
  return {
    stage: model.stage,
    head: model.headSha,
    checkedHead: proof(model.gateHeadSha),
    reviewedHead: proof(model.verdictHeadSha),
    failedVerdicts: model.failedVerdicts,
    mergeAllowed: model.protectedMergeAllowed,
  };
}

interface Divergence {
  readonly index: number;
  readonly action: string | undefined;
  readonly expected: SavedState | undefined;
  readonly actual: SavedState | undefined;
}

function firstDivergence(expected: readonly Step<SavedState>[], actual: readonly Step<SavedState>[]): Divergence | undefined {
  for (let index = 0; index < Math.max(expected.length, actual.length); index++) {
    const [want, got] = [expected[index], actual[index]];
    if (!isDeepStrictEqual(want, got)) {
      return { index, action: want?.action ?? got?.action, expected: want?.state, actual: got?.state };
    }
  }
  return undefined;
}

function projectAll(steps: readonly Step<ModelState>[]): readonly Step<SavedState>[] {
  return steps.map(({ action, state }) => ({ action, state: project(state) }));
}

function breakFrom(index: number, change: Partial<ModelState>): readonly Step<SavedState>[] {
  return projectAll(predicted.map(({ action, state }, position) => ({
    action,
    state: position < index ? state : { ...state, ...change },
  })));
}

function quintTraceRun(steps: readonly Step<ModelState>[]): string {
  const expects = steps.map(({ action, state }, index) => [
    index === 0 ? '    initBug' : `      .then(${action})`,
    `      .expect(and { stage == "${state.stage}", headSha == ${state.headSha}, gateHeadSha == ${state.gateHeadSha}, `
      + `verdictHeadSha == ${state.verdictHeadSha}, failedVerdicts == ${state.failedVerdicts}, `
      + `protectedMergeAllowed == ${state.protectedMergeAllowed}, safetyInvariant })`,
  ].join('\n'));
  return ['  run svegaCliTraceTest =', ...expects].join('\n');
}

async function makeTaskFixture(t: test.TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'model-trace-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const temp = join(root, 'tmp');
  const ghBin = join(root, 'gh-bin');
  for (const dir of [home, bin, temp, ghBin]) mkdirSync(dir, { recursive: true });

  const gitPath = cachedRealGitPath();
  const gitShim = join(bin, 'git');
  writeFileSync(gitShim, `#!/bin/sh\nexec ${JSON.stringify(gitPath)} "$@"\n`);
  chmodSync(gitShim, 0o755);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    TMPDIR: temp,
    PATH: `${bin}:${dirname(process.execPath)}`,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };

  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  initCommittedGitRepo(repo, {
    'total.js': 'exports.total = (items) => items.length;\n',
    'total.test.js': [
      "const assert = require('node:assert/strict');",
      "require('node:test')('sums item prices', () => {",
      "  assert.equal(require('./total.js').total([2, 3]), 5);",
      '});',
      '',
    ].join('\n'),
  }, 'init');

  const run = async (args: readonly string[], runEnv: NodeJS.ProcessEnv) => {
    const res = await runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env: runEnv, timeoutMs: 60_000 });
    if (res.code !== 0) {
      throw Object.assign(new Error(`svega exited with ${res.code}: ${res.stderr}`), res);
    }
    return res;
  };

  const svega = async (...args: string[]) => {
    await run(args, env);
  };

  const probeEnv: NodeJS.ProcessEnv = { ...env, PATH: `${ghBin}:${env.PATH}` };
  symlinkSync(getSharedModelTraceGhShim(), join(ghBin, 'gh'));
  writeFileSync(join(ghBin, 'gh-api.cjs'), `const fs = require('node:fs');
const { join } = require('node:path');
const requiredCiFixture = ${requiredCiFixture.toString()};
const [trunk, head] = fs.readFileSync(join(__dirname, 'gh-state'), 'utf8').trim().split('\\n');
const args = process.argv.slice(2);
const fixture = requiredCiFixture(args, { repo: 'example/repo', branch: 'main', trunk, head });
if (fixture === undefined) throw new Error('Unexpected gh invocation: ' + args.join(' '));
process.stdout.write(JSON.stringify(fixture) + '\\n');
`);
  const checkMergeAction = (stdout: string) => (JSON.parse(stdout) as { readonly impact?: { readonly action: string } }).impact?.action;
  let numericProjectionChecked = false;
  const cachedCommonDir = realpathSync(join(repo, '.git'));
  const cachedStorePath = defaultWorkStorePath(resolveRepoStateDir(cachedCommonDir, env));

  const mergeAllowed = async (headSha: string) => {
    const trunkShaForGh = tryResolveLooseHeadSync(repo) ?? git(repo, 'rev-parse', 'main');
    writeFileSync(join(ghBin, 'gh-state'), `${trunkShaForGh}\n${headSha}\n`);
    const ghCwd = savedItem().binding.worktreeRoot;
    assert.equal(tryResolveLooseHeadSync(ghCwd) ?? git(ghCwd, 'rev-parse', 'HEAD'), headSha);
    if (!numericProjectionChecked) {
      const trunk = trunkShaForGh;
      assert.deepEqual(JSON.parse(execFileSync('gh', ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'], {
        cwd: ghCwd, env: probeEnv, encoding: 'utf8',
      })), { nameWithOwner: 'example/repo', defaultBranchRef: { name: 'main', target: { oid: trunk } },
        url: 'https://github.com/example/repo' });
      assert.throws(() => execFileSync('gh', ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url', '--repo', 'wrong/repo'], {
        cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }));
      assert.deepEqual(JSON.parse(execFileSync('gh', ['pr', 'view', 'svega/task-1', '--json', 'number,state,headRefOid'], {
        cwd: ghCwd, env: probeEnv, encoding: 'utf8',
      })), { number: 42, state: 'OPEN', baseRefName: 'main', baseRefOid: trunk,
        headRefName: 'svega/task-1', headRefOid: headSha,
        statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
      const observedPr = JSON.parse(execFileSync('gh', ['pr', 'view', 'svega/task-1', '--json',
        'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup'], {
        cwd: ghCwd, env: probeEnv, encoding: 'utf8',
      })) as { number: number; state: string; headRefOid: string; mergedAt?: string | null; mergeCommit?: unknown;
        statusCheckRollup: readonly { __typename: string; name: string; status: string; conclusion: string }[] };
      assert.equal(observedPr.number, 42);
      assert.equal(observedPr.state, 'OPEN');
      assert.equal(observedPr.headRefOid, headSha);
      assert.equal(observedPr.mergedAt, undefined);
      assert.equal(observedPr.mergeCommit, undefined);
      assert.deepEqual(observedPr.statusCheckRollup, [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }]);
      assert.throws(() => execFileSync('gh', ['pr', 'view', 'svega/task-1', '--json',
        'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup,url'], {
        cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }));
      assert.throws(() => execFileSync('gh', ['pr', 'view', '42', '--json', 'number,state,headRefOid'], {
        cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }));
      assert.deepEqual(JSON.parse(execFileSync('gh', ['pr', 'view', '42', '--json',
        'state,mergedAt,baseRefName,headRefOid,baseRefOid'], {
        cwd: ghCwd, env: probeEnv, encoding: 'utf8',
      })), { state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: headSha, baseRefOid: trunk });
      for (const args of [
        ['pr', 'view', '43', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'],
        ['pr', 'view', 'svega/task-1', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'],
        ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid', '--repo', 'example/repo'],
        ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid,url'],
        ['pr', 'view', '43', '--json', 'number,state,headRefOid'],
        ['pr', 'view', 'svega/task-1', '--json', 'number,state,headRefOid', '--repo', 'wrong/repo'],
        ['api', 'repos/wrong/repo/branches/main'],
        ['api', 'repos/svega/task-1/branches/main', 'extra'],
        ['pr', 'merge', '42', '--squash'],
      ]) {
        assert.throws(() => execFileSync('gh', args, {
          cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        }));
      }
      numericProjectionChecked = true;
    }
    try {
      const { stdout } = await run(['task', 'check-merge', 'task-1', '--json'], probeEnv);
      assert.equal(checkMergeAction(stdout), 'merge');
      return true;
    } catch (error) {
      const { stdout, stderr } = error as { readonly stdout?: string; readonly stderr?: string };
      if (/Cannot check merge for \S+ in stage /.test(stderr ?? '')) return false;
      const action = stdout ? checkMergeAction(stdout) : undefined;
      if (action !== undefined && action !== 'merge') return false;
      throw error;
    }
  };

  const storePath = () => cachedStorePath;

  const savedItem = () => {
    const store = JSON.parse(readFileSync(storePath(), 'utf8')) as WorkStore;
    const item = store.items[0];
    assert.ok(item);
    return item;
  };

  const heads: string[] = [];
  const ordinal = (sha: string) => {
    const index = heads.indexOf(sha);
    assert.notEqual(index, -1, `unknown commit ${sha}`);
    return index;
  };

  const trace: Step<SavedState>[] = [];
  const observe = async (action: string) => {
    const item = savedItem();
    if (heads.length === 0) heads.push(item.binding.baseSha);
    const headSha = tryResolveLooseHeadSync(item.binding.worktreeRoot) ?? git(item.binding.worktreeRoot, 'rev-parse', 'HEAD');
    trace.push({
      action,
      state: {
        stage: item.stage,
        head: ordinal(headSha),
        checkedHead: 'gate' in item ? ordinal(item.gate.headSha) : null,
        reviewedHead: 'verdict' in item ? ordinal(item.verdict.headSha) : null,
        failedVerdicts: item.failedVerdicts,
        mergeAllowed: await mergeAllowed(headSha),
      },
    });
  };

  const commit = (file: string, source: string) => {
    const worktree = savedItem().binding.worktreeRoot;
    writeFileSync(join(worktree, file), source);
    const fast = tryCommitAllLooseSync(worktree, { message: `change ${file}` });
    if (fast !== undefined) {
      heads.push(fast);
      return;
    }
    git(worktree, 'commit', '-am', `change ${file}`);
    heads.push(git(worktree, 'rev-parse', 'HEAD'));
  };

  return { svega, observe, commit, trace };
}

test('the Quint trace run states the same predictions as the saved task trace', () => {
  const spec = readFileSync(new URL('../formal/task-lifecycle.qnt', import.meta.url), 'utf8');
  const run = spec.split('\n\n').find((block) => block.startsWith('  run svegaCliTraceTest ='));

  assert.equal(run, quintTraceRun(predicted));
});

test('saved task states follow the lifecycle model through failed review, retry, pass and a stale head', async (t) => {
  const fx = await makeTaskFixture(t);

  await fx.svega('task', 'add', 'Total counts items', '--bug', '--owner', 'implementer');
  await fx.observe('init');
  await fx.svega('task', 'reproduce', 'task-1', '--', process.execPath, '--test', 'total.test.js');
  await fx.observe('recordRepro');
  fx.commit('total.js', 'exports.total = (items) => items.reduce((sum, price) => sum + price, 0);\n');
  await fx.svega('task', 'status');
  await fx.observe('commitChange');
  await fx.svega('task', 'run-checks', 'task-1');
  await fx.observe('passChecks');
  await fx.svega('task', 'record-review', 'task-1', '--fail', '--by', 'reviewer', '--evidence', 'empty list untested');
  await fx.observe('recordReviewFail(2)');

  fx.commit('total.test.js', [
    "const assert = require('node:assert/strict');",
    "const { total } = require('./total.js');",
    "require('node:test')('sums item prices', () => assert.equal(total([2, 3]), 5));",
    "require('node:test')('an empty list totals zero', () => assert.equal(total([]), 0));",
    '',
  ].join('\n'));
  await fx.svega('task', 'status');
  await fx.observe('commitChange');
  await fx.svega('task', 'run-checks', 'task-1');
  await fx.observe('passChecks');
  await fx.svega('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'empty list returns 0');
  await fx.observe('recordReviewPass(2)');
  fx.commit('total.js', 'exports.total = (items) => items.reduce((sum, { price }) => sum + price, 0);\n');
  await fx.svega('task', 'status');
  await fx.observe('commitChange');

  assert.deepEqual(firstDivergence(breakFrom(0, {}), fx.trace), undefined);

  const reviewSurvivesCommit = firstDivergence(breakFrom(8, { stage: 'review-passed' }), fx.trace);
  assert.deepEqual(reviewSurvivesCommit, {
    index: 8,
    action: 'commitChange',
    expected: { stage: 'review-passed', head: 3, checkedHead: 2, reviewedHead: 2, failedVerdicts: 1, mergeAllowed: false },
    actual: { stage: 'in-progress', head: 3, checkedHead: null, reviewedHead: null, failedVerdicts: 1, mergeAllowed: false },
  });

  const permissionNotGranted = firstDivergence(breakFrom(7, { protectedMergeAllowed: false }), fx.trace);
  assert.equal(permissionNotGranted?.index, 7);
  assert.equal(permissionNotGranted?.action, 'recordReviewPass(2)');

  const permissionSurvivesCommit = firstDivergence(breakFrom(8, { protectedMergeAllowed: true }), fx.trace);
  assert.equal(permissionSurvivesCommit?.index, 8);
  assert.equal(permissionSurvivesCommit?.action, 'commitChange');

  const failureNotCounted = firstDivergence(breakFrom(4, { failedVerdicts: 0 }), fx.trace);
  assert.equal(failureNotCounted?.index, 4);
  assert.equal(failureNotCounted?.action, 'recordReviewFail(2)');
});

const changePredicted: readonly Step<ModelState>[] = [
  { action: 'init', state: { stage: 'created', headSha: 0, gateHeadSha: -1, verdictHeadSha: -1, failedVerdicts: 0, protectedMergeAllowed: false } },
  { action: 'commitChange', state: { stage: 'in-progress', headSha: 1, gateHeadSha: -1, verdictHeadSha: -1, failedVerdicts: 0, protectedMergeAllowed: false } },
];

async function traceFirstCommit(t: test.TestContext, kind: '--change' | '--bug') {
  const fx = await makeTaskFixture(t);
  await fx.svega('task', 'add', 'Total counts items', kind, '--owner', 'implementer');
  await fx.observe('init');
  fx.commit('total.js', 'exports.total = (items) => items.reduce((sum, price) => sum + price, 0);\n');
  await fx.svega('task', 'status');
  await fx.observe('commitChange');
  return fx.trace;
}

test('a planned change follows the lifecycle model from creation to its first commit', async (t) => {
  const trace = await traceFirstCommit(t, '--change');

  assert.deepEqual(firstDivergence(projectAll(changePredicted), trace), undefined);
});

test('a bug fix cannot take the planned change shortcut to its first commit', async (t) => {
  const trace = await traceFirstCommit(t, '--bug');

  assert.deepEqual(firstDivergence(projectAll(changePredicted), trace), {
    index: 1,
    action: 'commitChange',
    expected: { stage: 'in-progress', head: 1, checkedHead: null, reviewedHead: null, failedVerdicts: 0, mergeAllowed: false },
    actual: { stage: 'created', head: 1, checkedHead: null, reviewedHead: null, failedVerdicts: 0, mergeAllowed: false },
  });
});
