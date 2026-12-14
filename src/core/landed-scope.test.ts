import assert from 'node:assert/strict';
import test from 'node:test';
import { selectLandedScope } from './landed-scope.js';

const original = { id: 'original', coveredFiles: ['src/old.ts'], driverId: 'cli', required: true };
const renamed = { id: 'renamed', coveredFiles: ['src/new.ts'], driverId: 'cli', required: true };
const optional = { id: 'optional', coveredFiles: ['src'], driverId: 'cli' };
const change = {
  changedPaths: ['src/old.ts'],
  firstParentFileCount: 1,
  changedFileCount: 1,
  featureMap: [original],
};

test('only required features can establish landed scope', () => {
  for (const featureMap of [[], [optional], [{ ...optional, required: false }]]) {
    assert.deepEqual(selectLandedScope({ ...change, featureMap }), {
      selected: [], reasons: ['No required feature map is defined at the merged commit.'],
    });
  }
  assert.deepEqual(selectLandedScope({ ...change, featureMap: [optional, original] }), {
    selected: [original], reasons: [],
  });
});

test('a merge needs changed paths even when both file counts are zero', () => {
  const empty = { ...change, changedPaths: [], firstParentFileCount: 0, changedFileCount: 0 };
  assert.deepEqual(selectLandedScope(empty), {
    selected: [], reasons: ['The merge commit changes no paths against its first parent.'],
  });
  assert.deepEqual(selectLandedScope(change), { selected: [original], reasons: [] });
});

test('a rename counts as one file and requires coverage of both names', () => {
  const rename = { ...change, changedPaths: ['src/old.ts', 'src/new.ts'] };
  assert.deepEqual(selectLandedScope({ ...rename, featureMap: [renamed, original] }), {
    selected: [renamed, original], reasons: [],
  });
  for (const [covered, missing] of [[original, 'src/new.ts'], [renamed, 'src/old.ts']] as const) {
    assert.deepEqual(selectLandedScope({ ...rename, featureMap: [optional, covered] }), {
      selected: [covered], reasons: [`No required feature covers: ${missing}`],
    });
  }
  assert.deepEqual(selectLandedScope({ ...rename, featureMap: [original, renamed], changedFileCount: 2 }), {
    selected: [original, renamed],
    reasons: ['The first-parent diff (1 files) does not account for the pull request (2 files).'],
  });
});

test('all overlapping required features stay selected when other paths are uncovered', () => {
  const directory = { ...optional, id: 'source', required: true };
  const input = { ...change, featureMap: [directory, original, renamed] };
  assert.deepEqual(selectLandedScope(input), { selected: [directory, original], reasons: [] });
  assert.deepEqual(selectLandedScope({
    ...input, changedPaths: ['src/old.ts', 'README.md', 'docs/cli.md'], firstParentFileCount: 3,
  }), { selected: [directory, original], reasons: ['No required feature covers: README.md, docs/cli.md'] });
});

test('directory coverage excludes prefix siblings and duplicate paths do not repeat results', () => {
  const directory = { ...original, coveredFiles: ['src/pay'] };
  const input = { ...change, featureMap: [directory], changedPaths: ['src/pay/a.ts', 'src/pay/a.ts'] };
  assert.deepEqual(selectLandedScope(input), { selected: [directory], reasons: [] });
  assert.deepEqual(selectLandedScope({
    ...input, changedPaths: [...input.changedPaths, 'src/payment.ts', 'src/payment.ts'], firstParentFileCount: 2,
  }), { selected: [directory], reasons: ['No required feature covers: src/payment.ts'] });
});

test('the first-parent diff may include more files than a pull request with a known count', () => {
  const input = {
    ...change, firstParentFileCount: 2, changedPaths: ['src/old.ts', 'src/new.ts'], featureMap: [original, renamed],
  };
  assert.deepEqual(selectLandedScope(input), { selected: [original, renamed], reasons: [] });
  assert.deepEqual(selectLandedScope({ ...input, changedFileCount: undefined }), {
    selected: [original, renamed],
    reasons: ['The first-parent diff (2 files) does not account for the pull request (unknown files).'],
  });
});

test('both counts must be nonnegative safe integers and a nonempty diff must count at least one file', () => {
  const input = { ...change, changedFileCount: 0 };
  assert.deepEqual(selectLandedScope(input), { selected: [original], reasons: [] });
  assert.ok(selectLandedScope({ ...input, firstParentFileCount: 0 }).reasons.length > 0);
  for (const count of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(selectLandedScope({ ...input, firstParentFileCount: count }).reasons.length > 0, `first parent ${count}`);
    assert.ok(selectLandedScope({ ...change, changedFileCount: count }).reasons.length > 0, `pull request ${count}`);
  }
});
