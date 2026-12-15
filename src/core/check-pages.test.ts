import assert from 'node:assert/strict';
import test from 'node:test';
import { readCheckPages } from './check-pages.js';

const head = 'a'.repeat(40);
const required = ['test', 'lint'];
const bindings = [{ name: 'test', appId: 8 }];
const job = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { databaseId: 8 } } };
const legacy = { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS' };
const info = { hasNextPage: false, endCursor: null };
const page = (nodes: readonly unknown[], total = nodes.length, more = false, oid = head) => ({
  data: { repository: { object: { oid, statusCheckRollup: {
    contexts: { nodes, totalCount: total, pageInfo: more ? { hasNextPage: true, endCursor: 'cursor' } : info },
  } } } },
});
const read = (pages: unknown) => readCheckPages(pages, head, required, bindings);

test('keep nodes in page order after checking commit and source', () => {
  const pages = [page([legacy], 2, true), page([job], 2)];
  const original = structuredClone(pages);
  assert.deepEqual(read(pages), { kind: 'rollup', nodes: [legacy, job] });
  assert.deepEqual(pages, original);
});

test('null rollup and absent required names stay empty for the missing check classifier', () => {
  assert.deepEqual(read([{ data: { repository: { object: { oid: head, statusCheckRollup: null } } } }]), { kind: 'rollup', nodes: [] });
  assert.deepEqual(read([page([])]), { kind: 'rollup', nodes: [] });
  assert.deepEqual(read([page([legacy])]), { kind: 'rollup', nodes: [legacy] });
});

test('an unambiguous failure or pending result reaches classification', () => {
  for (const outcome of [{ status: 'COMPLETED', conclusion: 'CANCELLED' }, { status: 'QUEUED', conclusion: null }]) {
    const result = { ...job, ...outcome };
    assert.deepEqual(read([page([result])]), { kind: 'rollup', nodes: [result] });
  }
});

test('unrelated duplicates do not affect the required names', () => {
  const other = { ...job, name: 'TEST' };
  assert.deepEqual(read([page([other, other, job])]), { kind: 'rollup', nodes: [other, other, job] });
});

function held(pages: unknown) {
  const result = read(pages);
  assert.equal(result.kind, 'unreadable');
  if (result.kind === 'unreadable') assert.ok(result.reason.trim());
}

test('check the exact app binding and reject ambiguous required names', () => {
  for (const checkSuite of [undefined, null, {}, { app: null }, { app: { databaseId: 9 } }, { app: { databaseId: '8' } }]) {
    held([page([{ ...job, checkSuite }])]);
  }
  held([page([{ ...legacy, context: 'test' }])]);
  held([page([job, job])]);
  held([page([job], 2, true), page([job], 2)]);
  held([page([legacy, { ...job, name: 'lint' }])]);
});

test('hold a wrong head, malformed or incomplete pages and partial errors', () => {
  for (const response of [undefined, {}, [], [null], [{}], [{ data: { repository: { object: { oid: head } } } }],
    [page([job], 1, false, head.toUpperCase())], [page([job], 2)], [page([job], 1, true)],
    [page([], 2, true), page([job], 1)], [page([job], 2), page([legacy], 2)], [page([job], -1)],
    [{ ...page([job]), errors: [{ message: 'partial' }] }], [page([null])], [page([{}])], [page([{ __typename: 'CheckRun' }])],
    [page([{ ...legacy, context: '' }])], [page([{ ...job, __typename: 'Other' }])]]) held(response);
});
