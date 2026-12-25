import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import type test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { evalSimpleGhShimInProcess, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { linkHostTools } from './host-tools.test.fixture.js';
import { ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseHeadSync } from './core/git.js';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkStage, WorkStore } from './types.js';

export interface ModelState {
  readonly stage: WorkStage;
  readonly headSha: number;
  readonly gateHeadSha: number;
  readonly verdictHeadSha: number;
  readonly failedVerdicts: number;
  readonly protectedMergeAllowed: boolean;
}

export interface SavedState {
  readonly stage: WorkStage;
  readonly head: number;
  readonly checkedHead: number | null;
  readonly reviewedHead: number | null;
  readonly failedVerdicts: number;
  readonly mergeAllowed: boolean;
}

export interface Step<State> {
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
bin_dir="\${0%/*}"
{
  read -r trunk || [ -n "$trunk" ]
  read -r expected_head || [ -n "$expected_head" ]
} < "$bin_dir/gh-state"
echo "example/repo"
exit 1
`, { mode: 0o755 });
  sharedModelTraceGhShim = shim;
  return shim;
}

export const predicted: readonly Step<ModelState>[] = [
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

export function project(model: ModelState): SavedState {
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

export interface Divergence {
  readonly index: number;
  readonly action: string | undefined;
  readonly expected: SavedState | undefined;
  readonly actual: SavedState | undefined;
}

export function firstDivergence(expected: readonly Step<SavedState>[], actual: readonly Step<SavedState>[]): Divergence | undefined {
  for (let index = 0; index < Math.max(expected.length, actual.length); index++) {
    const [want, got] = [expected[index], actual[index]];
    if (!isDeepStrictEqual(want, got)) {
      return { index, action: want?.action ?? got?.action, expected: want?.state, actual: got?.state };
    }
  }
  return undefined;
}

export function projectAll(steps: readonly Step<ModelState>[]): readonly Step<SavedState>[] {
  return steps.map(({ action, state }) => ({ action, state: project(state) }));
}

export function breakFrom(index: number, change: Partial<ModelState>): readonly Step<SavedState>[] {
  return projectAll(predicted.map(({ action, state }, position) => ({
    action,
    state: position < index ? state : { ...state, ...change },
  })));
}

export function quintTraceRun(steps: readonly Step<ModelState>[]): string {
  const expects = steps.map(({ action, state }, index) => [
    index === 0 ? '    initBug' : `      .then(${action})`,
    `      .expect(and { stage == "${state.stage}", headSha == ${state.headSha}, gateHeadSha == ${state.gateHeadSha}, `
      + `verdictHeadSha == ${state.verdictHeadSha}, failedVerdicts == ${state.failedVerdicts}, `
      + `protectedMergeAllowed == ${state.protectedMergeAllowed}, safetyInvariant })`,
  ].join('\n'));
  return ['  run svegaCliTraceTest =', ...expects].join('\n');
}

export async function makeTaskFixture(t: test.TestContext, options?: { readonly checkGhProjection?: boolean }) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'model-trace-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const temp = join(root, 'tmp');
  const ghBin = join(root, 'gh-bin');
  for (const dir of [home, bin, temp, ghBin]) mkdirSync(dir);

  const tools = linkHostTools(bin);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    TMPDIR: temp,
    ...tools,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };

  const git = (cwd: string, ...args: string[]) => (tryExecGitSyncInProcess(cwd, args, env) ?? execFileSync('git', args, { cwd, env, encoding: 'utf8' })).trim();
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

  const probeEnv: NodeJS.ProcessEnv = { ...env, PATH: `${ghBin}${delimiter}${env.PATH}` };
  symlinkSync(getSharedModelTraceGhShim(), join(ghBin, 'gh'));
  const checkMergeAction = (stdout: string) => (JSON.parse(stdout) as { readonly impact?: { readonly action: string } }).impact?.action;
  let numericProjectionChecked = options?.checkGhProjection !== true;
  const cachedCommonDir = realpathSync(join(repo, '.git'));
  const cachedStorePath = defaultWorkStorePath(resolveRepoStateDir(cachedCommonDir, env));

  const ghOk = (ghCwd: string, args: readonly string[]): string => {
    const res = evalSimpleGhShimInProcess(ghBin, args, ghCwd, probeEnv);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const ghFail = (ghCwd: string, args: readonly string[]): void => {
    const res = evalSimpleGhShimInProcess(ghBin, args, ghCwd, probeEnv);
    assert.notEqual(res.status, 0);
  };

  let lastWrittenGhState = '';
  const mergeAllowed = async (headSha: string, ghCwd: string, trunkShaForGh: string) => {
    const nextGhState = `${trunkShaForGh}\n${headSha}\n`;
    if (nextGhState !== lastWrittenGhState) {
      writeFileSync(join(ghBin, 'gh-state'), nextGhState);
      lastWrittenGhState = nextGhState;
    }
    if (!numericProjectionChecked) {
      const trunk = trunkShaForGh;
      assert.deepEqual(JSON.parse(ghOk(ghCwd, ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'])), {
        nameWithOwner: 'example/repo',
        defaultBranchRef: { name: 'main', target: { oid: trunk } },
        url: 'https://github.com/example/repo',
      });
      ghFail(ghCwd, ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url', '--repo', 'wrong/repo']);
      assert.deepEqual(JSON.parse(ghOk(ghCwd, ['pr', 'view', 'svega/task-1', '--json', 'number,state,headRefOid'])), {
        number: 42,
        state: 'OPEN',
        baseRefName: 'main',
        baseRefOid: trunk,
        headRefName: 'svega/task-1',
        headRefOid: headSha,
        statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      });
      const observedPr = JSON.parse(ghOk(ghCwd, [
        'pr', 'view', 'svega/task-1', '--json', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup',
      ])) as {
        number: number;
        state: string;
        headRefOid: string;
        mergedAt?: string | null;
        mergeCommit?: unknown;
        statusCheckRollup: readonly { __typename: string; name: string; status: string; conclusion: string }[];
      };
      assert.equal(observedPr.number, 42);
      assert.equal(observedPr.state, 'OPEN');
      assert.equal(observedPr.headRefOid, headSha);
      assert.equal(observedPr.mergedAt, undefined);
      assert.equal(observedPr.mergeCommit, undefined);
      assert.deepEqual(observedPr.statusCheckRollup, [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }]);
      ghFail(ghCwd, ['pr', 'view', 'svega/task-1', '--json', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup,url']);
      ghFail(ghCwd, ['pr', 'view', '42', '--json', 'number,state,headRefOid']);
      assert.deepEqual(JSON.parse(ghOk(ghCwd, ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'])), {
        state: 'OPEN',
        mergedAt: null,
        baseRefName: 'main',
        headRefOid: headSha,
        baseRefOid: trunk,
      });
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
        ghFail(ghCwd, args);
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

  const savedItem = () => {
    const store = JSON.parse(readFileSync(cachedStorePath, 'utf8')) as WorkStore;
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

  let cachedWorktreeRoot: string | undefined;
  const trace: Step<SavedState>[] = [];
  const observe = async (action: string) => {
    const item = savedItem();
    cachedWorktreeRoot = item.binding.worktreeRoot;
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
        mergeAllowed: await mergeAllowed(headSha, item.binding.worktreeRoot, item.binding.baseSha),
      },
    });
  };

  const commit = (file: string, source: string) => {
    const worktree = cachedWorktreeRoot ?? (cachedWorktreeRoot = savedItem().binding.worktreeRoot);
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
