import assert from 'node:assert/strict';
import test from 'node:test';
import {
  executeReviewedLanding,
  executeSafeLanding,
  type CandidateConfirmation,
  type EvaluatedTrunkImpact,
  type LandingExecutor,
  type SafeLandingInput,
} from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { repositoryQueueFixture, requiredCiFixture } from './required-ci.test.fixture.js';

const HEAD = '2b240d5683fdb06e5a3198f8aeb6c77878389e58';
const TRUNK = 'b'.repeat(40);
const MERGED = 'd'.repeat(40);
const MOVED_HEAD = 'c'.repeat(40);
const MOVED_TRUNK = 'e'.repeat(40);
const APP = 'owner/repo';
const CONFIRMATION_BLOCKED = 'Reviewed landing requires explicit confirmation of the pinned merge target.';

type ConfirmationTarget = Parameters<CandidateConfirmation>[0];

const impact: EvaluatedTrunkImpact = {
  action: 'merge',
  reasons: ['Verified'],
  overlappingFiles: [],
  lockfileChangedOnBoth: false,
  callerFilesChanged: [],
  carriedByPatchId: false,
  evaluatedRefs: { head: HEAD, trunk: TRUNK },
};

function mergeArgs(mergeQueue: boolean): string[] {
  return ['pr', 'merge', '42', '--squash', ...(mergeQueue ? ['--auto'] : []), '--match-head-commit', HEAD];
}

function eventLabel(args: readonly string[]): string {
  if (isLandingRepoView(args)) return 'repo-read';
  if (args[0] === 'pr' && args[1] === 'view') return 'pr-view';
  if (args[0] === 'pr' && args[1] === 'merge') return 'merge-write';
  if (args[0] === 'api' && args[1]?.includes('/rules/branches/') === true) return 'rules-read';
  if (args[0] === 'api' && args[1]?.includes('/branches/') === true) return 'branch-read';
  if (args[0] === 'api' && args[1] === 'graphql'
    && args.some(argument => argument.startsWith('query=') && argument.includes('mergeQueueEntry'))) return 'queue-read';
  if (repositoryQueueFixture(args, { repo: APP, branch: 'main', trunk: TRUNK }) !== undefined) return 'repository-queue-read';
  if (args[0] === 'api' && args[1] === 'graphql') return 'ci-read';
  return args.join(' ');
}

function fakeGitHub(mergeQueue: boolean) {
  const calls: string[][] = [];
  const events: string[] = [];
  let writes = 0;
  const executor: LandingExecutor = async (command, args) => {
    assert.equal(command, 'gh');
    calls.push([...args]);
    events.push(eventLabel(args));
    const requiredCi = requiredCiFixture(args, { repo: APP, branch: 'main', head: HEAD, trunk: TRUNK });
    if (requiredCi !== undefined) return { stdout: JSON.stringify(requiredCi) };
    const repositoryQueue = repositoryQueueFixture(args, { repo: APP, branch: 'main', trunk: TRUNK });
    if (repositoryQueue !== undefined) return { stdout: JSON.stringify(repositoryQueue) };
    if (isLandingRepoView(args)) {
      return { stdout: JSON.stringify({
        defaultBranchRef: { name: 'main', target: { oid: TRUNK } },
        nameWithOwner: APP,
      }) };
    }
    if (isLandingPrView(args, 42, ['before', 'after', 'auto'])) {
      return { stdout: JSON.stringify({
        state: writes > 0 && !mergeQueue ? 'MERGED' : 'OPEN',
        mergedAt: writes > 0 && !mergeQueue ? '2026-12-15T00:00:00Z' : null,
        baseRefName: 'main',
        headRefOid: HEAD,
        baseRefOid: TRUNK,
        mergeCommit: writes > 0 && !mergeQueue ? { oid: MERGED } : null,
        ...(writes > 0 && mergeQueue ? { autoMergeRequest: { enabledAt: '2026-12-15T00:00:00Z' } } : {}),
      }) };
    }
    const expectedMerge = mergeArgs(mergeQueue);
    if (args.length === expectedMerge.length && expectedMerge.every((argument, index) => args[index] === argument)) {
      writes += 1;
      return { stdout: '' };
    }
    if (args[0] === 'api' && args[1] === 'graphql'
      && args.some(argument => argument.startsWith('query=') && argument.includes('mergeQueueEntry'))) {
      return { stdout: JSON.stringify({ data: { repository: { pullRequest: {
        state: 'OPEN',
        baseRefName: 'main',
        headRefOid: HEAD,
        mergeQueueEntry: { state: 'QUEUED', headCommit: { oid: HEAD } },
      } } } }) };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { executor, calls, events, writes: () => writes };
}

function inputFor(executor: LandingExecutor, mergeQueue: boolean, impactValue: EvaluatedTrunkImpact = impact): SafeLandingInput {
  return { repoRoot: '/fixture', prNumber: 42, mode: 'full', impact: impactValue, executor, mergeQueue };
}

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';
  test(`${mode} reviewed landing confirms the pinned target once after live CI and before one write`, async () => {
    const github = fakeGitHub(mergeQueue);
    let confirmations = 0;
    let target: ConfirmationTarget | undefined;
    const confirm: CandidateConfirmation = async candidate => {
      confirmations += 1;
      target = candidate;
      github.events.push('confirm');
      return true;
    };
    const result = await executeReviewedLanding(inputFor(github.executor, mergeQueue), confirm);
    assert.equal(result.status, mergeQueue ? 'queued' : 'merged', result.reason);
    assert.equal(github.writes(), 1);
    assert.equal(confirmations, 1);
    if (target === undefined) assert.fail('confirmation did not run');
    assert.deepEqual(target, { prNumber: 42, headSha: HEAD, trunkSha: TRUNK, mergeQueue });
    assert.notStrictEqual(target, impact.evaluatedRefs);
    const confirmIndex = github.events.indexOf('confirm');
    const mergeIndex = github.events.indexOf('merge-write');
    assert.ok(confirmIndex > github.events.indexOf('repo-read'));
    assert.ok(confirmIndex > github.events.indexOf('branch-read'));
    assert.ok(confirmIndex > github.events.indexOf('rules-read'));
    assert.ok(confirmIndex > github.events.indexOf('ci-read'));
    assert.ok(mergeIndex > confirmIndex);
    const mergeCallIndex = github.calls.findIndex(args => args[0] === 'pr' && args[1] === 'merge');
    assert.deepEqual(github.calls[mergeCallIndex], mergeArgs(mergeQueue));
  });
}

type ConfirmFactory = (count: () => void) => CandidateConfirmation;

const blockedControls: readonly { readonly name: string; readonly make: ConfirmFactory; readonly expectedCalls: number }[] = [
  {
    name: 'omitted',
    make: () => undefined as unknown as CandidateConfirmation,
    expectedCalls: 0,
  },
  {
    name: 'invalid',
    make: () => 'yes' as unknown as CandidateConfirmation,
    expectedCalls: 0,
  },
  {
    name: 'throwing',
    make: count => _target => {
      count();
      throw new Error('secret synchronous detail');
    },
    expectedCalls: 1,
  },
  {
    name: 'rejecting',
    make: count => async _target => {
      count();
      throw new Error('secret rejection detail');
    },
    expectedCalls: 1,
  },
  {
    name: 'false',
    make: count => async _target => {
      count();
      return false;
    },
    expectedCalls: 1,
  },
  {
    name: 'truthy non-true',
    make: count => async _target => {
      count();
      return 1 as unknown as boolean;
    },
    expectedCalls: 1,
  },
];

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';
  for (const control of blockedControls) {
    test(`${mode} reviewed landing blocks a ${control.name} confirmation without a write`, async () => {
      const github = fakeGitHub(mergeQueue);
      let confirmations = 0;
      const confirm = control.make(() => {
        confirmations += 1;
      });
      const result = await executeReviewedLanding(inputFor(github.executor, mergeQueue), confirm);
      assert.deepEqual(result, { status: 'blocked', reason: CONFIRMATION_BLOCKED });
      assert.equal(confirmations, control.expectedCalls);
      assert.equal(github.writes(), 0);
      assert.equal(github.calls.some(args => args[0] === 'pr' && args[1] === 'merge'), false);
      assert.equal(result.reason.includes('secret'), false);
    });
  }
}

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';
  test(`${mode} reviewed landing never confirms a dry run`, async () => {
    const github = fakeGitHub(mergeQueue);
    let confirmations = 0;
    const confirm: CandidateConfirmation = async () => {
      confirmations += 1;
      return true;
    };
    const result = await executeReviewedLanding({ ...inputFor(github.executor, mergeQueue), dryRun: true }, confirm);
    assert.equal(result.status, 'dry-run');
    assert.equal(confirmations, 0);
    assert.equal(github.writes(), 0);
    assert.equal(github.calls.length, 0);
  });

  test(`${mode} reviewed landing never confirms a failed precheck`, async () => {
    const github = fakeGitHub(mergeQueue);
    let confirmations = 0;
    const confirm: CandidateConfirmation = async () => {
      confirmations += 1;
      return true;
    };
    const result = await executeReviewedLanding(
      inputFor(github.executor, mergeQueue, { ...impact, action: 'check-merge-result' }),
      confirm,
    );
    assert.equal(result.status, 'blocked');
    assert.equal(confirmations, 0);
    assert.equal(github.writes(), 0);
    assert.equal(github.calls.length, 0);
  });
}

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';
  test(`${mode} manual landing never reads or inspects a loose confirmation property`, async () => {
    const github = fakeGitHub(mergeQueue);
    let looseReads = 0;
    const input = new Proxy(inputFor(github.executor, mergeQueue), {
      get(target, property, receiver) {
        if (property === 'confirmCandidate') {
          looseReads += 1;
          return async () => false;
        }
        return Reflect.get(target, property, receiver);
      },
      getOwnPropertyDescriptor(target, property) {
        if (property === 'confirmCandidate') looseReads += 1;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    const result = await executeSafeLanding(input);
    assert.equal(result.status, mergeQueue ? 'queued' : 'merged', result.reason);
    assert.equal(github.writes(), 1);
    assert.equal(looseReads, 0);
  });
}

function replaceLooseConfirmation(input: SafeLandingInput, count: () => void): void {
  Object.defineProperty(input, 'confirmCandidate', {
    configurable: true,
    value: async () => {
      count();
      return false;
    },
  });
}

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';
  test(`${mode} reviewed landing pins evaluated refs and ignores replacement loose confirmations`, async () => {
    const github = fakeGitHub(mergeQueue);
    const input = inputFor(github.executor, mergeQueue);
    let looseCalls = 0;
    const replaceLoose = () => replaceLooseConfirmation(input, () => {
      looseCalls += 1;
    });
    Object.defineProperty(input, 'executor', {
      configurable: true,
      get() {
        replaceLoose();
        return github.executor;
      },
    });
    Object.defineProperty(input, 'requiredChecks', {
      configurable: true,
      get() {
        replaceLoose();
        return undefined;
      },
    });

    let evaluatedRefsReads = 0;
    let headReads = 0;
    let trunkReads = 0;
    const hostileRefs = {};
    Object.defineProperties(hostileRefs, {
      head: {
        configurable: true,
        enumerable: true,
        get() {
          headReads += 1;
          return headReads === 1 ? HEAD : MOVED_HEAD;
        },
      },
      trunk: {
        configurable: true,
        enumerable: true,
        get() {
          trunkReads += 1;
          return trunkReads === 1 ? TRUNK : MOVED_TRUNK;
        },
      },
    });
    const hostileImpact: EvaluatedTrunkImpact = { ...impact };
    Object.defineProperty(hostileImpact, 'evaluatedRefs', {
      configurable: true,
      enumerable: true,
      get() {
        evaluatedRefsReads += 1;
        replaceLoose();
        return hostileRefs;
      },
    });
    Object.defineProperty(input, 'impact', { configurable: true, value: hostileImpact });

    let confirmations = 0;
    let target: ConfirmationTarget | undefined;
    const confirm: CandidateConfirmation = async candidate => {
      confirmations += 1;
      target = candidate;
      return true;
    };
    const result = await executeReviewedLanding(input, confirm);
    assert.equal(result.status, mergeQueue ? 'queued' : 'merged', result.reason);
    assert.equal(github.writes(), 1);
    assert.equal(looseCalls, 0);
    assert.equal(confirmations, 1);
    assert.equal(evaluatedRefsReads, 1);
    assert.equal(headReads, 1);
    assert.equal(trunkReads, 1);
    if (target === undefined) assert.fail('confirmation did not run');
    assert.deepEqual(target, { prNumber: 42, headSha: HEAD, trunkSha: TRUNK, mergeQueue });
    const mergeCallIndex = github.calls.findIndex(args => args[0] === 'pr' && args[1] === 'merge');
    assert.deepEqual(github.calls[mergeCallIndex], mergeArgs(mergeQueue));
  });

  test(`${mode} reviewed landing writes pinned refs when confirmation mutates the loose objects`, async () => {
    const mutableRefs = { head: HEAD, trunk: TRUNK };
    const mutableImpact: EvaluatedTrunkImpact = { ...impact, evaluatedRefs: mutableRefs };
    const github = fakeGitHub(mergeQueue);
    const confirm: CandidateConfirmation = async target => {
      mutableRefs.head = MOVED_HEAD;
      mutableRefs.trunk = MOVED_TRUNK;
      Object.defineProperty(target, 'headSha', { value: MOVED_HEAD });
      Object.defineProperty(target, 'trunkSha', { value: MOVED_TRUNK });
      return true;
    };
    const result = await executeReviewedLanding(inputFor(github.executor, mergeQueue, mutableImpact), confirm);
    assert.equal(result.status, mergeQueue ? 'queued' : 'merged', result.reason);
    assert.equal(github.writes(), 1);
    const mergeCallIndex = github.calls.findIndex(args => args[0] === 'pr' && args[1] === 'merge');
    assert.deepEqual(github.calls[mergeCallIndex], mergeArgs(mergeQueue));
  });
}

type LooseConfirmationInput = SafeLandingInput & { confirmCandidate?: unknown };
type LooseMutation = 'delete' | 'replace';
type LooseGetter = 'executor' | 'requiredChecks' | 'evaluatedRefs';

function mutateLooseConfirmation(input: LooseConfirmationInput, mutation: LooseMutation, count: () => void): void {
  if (mutation === 'delete') {
    delete input.confirmCandidate;
    return;
  }
  replaceLooseConfirmation(input, count);
}

function installLooseMutatingGetter(
  input: LooseConfirmationInput,
  getter: LooseGetter,
  executor: LandingExecutor,
  mutate: () => void,
): void {
  if (getter === 'executor') {
    Object.defineProperty(input, 'executor', {
      configurable: true,
      get() {
        mutate();
        return executor;
      },
    });
    return;
  }
  if (getter === 'requiredChecks') {
    Object.defineProperty(input, 'requiredChecks', {
      configurable: true,
      get() {
        mutate();
        return undefined;
      },
    });
    return;
  }
  const hostileImpact: EvaluatedTrunkImpact = { ...impact };
  Object.defineProperty(hostileImpact, 'evaluatedRefs', {
    configurable: true,
    enumerable: true,
    get() {
      mutate();
      return { head: HEAD, trunk: TRUNK };
    },
  });
  Object.defineProperty(input, 'impact', { configurable: true, value: hostileImpact });
}

for (const mergeQueue of [false, true]) {
  const mode = mergeQueue ? 'queued' : 'direct';
  for (const getter of ['executor', 'requiredChecks', 'evaluatedRefs'] as const) {
    for (const mutation of ['delete', 'replace'] as const) {
      test(`${mode} reviewed landing uses the explicit rejection when ${getter} ${mutation} loose confirmation`, async () => {
        const github = fakeGitHub(mergeQueue);
        const input = inputFor(github.executor, mergeQueue) as LooseConfirmationInput;
        let looseCalls = 0;
        const countLoose = () => {
          looseCalls += 1;
        };
        replaceLooseConfirmation(input, countLoose);
        let getterReads = 0;
        installLooseMutatingGetter(input, getter, github.executor, () => {
          getterReads += 1;
          mutateLooseConfirmation(input, mutation, countLoose);
        });

        let confirmations = 0;
        let target: ConfirmationTarget | undefined;
        const confirm: CandidateConfirmation = async candidate => {
          confirmations += 1;
          target = candidate;
          throw new Error('secret rejection detail');
        };
        const result = await executeReviewedLanding(input, confirm);
        assert.deepEqual(result, { status: 'blocked', reason: CONFIRMATION_BLOCKED });
        assert.equal(result.reason.includes('secret'), false);
        assert.ok(getterReads > 0);
        assert.equal(confirmations, 1);
        assert.equal(looseCalls, 0);
        assert.equal(github.writes(), 0);
        assert.equal(github.calls.some(args => args[0] === 'pr' && args[1] === 'merge'), false);
        if (target === undefined) assert.fail('confirmation did not run');
        assert.deepEqual(target, { prNumber: 42, headSha: HEAD, trunkSha: TRUNK, mergeQueue });
        assert.equal('confirmCandidate' in input, mutation === 'replace');
      });
    }
  }
}
