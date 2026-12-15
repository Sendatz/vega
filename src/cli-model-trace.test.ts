import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { defaultWorkStorePath } from './core/work.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import type { WorkStage, WorkStore } from './types.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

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
  for (const dir of [repo, home, bin, temp, ghBin]) mkdirSync(dir, { recursive: true });

  const gitPath = execFileSync('which', ['git'], { env: { PATH: process.env.PATH }, encoding: 'utf8' }).trim();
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
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'total.js'), 'exports.total = (items) => items.length;\n');
  writeFileSync(join(repo, 'total.test.js'), [
    "const assert = require('node:assert/strict');",
    "require('node:test')('sums item prices', () => {",
    "  assert.equal(require('./total.js').total([2, 3]), 5);",
    '});',
    '',
  ].join('\n'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const run = (args: readonly string[], runEnv: NodeJS.ProcessEnv) =>
    execFileAsync(process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env: runEnv, timeout: 60_000 });

  const svega = async (...args: string[]) => {
    await run(args, env);
  };

  const probeEnv: NodeJS.ProcessEnv = { ...env, PATH: `${ghBin}:${env.PATH}` };
  const checkMergeAction = (stdout: string) => (JSON.parse(stdout) as { readonly impact?: { readonly action: string } }).impact?.action;
  let numericProjectionChecked = false;

  const mergeAllowed = async (headSha: string) => {
    const requiredCi = requiredCiFixture.toString();
    writeFileSync(join(ghBin, 'gh'), `#!/usr/bin/env node
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { writeSync } = require('node:fs');
const requiredCiFixture = ${requiredCi};
const args = process.argv.slice(2);
const trunk = execFileSync('git', ['rev-parse', 'main'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
assert.equal(head, ${JSON.stringify(headSha)});
const respond = value => writeSync(1, JSON.stringify(value) + '\\n');
const repo = 'example/repo';
if (args.length === 4 && args[0] === 'repo' && args[1] === 'view' && args[2] === '--json' &&
    args[3] === 'defaultBranchRef,nameWithOwner,url') {
  respond({ nameWithOwner: repo, defaultBranchRef: { name: 'main', target: { oid: trunk } }, url: 'https://github.com/example/repo' });
} else if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === '42' &&
    args[3] === '--json' && args[4] === 'state,mergedAt,baseRefName,headRefOid,baseRefOid') {
  respond({ state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: head, baseRefOid: trunk });
} else if (args.length === 5 && args[0] === 'pr' && args[1] === 'view' && args[2] === 'svega/task-1' &&
    args[3] === '--json' && (args[4] === 'number,state,headRefOid' ||
      args[4] === 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup')) {
  respond({ number: 42, state: 'OPEN', baseRefName: 'main', baseRefOid: trunk, headRefName: 'svega/task-1', headRefOid: head,
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
} else if (args[0] === 'api') {
  const fixture = requiredCiFixture(args, { repo, branch: 'main', trunk, head });
  if (fixture === undefined) throw new Error('Unexpected gh invocation: ' + args.join(' '));
  respond(fixture);
} else {
  throw new Error('Unexpected gh invocation: ' + args.join(' '));
}
`);
    chmodSync(join(ghBin, 'gh'), 0o755);
    const ghCwd = savedItem().binding.worktreeRoot;
    const trunk = git(ghCwd, 'rev-parse', 'main');
    assert.equal(git(ghCwd, 'rev-parse', 'HEAD'), headSha);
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
    if (!numericProjectionChecked) {
      assert.deepEqual(JSON.parse(execFileSync('gh', ['pr', 'view', '42', '--json',
        'state,mergedAt,baseRefName,headRefOid,baseRefOid'], {
        cwd: ghCwd, env: probeEnv, encoding: 'utf8',
      })), { state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: headSha, baseRefOid: trunk });
      for (const args of [
        ['pr', 'view', '43', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'],
        ['pr', 'view', 'svega/task-1', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'],
        ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid', '--repo', 'example/repo'],
        ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid,url'],
      ]) {
        assert.throws(() => execFileSync('gh', args, {
          cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        }));
      }
      numericProjectionChecked = true;
    }
    assert.throws(() => execFileSync('gh', ['pr', 'view', '43', '--json', 'number,state,headRefOid'], {
      cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }));
    assert.throws(() => execFileSync('gh', ['pr', 'view', 'svega/task-1', '--json', 'number,state,headRefOid', '--repo', 'wrong/repo'], {
      cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }));
    assert.throws(() => execFileSync('gh', ['api', 'repos/wrong/repo/branches/main'], {
      cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }));
    assert.throws(() => execFileSync('gh', ['api', 'repos/svega/task-1/branches/main', 'extra'], {
      cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }));
    assert.throws(() => execFileSync('gh', ['pr', 'merge', '42', '--squash'], {
      cwd: ghCwd, env: probeEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }));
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

  const storePath = () => {
    const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    return defaultWorkStorePath(resolveRepoStateDir(commonDir, env));
  };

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
    const headSha = git(item.binding.worktreeRoot, 'rev-parse', 'HEAD');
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
