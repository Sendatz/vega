import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { executeSafeLanding, type EvaluatedTrunkImpact, type LandingExecutor, type SafeLandingInput } from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';

const HEAD = 'b'.repeat(40);
const TRUNK = 'a'.repeat(40);
const MERGED = 'd'.repeat(40);
const NOW = '2020-01-02T00:30:00.000Z';
const LAST = '2020-01-02T00:59:59.999Z';
const EXPIRES = '2020-01-02T01:00:00.000Z';
const QUEUE = { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } };
const REQUIRED = { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build', integration_id: 42 }] } };

const ordinary: EvaluatedTrunkImpact = Object.freeze({
  action: 'merge', reasons: ['Verified'], overlappingFiles: [], lockfileChangedOnBoth: false,
  callerFilesChanged: [], carriedByPatchId: false, evaluatedRefs: { head: HEAD, trunk: TRUNK },
});
const excepted: EvaluatedTrunkImpact = Object.freeze({
  ...ordinary, evaluatedRefs: { head: HEAD, trunk: TRUNK, exceptionExpiresAt: EXPIRES },
});

const CONFIRM_QUERY = 'query($owner:String!,$name:String!,$branch:String!,$qualified:String!)'
  + '{repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}';

function confirmation(repository: Record<string, unknown> = {}, branch = 'main') {
  return { data: { repository: {
    nameWithOwner: 'owner/repo', ref: { name: branch, target: { oid: TRUNK } }, mergeQueue: null, ...repository,
  } } };
}

interface Remote {
  readonly branch?: string;
  readonly url?: string;
  readonly confirmation?: unknown;
  readonly onConfirmationRead?: () => void;
  readonly checks?: readonly string[];
  readonly conclusion?: string;
  readonly rules: unknown;
  readonly onRulesRead?: () => void;
  readonly onResultsRead?: () => void;
}

function fakeGitHub({
  checks = [], conclusion = 'SUCCESS', rules, onRulesRead, onResultsRead, branch = 'main', url,
  confirmation: answer = confirmation({}, branch), onConfirmationRead,
}: Remote) {
  const merges: string[][] = [];
  const unexpected: string[] = [];
  const confirmations: string[][] = [];
  let ruleReads = 0;
  const host = url === undefined ? undefined : new URL(url).host;
  const route = `repos/owner/repo/branches/${encodeURIComponent(branch)}`;
  const rulesRoute = `repos/owner/repo/rules/branches/${encodeURIComponent(branch)}?per_page=100`;
  const executor: LandingExecutor = async (command, received) => {
    assert.equal(command, 'gh');
    let args = received;
    if (host !== undefined && args[0] === 'api') {
      if (args.at(-2) !== '--hostname' || args.at(-1) !== host) {
        unexpected.push(args.join(' '));
        throw new Error('api call without the repository host');
      }
      args = args.slice(0, -2);
    }
    const json = (value: unknown) => ({ stdout: JSON.stringify(value) });
    if (isLandingRepoView(args)) {
      return json({
        defaultBranchRef: { name: branch, target: { oid: TRUNK } }, nameWithOwner: 'owner/repo',
        ...(url === undefined ? {} : { url }),
      });
    }
    if (isLandingPrView(args, 42, ['before', 'after', 'auto'])) {
      const merged = merges.length > 0 && !merges.some((merge) => merge.includes('--auto'));
      return json({
        state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? NOW : null, baseRefName: branch,
        headRefOid: HEAD, baseRefOid: TRUNK, mergeCommit: merged ? { oid: MERGED } : null,
      });
    }
    if (args.join(' ') === `api ${route}`) {
      return json({
        name: branch, commit: { sha: TRUNK },
        protection: { required_status_checks: { contexts: checks, checks: checks.map((context) => ({ context, app_id: 42 })) } },
      });
    }
    if (args.join(' ') === `api ${rulesRoute} --paginate --slurp`) {
      ruleReads += 1;
      onRulesRead?.();
      if (rules instanceof Error) throw rules;
      return json(rules);
    }
    if (args[0] === 'api' && args[1] === 'graphql' && args.includes(`oid=${HEAD}`)) {
      onResultsRead?.();
      return json([{ data: { repository: { object: { oid: HEAD, statusCheckRollup: { contexts: { totalCount: 1, nodes: [
        { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion, checkSuite: { app: { databaseId: 42 } } },
      ], pageInfo: { hasNextPage: false, endCursor: null } } } } } } }]);
    }
    if (args[0] === 'api' && args[1] === 'graphql' && args.includes(`qualified=refs/heads/${branch}`)) {
      assert.deepEqual(args, [
        'api', 'graphql', '-f', `query=${CONFIRM_QUERY}`, '-f', 'owner=owner', '-f', 'name=repo',
        '-f', `branch=${branch}`, '-f', `qualified=refs/heads/${branch}`,
      ]);
      confirmations.push([...received]);
      onConfirmationRead?.();
      if (answer instanceof Error) throw answer;
      return json(answer);
    }
    if (args[0] === 'api' && args[1] === 'graphql' && args.includes('number=42')) {
      return json({ data: { repository: { pullRequest: {
        state: 'OPEN', baseRefName: 'main', headRefOid: HEAD, mergeQueueEntry: { state: 'QUEUED', headCommit: { oid: HEAD } },
      } } } });
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      merges.push([...args]);
      return { stdout: '' };
    }
    unexpected.push(args.join(' '));
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { executor, merges, unexpected, confirmations, ruleReads: () => ruleReads };
}

function clock(t: TestContext): void {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
}

async function land(impact: EvaluatedTrunkImpact, remote: Remote, extra: Partial<SafeLandingInput> = {}) {
  const github = fakeGitHub(remote);
  const result = await executeSafeLanding({
    repoRoot: '/fixture', prNumber: 42, mode: 'full', impact, executor: github.executor, ...extra,
  });
  return { result, ...github };
}

test('an exception is never written when the branch requires a queue', async (t) => {
  clock(t);
  for (const [label, remote] of [
    ['second page with green checks', { checks: ['build'], rules: [[REQUIRED], [QUEUE]] }],
    ['no required checks', { rules: [[QUEUE]] }],
  ] as const) {
    const { result, merges, ruleReads } = await land(excepted, remote);
    assert.equal(result.status, 'blocked', label);
    assert.match(result.reason, /policy exception.*manual.*requires a merge queue/i, label);
    assert.match(result.reason, /\. Fix the finding, then run fresh checks and review without the exception\.$/, label);
    assert.equal(merges.length, 0, label);
    assert.equal(ruleReads(), 1, label);
  }
});

test('unreadable or missing rules keep the CI refusal and write nothing', async (t) => {
  clock(t);
  for (const rules of [new Error('rules'), [], null, [[QUEUE, { type: '' }]]]) {
    const { result, merges, ruleReads } = await land(excepted, { rules });
    assert.deepEqual(result, {
      status: 'blocked', reason: `Required CI for ${HEAD} is list-unreadable. Read CI again before landing.`,
    });
    assert.equal(merges.length, 0);
    assert.equal(ruleReads(), 1);
  }
});

test('failed required CI is reported ahead of the queue', async (t) => {
  clock(t);
  const { result, merges } = await land(excepted, { checks: ['build'], conclusion: 'FAILURE', rules: [[QUEUE]] });
  assert.deepEqual(result, { status: 'blocked', reason: `Required CI for ${HEAD} is failed. Read CI again before landing.` });
  assert.equal(merges.length, 0);
});

test('an exception merges once when the queue is confirmed absent, up to the last millisecond', async (t) => {
  clock(t);
  t.mock.timers.setTime(Date.parse(LAST));
  for (const [label, remote] of [
    ['no required checks', { rules: [[]] }],
    ['green checks', { checks: ['build'], rules: [[REQUIRED]] }],
  ] as const) {
    const { result, merges, ruleReads } = await land(excepted, remote);
    assert.equal(result.status, 'merged', `${label}: ${result.reason}`);
    assert.deepEqual(merges, [['pr', 'merge', '42', '--squash', '--match-head-commit', HEAD]], label);
    assert.equal(ruleReads(), 1, label);
  }
});

test('ordinary landing on a queued branch is unaffected', async (t) => {
  clock(t);
  for (const [mergeQueue, status, flags] of [[false, 'merged', []], [true, 'queued', ['--auto']]] as const) {
    const { result, merges, ruleReads } = await land(ordinary, { checks: ['build'], rules: [[REQUIRED], [QUEUE]] }, { mergeQueue });
    assert.equal(result.status, status, result.reason);
    assert.deepEqual(merges, [['pr', 'merge', '42', '--squash', ...flags, '--match-head-commit', HEAD]]);
    assert.equal(ruleReads(), 1);
  }
});

test('an exception that expires during the last policy read is never written', async (t) => {
  clock(t);
  const expire = () => t.mock.timers.setTime(Date.parse(EXPIRES));
  for (const [label, remote] of [
    ['rules read', { rules: [[]], onRulesRead: expire }],
    ['results read', { checks: ['build'], rules: [[REQUIRED]], onResultsRead: expire }],
  ] as const) {
    t.mock.timers.setTime(Date.parse(NOW));
    const { result, merges } = await land(excepted, remote);
    assert.equal(result.status, 'blocked', label);
    assert.match(result.reason, /policy exception.*expired/i, label);
    assert.equal(merges.length, 0, label);
  }
});

const UNCONFIRMED = /^Policy exception allows only a direct manual landing, but GitHub did not confirm that main has no merge queue\. Fix the finding, then run fresh checks and review without the exception\.$/;
const QUEUED = /^Policy exception allows only a direct manual landing, but main requires a merge queue\. Fix the finding, then run fresh checks and review without the exception\.$/;

test('a queue reported by the repository blocks an exception that has no queue rule', async (t) => {
  clock(t);
  for (const [label, checks, rules] of [['no required checks', [], [[]]], ['green checks', ['build'], [[REQUIRED]]]] as const) {
    const { result, merges, confirmations, unexpected } = await land(excepted, {
      checks, rules, confirmation: confirmation({ mergeQueue: { id: 'MQ_1' } }),
    });
    assert.equal(result.status, 'blocked', label);
    assert.match(result.reason, QUEUED, label);
    assert.equal(confirmations.length, 1, label);
    assert.equal(merges.length, 0, label);
    assert.deepEqual(unexpected, [], label);
  }
});

test('an unconfirmed queue answer blocks an exception before any write', async (t) => {
  clock(t);
  const { data } = confirmation();
  const answers: readonly (readonly [string, unknown])[] = [
    ['request failure', new Error('gh exited 1')],
    ['errors with partial data', { data, errors: [{ message: 'partial' }] }],
    ['malformed errors', { data, errors: { message: 'partial' } }],
    ['null response', null],
    ['list response', [confirmation()]],
    ['no data', {}],
    ['null repository', { data: { repository: null } }],
    ['absent queue field', confirmation({ mergeQueue: undefined })],
    ['false queue field', confirmation({ mergeQueue: false })],
    ['empty queue list', confirmation({ mergeQueue: [] })],
    ['queue object without id', confirmation({ mergeQueue: {} })],
    ['blank queue id', confirmation({ mergeQueue: { id: '  ' } })],
    ['numeric queue id', confirmation({ mergeQueue: { id: 17 } })],
    ['absent repository name', confirmation({ nameWithOwner: undefined })],
    ['another repository', confirmation({ nameWithOwner: 'owner/other' })],
    ['missing ref', confirmation({ ref: null })],
    ['another branch', confirmation({ ref: { name: 'Main', target: { oid: TRUNK } } })],
    ['qualified branch name', confirmation({ ref: { name: 'refs/heads/main', target: { oid: TRUNK } } })],
    ['missing target', confirmation({ ref: { name: 'main', target: null } })],
    ['another trunk', confirmation({ ref: { name: 'main', target: { oid: MERGED } } })],
  ];
  for (const [label, answer] of answers) {
    const { result, merges, confirmations, unexpected } = await land(excepted, { rules: [[]], confirmation: answer });
    assert.equal(result.status, 'blocked', label);
    assert.match(result.reason, UNCONFIRMED, label);
    assert.equal(confirmations.length, 1, label);
    assert.equal(merges.length, 0, label);
    assert.deepEqual(unexpected, [], label);
  }
});

test('the queue confirmation uses the exact branch and the same host as the other reads', async (t) => {
  clock(t);
  const host = 'github.example.test:8443';
  const { result, merges, confirmations, unexpected, ruleReads } = await land(excepted, {
    branch: 'Release/Main', url: `https://${host}/owner/repo`, rules: [[]],
  });
  assert.equal(result.status, 'merged', result.reason);
  assert.deepEqual(confirmations.map((args) => args.slice(-2)), [['--hostname', host]]);
  assert.equal(ruleReads(), 1);
  assert.equal(merges.length, 1);
  assert.deepEqual(unexpected, []);
});

test('the queue is not confirmed for ordinary landings or after an earlier blocker', async (t) => {
  clock(t);
  for (const [label, impact, remote, extra] of [
    ['ordinary direct', ordinary, { rules: [[]] }, {}],
    ['ordinary queued', ordinary, { rules: [[QUEUE]] }, { mergeQueue: true }],
    ['declared queue', excepted, { rules: [[QUEUE]] }, {}],
    ['failed CI', excepted, { checks: ['build'], conclusion: 'FAILURE', rules: [[]] }, {}],
    ['unreadable rules', excepted, { rules: [] }, {}],
    ['queued request', excepted, { rules: [[]] }, { mergeQueue: true }],
    ['dry run', excepted, { rules: [[]] }, { dryRun: true }],
  ] as const) {
    const { confirmations, unexpected } = await land(impact, remote, extra);
    assert.equal(confirmations.length, 0, label);
    assert.deepEqual(unexpected, [], label);
  }
});

test('an exception that expires during the queue confirmation is never written', async (t) => {
  clock(t);
  const { result, merges, confirmations } = await land(excepted, {
    rules: [[]], onConfirmationRead: () => t.mock.timers.setTime(Date.parse(EXPIRES)),
  });
  assert.equal(confirmations.length, 1);
  assert.equal(result.status, 'blocked', result.reason);
  assert.match(result.reason, /policy exception.*expired/i);
  assert.equal(merges.length, 0);
});
