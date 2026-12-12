import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { resolveRepoStateDir } from './core/cache.js';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkStage, WorkStore } from './types.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

interface ModelState {
  readonly stage: WorkStage;
  readonly headSha: number;
  readonly gateHeadSha: number;
  readonly verdictHeadSha: number;
  readonly failedVerdicts: number;
  readonly protectedMergeAllowed?: boolean;
}

interface SavedState {
  readonly stage: WorkStage;
  readonly head: number;
  readonly checkedHead: number | null;
  readonly reviewedHead: number | null;
  readonly failedVerdicts: number;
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

function makeTaskFixture(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-model-trace-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  for (const dir of [repo, home, bin]) mkdirSync(dir, { recursive: true });

  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const gitShim = join(bin, 'git');
  writeFileSync(gitShim, `#!/bin/sh\nexec ${JSON.stringify(gitPath)} "$@"\n`);
  chmodSync(gitShim, 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}:${dirname(process.execPath)}`,
  };
  delete env.NODE_TEST_CONTEXT;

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

  const svega = async (...args: string[]) => {
    await execFileAsync(process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeout: 60_000 });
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
  const observe = (action: string) => {
    const item = savedItem();
    if (heads.length === 0) heads.push(item.binding.baseSha);
    trace.push({
      action,
      state: {
        stage: item.stage,
        head: ordinal(git(item.binding.worktreeRoot, 'rev-parse', 'HEAD')),
        checkedHead: 'gate' in item ? ordinal(item.gate.headSha) : null,
        reviewedHead: 'verdict' in item ? ordinal(item.verdict.headSha) : null,
        failedVerdicts: item.failedVerdicts,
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
  const fx = makeTaskFixture(t);

  await fx.svega('task', 'add', 'Total counts items', '--bug', '--owner', 'implementer');
  fx.observe('init');
  await fx.svega('task', 'reproduce', 'task-1', '--', process.execPath, '--test', 'total.test.js');
  fx.observe('recordRepro');
  fx.commit('total.js', 'exports.total = (items) => items.reduce((sum, price) => sum + price, 0);\n');
  await fx.svega('task', 'status');
  fx.observe('commitChange');
  await fx.svega('task', 'run-checks', 'task-1');
  fx.observe('passChecks');
  await fx.svega('task', 'record-review', 'task-1', '--fail', '--by', 'reviewer', '--evidence', 'empty list untested');
  fx.observe('recordReviewFail(2)');

  fx.commit('total.test.js', [
    "const assert = require('node:assert/strict');",
    "const { total } = require('./total.js');",
    "require('node:test')('sums item prices', () => assert.equal(total([2, 3]), 5));",
    "require('node:test')('an empty list totals zero', () => assert.equal(total([]), 0));",
    '',
  ].join('\n'));
  await fx.svega('task', 'status');
  fx.observe('commitChange');
  await fx.svega('task', 'run-checks', 'task-1');
  fx.observe('passChecks');
  await fx.svega('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'empty list returns 0');
  fx.observe('recordReviewPass(2)');
  fx.commit('total.js', 'exports.total = (items) => items.reduce((sum, { price }) => sum + price, 0);\n');
  await fx.svega('task', 'status');
  fx.observe('commitChange');

  assert.deepEqual(firstDivergence(breakFrom(0, {}), fx.trace), undefined);

  const reviewSurvivesCommit = firstDivergence(breakFrom(8, { stage: 'review-passed' }), fx.trace);
  assert.deepEqual(reviewSurvivesCommit, {
    index: 8,
    action: 'commitChange',
    expected: { stage: 'review-passed', head: 3, checkedHead: 2, reviewedHead: 2, failedVerdicts: 1 },
    actual: { stage: 'in-progress', head: 3, checkedHead: null, reviewedHead: null, failedVerdicts: 1 },
  });

  const failureNotCounted = firstDivergence(breakFrom(4, { failedVerdicts: 0 }), fx.trace);
  assert.equal(failureNotCounted?.index, 4);
  assert.equal(failureNotCounted?.action, 'recordReviewFail(2)');
});

const changePredicted: readonly Step<ModelState>[] = [
  { action: 'init', state: { stage: 'created', headSha: 0, gateHeadSha: -1, verdictHeadSha: -1, failedVerdicts: 0 } },
  { action: 'commitChange', state: { stage: 'in-progress', headSha: 1, gateHeadSha: -1, verdictHeadSha: -1, failedVerdicts: 0 } },
];

async function traceFirstCommit(t: test.TestContext, kind: '--change' | '--bug') {
  const fx = makeTaskFixture(t);
  await fx.svega('task', 'add', 'Total counts items', kind, '--owner', 'implementer');
  fx.observe('init');
  fx.commit('total.js', 'exports.total = (items) => items.reduce((sum, price) => sum + price, 0);\n');
  await fx.svega('task', 'status');
  fx.observe('commitChange');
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
    expected: { stage: 'in-progress', head: 1, checkedHead: null, reviewedHead: null, failedVerdicts: 0 },
    actual: { stage: 'created', head: 1, checkedHead: null, reviewedHead: null, failedVerdicts: 0 },
  });
});
