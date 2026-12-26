import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { inProcessCliWorkExecutor, initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { linkHostTools } from './host-tools.test.fixture.js';
import { ensureDir, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseHeadSync } from './core/git.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { immediateWorkExecResult, markImmediateWorkExecutor, type WorkExecutor } from './runners/work.js';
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

interface GhRefs {
  readonly trunk: string;
  readonly head: string;
}

function ghReply(args: readonly string[], { trunk, head }: GhRefs): unknown {
  const asks = (...expected: string[]) => isDeepStrictEqual(args, expected);
  if (asks('repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url')) {
    return {
      nameWithOwner: 'example/repo',
      defaultBranchRef: { name: 'main', target: { oid: trunk } },
      url: 'https://github.com/example/repo',
    };
  }
  if (asks('pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid')) {
    return { state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: head, baseRefOid: trunk };
  }
  if (asks('pr', 'view', 'svega/task-1', '--json', 'number,state,headRefOid')
    || asks('pr', 'view', 'svega/task-1', '--json', 'number,state,headRefOid,mergedAt,mergeCommit,statusCheckRollup')) {
    return {
      number: 42,
      state: 'OPEN',
      baseRefName: 'main',
      baseRefOid: trunk,
      headRefName: 'svega/task-1',
      headRefOid: head,
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    };
  }
  return requiredCiFixture(args, { repo: 'example/repo', branch: 'main', trunk, head });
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
  for (const dir of [home, bin, temp]) mkdirSync(dir);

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

  const run = async (args: readonly string[], workExecutor: WorkExecutor) => {
    const res = await runCliInProcess(['--cwd', repo, '--home', home, ...args], { cwd: repo, env, timeoutMs: 60_000, workExecutor });
    if (res.code !== 0) {
      throw Object.assign(new Error(`svega exited with ${res.code}: ${res.stderr}`), res);
    }
    return res;
  };

  const svega = async (...args: string[]) => {
    await run(args, inProcessCliWorkExecutor);
  };

  const checkMergeAction = (stdout: string) => (JSON.parse(stdout) as { readonly impact?: { readonly action: string } }).impact?.action;
  let numericProjectionChecked = options?.checkGhProjection !== true;
  const cachedCommonDir = realpathSync(join(repo, '.git'));
  const cachedStorePath = defaultWorkStorePath(resolveRepoStateDir(cachedCommonDir, env));

  let ghRefs: GhRefs = { trunk: '', head: '' };
  const runGh = (ghCwd: string, args: readonly string[]) => {
    const head = tryResolveLooseHeadSync(ghCwd) ?? git(ghCwd, 'rev-parse', 'HEAD');
    if (head !== ghRefs.head) return { status: 1, stdout: '', stderr: `head mismatch: ${head} != ${ghRefs.head}\n` };
    const reply = ghReply(args, ghRefs);
    return reply === undefined
      ? { status: 1, stdout: '', stderr: `Unexpected gh invocation: ${args.join(' ')}\n` }
      : { status: 0, stdout: `${JSON.stringify(reply)}\n`, stderr: '' };
  };
  const probeExecutor = markImmediateWorkExecutor((command, args, execOptions) => {
    if (command !== 'gh') return inProcessCliWorkExecutor(command, args, execOptions);
    const { status, stdout, stderr } = runGh(execOptions.cwd, args);
    return immediateWorkExecResult({
      exitCode: status,
      signal: null,
      timedOut: false,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from(stderr),
      durationMs: 0,
    });
  });

  const ghOk = (ghCwd: string, args: readonly string[]): string => {
    const res = runGh(ghCwd, args);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const ghFail = (ghCwd: string, args: readonly string[]): void => {
    const res = runGh(ghCwd, args);
    assert.notEqual(res.status, 0);
  };

  const mergeAllowed = async (headSha: string, ghCwd: string, trunkShaForGh: string) => {
    ghRefs = { trunk: trunkShaForGh, head: headSha };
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
      const { stdout } = await run(['task', 'check-merge', 'task-1', '--json'], probeExecutor);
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

  let worktreeGitDir: string | undefined;
  const readHead = (worktree: string): string => {
    if (worktreeGitDir === undefined) {
      const link = readFileSync(join(worktree, '.git'), 'utf8').trim();
      assert.ok(link.startsWith('gitdir: '), `unexpected worktree link ${link}`);
      worktreeGitDir = resolve(worktree, link.slice('gitdir: '.length));
    }
    const head = readFileSync(join(worktreeGitDir, 'HEAD'), 'utf8').trim();
    return head.startsWith('ref: ')
      ? readFileSync(join(cachedCommonDir, head.slice('ref: '.length)), 'utf8').trim()
      : head;
  };

  let cachedWorktreeRoot: string | undefined;
  const trace: Step<SavedState>[] = [];
  const observe = async (action: string) => {
    const item = savedItem();
    cachedWorktreeRoot = item.binding.worktreeRoot;
    if (heads.length === 0) heads.push(item.binding.baseSha);
    const headSha = readHead(item.binding.worktreeRoot);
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
