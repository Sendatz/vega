import assert from 'node:assert/strict';
import test from 'node:test';
import { isLandingPrView, isLandingRepoView, type LandingView } from './landing-view.test.fixture.js';

const repoArgs = ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'] as const;

const prFields = {
  before: 'state,mergedAt,baseRefName,headRefOid,baseRefOid',
  rollup: 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup',
  after: 'state,mergedAt,baseRefName,headRefOid,mergeCommit',
  auto: 'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest',
} as const satisfies Readonly<Record<LandingView, string>>;

function fieldsFor(view: LandingView): string {
  switch (view) {
    case 'before': return prFields.before;
    case 'rollup': return prFields.rollup;
    case 'after': return prFields.after;
    case 'auto': return prFields.auto;
  }
}

const repoCases: readonly (readonly [string, readonly string[], boolean])[] = [
  ['the repository identity query', repoArgs, true],
  ['an appended repository target', ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url', '--repo', 'other/project'], false],
  ['a joined command token', ['repo view', '--json', 'defaultBranchRef,nameWithOwner,url'], false],
  ['a split field token', ['repo', 'view', '--json', 'defaultBranchRef', 'nameWithOwner,url'], false],
  ['a different field order', ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef,url'], false],
  ['missing arguments', ['repo', 'view', '--json'], false],
  ['an incomplete command', ['repo', 'view'], false],
];

for (const [name, args, expected] of repoCases) {
  test(`repository view accepts only ${name}`, () => {
    assert.equal(isLandingRepoView(args), expected);
  });
}

const prPositiveCases: readonly (readonly [string, LandingView, readonly LandingView[]])[] = [
  ['before fields', 'before', ['before']],
  ['rollup fields', 'rollup', ['rollup']],
  ['after fields', 'after', ['after']],
  ['auto fields', 'auto', ['auto']],
  ['a member of multiple allowed views', 'after', ['before', 'after']],
];

for (const [name, view, allowed] of prPositiveCases) {
  test(`PR view accepts exact ${name}`, () => {
    assert.equal(isLandingPrView(['pr', 'view', '42', '--json', fieldsFor(view)], 42, allowed), true);
  });
}

const prNegativeCases: readonly (readonly [string, readonly string[], number, readonly LandingView[]])[] = [
  ['an appended repository target', ['pr', 'view', '42', '--json', prFields.before, '--repo', 'other/project'], 42, ['before']],
  ['a split field token', ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid', 'baseRefOid'], 42, ['before']],
  ['a joined command token', ['pr view', '42', '--json', prFields.before], 42, ['before']],
  ['a joined number token', ['pr', 'view 42', '--json', prFields.before], 42, ['before']],
  ['a different pull request', ['pr', 'view', '43', '--json', prFields.before], 42, ['before']],
  ['a different allowed field set', ['pr', 'view', '42', '--json', prFields.after], 42, ['before']],
  ['an empty allowed set', ['pr', 'view', '42', '--json', prFields.before], 42, []],
  ['missing fields', ['pr', 'view', '42', '--json'], 42, ['before']],
  ['missing arguments', ['pr', 'view', '42'], 42, ['before']],
];

for (const [name, args, pr, allowed] of prNegativeCases) {
  test(`PR view rejects ${name}`, () => {
    assert.equal(isLandingPrView(args, pr, allowed), false);
  });
}

test('PR view requires a positive safe integer', () => {
  const args = ['pr', 'view', '42', '--json', prFields.before] as const;
  for (const pr of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(isLandingPrView(args, pr, ['before']), false);
    assert.equal(isLandingPrView(['pr', 'view', String(pr), '--json', prFields.before], pr, ['before']), false);
  }
  assert.equal(isLandingPrView(['pr', 'view', String(Number.MAX_SAFE_INTEGER), '--json', prFields.before], Number.MAX_SAFE_INTEGER, ['before']), true);
});

test('view checks accept readonly arrays without changing them', () => {
  const args = Object.freeze(['pr', 'view', '42', '--json', prFields.before]);
  const allowed = Object.freeze(['before'] as const);
  assert.equal(isLandingRepoView(Object.freeze([...repoArgs])), true);
  assert.equal(isLandingPrView(args, 42, allowed), true);
  assert.deepEqual(args, ['pr', 'view', '42', '--json', prFields.before]);
  assert.deepEqual(allowed, ['before']);
});
