import assert from 'node:assert/strict';
import test from 'node:test';
import { readTrackerTickets } from './tracker-tickets.js';

const githubIssue = (id: number, title: string, number = id): Record<string, unknown> => ({
  id,
  title,
  state: 'open',
  html_url: `https://github.com/acme/project/issues/${number}`,
});

const linearIssue = (id: string, stateType = 'started'): Record<string, unknown> => ({
  id,
  title: ` ${id} title `,
  state: { type: stateType },
  url: `https://linear.app/acme/issue/${id}/example`,
});

const linearPage = (nodes: readonly unknown[], hasNextPage = false, endCursor: unknown = null): unknown => ({
  data: { issues: { nodes, pageInfo: { hasNextPage, endCursor } } },
});

test('reads nested and flat GitHub pages, skips pull requests and closed issues, and deduplicates', () => {
  const rows = [githubIssue(1, ' first '), { ...githubIssue(2, 'pr'), pull_request: {} }, { ...githubIssue(3, 'closed'), state: 'closed' }];
  assert.deepEqual(readTrackerTickets('github', [[...rows, githubIssue(1, 'first')], [githubIssue(4, 'fourth')]]), [
    { id: 'github:1', title: 'first', evidence: ['https://github.com/acme/project/issues/1'] },
    { id: 'github:4', title: 'fourth', evidence: ['https://github.com/acme/project/issues/4'] },
  ]);
  assert.deepEqual(readTrackerTickets('github', [githubIssue(5, 'five')]).map((row) => row.id), ['github:5']);
  assert.deepEqual(readTrackerTickets('github', []), []);
  assert.deepEqual(readTrackerTickets('github', [[]]), []);
});

test('reads ordered Linear pages and skips inactive states and archived rows', () => {
  const first = { ...linearIssue('ABC-1', 'started'), archivedAt: null };
  const second = linearIssue('ABC-2', 'triage');
  const inactive = ['completed', 'canceled', 'duplicate', 'backlog', 'unstarted'];
  const result = readTrackerTickets('linear', [
    linearPage([first], true, 'cursor-1'),
    linearPage([second, ...inactive.map((state) => linearIssue(`ABC-${state}`, state)), { ...linearIssue('ABC-archived'), archivedAt: '2026-01-01' }]),
  ]);
  assert.deepEqual(result.map(({ id }) => id), ['linear:ABC-1', 'linear:ABC-2', 'linear:ABC-backlog', 'linear:ABC-unstarted']);
  assert.deepEqual(readTrackerTickets('linear', linearPage([])), []);
});

test('rejects conflicting duplicate ids and contradictory or unknown states', () => {
  assert.throws(() => readTrackerTickets('github', [[githubIssue(1, 'one'), githubIssue(1, 'two')]]), /conflict/i);
  assert.deepEqual(readTrackerTickets('linear', linearPage([linearIssue('ABC-2'), linearIssue('ABC-2')])), [
    { id: 'linear:ABC-2', title: 'ABC-2 title', evidence: ['https://linear.app/acme/issue/ABC-2/example'] },
  ]);
  assert.throws(() => readTrackerTickets('linear', linearPage([linearIssue('ABC-2'), { ...linearIssue('ABC-2'), title: 'changed' }])), /conflict/i);
  assert.throws(() => readTrackerTickets('linear', [linearPage([linearIssue('ABC-1')], true, 'a'), linearPage([linearIssue('ABC-1', 'completed')])]), /conflict|contradict/i);
  assert.throws(() => readTrackerTickets('linear', linearPage([linearIssue('ABC-1', 'mystery')])), /state/i);
});

test('rejects malformed fields, truncated pages, duplicate cursors, and malformed URLs atomically', () => {
  for (const value of [null, {}, [null], [{ ...githubIssue(1, 'x'), id: 0 }], [{ ...githubIssue(1, 'x'), title: ' ' }], [{ ...githubIssue(1, 'x'), html_url: 'https://evil.test/x' }], [{ ...githubIssue(1, 'x'), html_url: 'https://user:pw@github.com/acme/project/issues/1' }]]) {
    assert.throws(() => readTrackerTickets('github', value));
  }
  assert.throws(() => readTrackerTickets('linear', [linearPage([], true, 'x')]), /page|cursor/i);
  assert.throws(() => readTrackerTickets('linear', [linearPage([], true, null), linearPage([])]), /cursor/i);
  assert.throws(() => readTrackerTickets('linear', [linearPage([], true, 'x'), linearPage([], true, 'x'), linearPage([], false)]), /cursor/i);
  for (const url of ['https://evil.test/acme/issue/ABC-1', 'https://linear.app:443/acme/issue/ABC-1', 'https://linear.app/acme/issue/ABC-1?x=1', 'https://linear.app/acme/issue/ABC-1#x', 'relative']) {
    assert.throws(() => readTrackerTickets('linear', linearPage([{ ...linearIssue('ABC-1'), url }])));
  }
  assert.throws(() => readTrackerTickets('linear', { ...linearPage([]) as object, errors: [{ message: 'secret payload' }] }), (error: unknown) => error instanceof Error && !error.message.includes('secret payload'));
});

test('ignores command-looking unused fields, does not mutate inputs, and namespaces providers', () => {
  const github = githubIssue(1, 'safe');
  github.command = 'rm -rf /';
  const linear = linearIssue('1');
  linear.command = 'run dangerous command';
  const input = [github];
  const before = structuredClone(input);
  assert.deepEqual(readTrackerTickets('github', input), [{ id: 'github:1', title: 'safe', evidence: ['https://github.com/acme/project/issues/1'] }]);
  assert.deepEqual(input, before);
  assert.deepEqual(readTrackerTickets('linear', linearPage([linear])).map((row) => row.id), ['linear:1']);
});

test('requires exact Linear ids and state types while accepting hyphenated UUIDs', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  assert.deepEqual(readTrackerTickets('linear', linearPage([linearIssue(uuid)])), [
    { id: `linear:${uuid}`, title: `${uuid} title`, evidence: [`https://linear.app/acme/issue/${uuid}/example`] },
  ]);
  assert.throws(() => readTrackerTickets('linear', linearPage([
    { ...linearIssue('ABC-1'), id: ' ABC-1 ', url: 'https://linear.app/acme/issue/ABC-1' },
  ])));
  assert.throws(() => readTrackerTickets('linear', linearPage([
    { ...linearIssue('ABC-1', ' started '), url: 'https://linear.app/acme/issue/ABC-1' },
  ])));
});

test('rejects empty GitHub userinfo and raw whitespace or backslashes in both provider URLs', () => {
  assert.throws(() => readTrackerTickets('github', [
    { ...githubIssue(1, 'issue'), html_url: 'https://@github.com/acme/project/issues/1' },
  ]));
  for (const url of [
    'https://github.com/acme/project/issues/1\n',
    'https://github.com/acme/project/issues/1 ',
    'https://github.com\\acme\\project\\issues\\1',
  ]) {
    assert.throws(() => readTrackerTickets('github', [{ ...githubIssue(1, 'issue'), html_url: url }]));
  }
  for (const url of [
    'https://linear.app/acme/issue/ABC-1\n',
    'https://linear.app/acme/issue/ABC-1 ',
    'https://linear.app\\acme\\issue\\ABC-1',
  ]) {
    assert.throws(() => readTrackerTickets('linear', linearPage([{ ...linearIssue('ABC-1'), url }])));
  }
});

test('rejects malformed final Linear cursors after accepting a valid earlier page', () => {
  for (const endCursor of [{}, true, 42, [], ' ']) {
    assert.throws(() => readTrackerTickets('linear', [
      linearPage([linearIssue('ABC-1')], true, 'cursor-1'),
      linearPage([linearIssue('ABC-2')], false, endCursor),
    ]), /cursor/i);
  }
  assert.deepEqual(readTrackerTickets('linear', [
    linearPage([linearIssue('ABC-1')], true, 'cursor-1'),
    linearPage([linearIssue('ABC-2')], false, null),
  ]).map(({ id }) => id), ['linear:ABC-1', 'linear:ABC-2']);
  assert.deepEqual(readTrackerTickets('linear', [
    linearPage([linearIssue('ABC-3')], true, 'cursor-1'),
    { data: { issues: { nodes: [linearIssue('ABC-4')], pageInfo: { hasNextPage: false } } } },
  ]).map(({ id }) => id), ['linear:ABC-3', 'linear:ABC-4']);
});

test('rejects malformed non-null Linear archive fields atomically', () => {
  for (const archivedAt of [1, true, {}, [], '', ' ']) {
    assert.throws(() => readTrackerTickets('linear', linearPage([
      linearIssue('ABC-1'),
      { ...linearIssue('ABC-2'), archivedAt },
    ])), /archive/i);
  }
  assert.deepEqual(readTrackerTickets('linear', linearPage([
    { ...linearIssue('ABC-1'), archivedAt: null },
    { ...linearIssue('ABC-2'), archivedAt: '2026-01-01' },
  ])).map(({ id }) => id), ['linear:ABC-1']);
  assert.deepEqual(readTrackerTickets('linear', linearPage([linearIssue('ABC-3')])).map(({ id }) => id), ['linear:ABC-3']);
});

test('rejects malformed percent encoding in evidence paths and preserves valid encoded slugs', () => {
  assert.throws(() => readTrackerTickets('github', [
    [githubIssue(1, 'valid')],
    [{ ...githubIssue(2, 'invalid'), html_url: 'https://github.com/%ZZ/repo/issues/2' }],
  ]));
  assert.throws(() => readTrackerTickets('linear', [
    linearPage([linearIssue('A-1')], true, 'cursor-1'),
    linearPage([{ ...linearIssue('A-2'), url: 'https://linear.app/org/issue/A-2/bad%' }]),
  ]));
  for (const slug of ['bad%', 'bad%2', '%E6%97']) {
    assert.throws(() => readTrackerTickets('linear', linearPage([
      { ...linearIssue('A-3'), url: `https://linear.app/org/issue/A-3/${slug}` },
    ])));
  }
  const encodedUrl = 'https://linear.app/org/issue/A-4/%E6%97%A5';
  assert.deepEqual(readTrackerTickets('linear', linearPage([
    { ...linearIssue('A-4'), url: encodedUrl },
  ])), [{ id: 'linear:A-4', title: 'A-4 title', evidence: [encodedUrl] }]);
});
