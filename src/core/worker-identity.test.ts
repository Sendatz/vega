import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileWorkerIdentity } from './worker-identity.js';

const request = {
  harness: 'claude', model: 'claude-sonnet-5-5', workerId: 'worker-1', worktree: '/repos/my répo/app',
} as const;
const canonical = { id: 'claude-sonnet-5-5', resolvedModel: 'claude-sonnet-5-5', label: 'Sonnet 5.5' };
const alias = { id: 'sonnet', resolvedModel: 'claude-sonnet-5-5', label: 'Sonnet 5.5' };
const other = { id: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', label: 'Opus 5.5' };
const observation = {
  harness: 'claude', workerId: 'worker-1', worktree: '/repos/my répo/app', display: 'Sonnet 5.5',
  catalog: [canonical, other],
};
const matched = { kind: 'matched', harness: 'claude', model: 'claude-sonnet-5-5' };
const badText: unknown[] = [undefined, null, 1, '', '   ', 'a\nb', 'a\u0000', 'a\u007f', 'a\u0085'];

function expectUnverified(reason: string, observed: unknown, label?: string): void {
  assert.deepEqual(reconcileWorkerIdentity(request, observed), { kind: 'unverified', reason }, label);
}

test('matches the canonical catalogue label observed for this launch', () => {
  assert.deepEqual(reconcileWorkerIdentity(request, observation), matched);
});

test('accepts aliases resolving to the requested ID, with the same or another label', () => {
  for (const extra of [alias, { ...alias, label: 'Default' }]) {
    const observed = { ...observation, catalog: [extra, canonical, other] };
    assert.deepEqual(reconcileWorkerIdentity(request, observed), matched);
  }
});

test('matches a namespaced model only by its exact ID', () => {
  const model = 'anthropic/claude-sonnet-5-5';
  const namespaced = { ...observation, catalog: [{ id: model, resolvedModel: model, label: 'Sonnet 5.5' }] };
  assert.deepEqual(
    reconcileWorkerIdentity({ ...request, model }, namespaced),
    { kind: 'matched', harness: 'claude', model },
  );
  expectUnverified('catalog', namespaced);
  assert.deepEqual(
    reconcileWorkerIdentity({ ...request, model }, observation),
    { kind: 'unverified', reason: 'catalog' },
  );
});

test('rejects an unusable request before reading the observation', () => {
  const invalid: Record<string, unknown>[] = [
    { harness: 'unknown' }, { harness: 'toString' }, { harness: undefined },
    { model: 'sonnet' }, { model: 'auto' }, { model: ' claude-sonnet-5-5' }, { model: undefined },
    ...badText.flatMap((value) => [{ workerId: value }, { worktree: value }]),
  ];
  for (const change of invalid) {
    const changed = { ...request, ...change } as typeof request;
    assert.deepEqual(
      reconcileWorkerIdentity(changed, { ...observation, ...change }),
      { kind: 'unverified', reason: 'request' },
      JSON.stringify(change),
    );
  }
});

test('rejects malformed, incomplete, or mismatched launch bindings', () => {
  for (const value of [undefined, null, 'text', 1, [], [observation], {}, Object.create(observation)]) {
    expectUnverified('binding', value);
  }
  for (const key of Object.keys(observation)) {
    const partial = Object.fromEntries(Object.entries(observation).filter(([name]) => name !== key));
    expectUnverified('binding', partial, key);
  }
  const changes = [
    { harness: 'codex' }, { harness: 'Claude' }, { workerId: 'worker-2' }, { workerId: 'worker-1 ' },
    { worktree: '/repos/other/app' }, { worktree: '/repos/my répo/app/' }, { worktree: null },
  ];
  for (const change of changes) {
    expectUnverified('binding', { ...observation, ...change }, JSON.stringify(change));
  }
});

test('rejects a catalogue that is not a nonempty array of complete rows', () => {
  for (const catalog of [undefined, null, {}, 'rows', []]) {
    expectUnverified('catalog', { ...observation, catalog });
  }
  const rows: unknown[] = [null, 'row', [], {}, Object.create(other)];
  for (const value of badText) {
    rows.push({ ...other, id: value }, { ...other, resolvedModel: value }, { ...other, label: value });
  }
  for (const row of rows) {
    expectUnverified('catalog', { ...observation, catalog: [canonical, row] }, JSON.stringify(row));
  }
});

test('requires exactly one canonical row for the requested ID', () => {
  const catalogs = [
    [other],
    [alias, other],
    [canonical, canonical],
    [canonical, { ...canonical, resolvedModel: 'claude-opus-5-5' }],
    [{ ...canonical, resolvedModel: 'claude-opus-5-5' }],
  ];
  for (const catalog of catalogs) {
    expectUnverified('catalog', { ...observation, catalog }, JSON.stringify(catalog));
  }
});

test('requires the display to equal the canonical label exactly', () => {
  const catalog = [canonical, { ...alias, label: 'Default' }, other];
  for (const display of ['Default', 'Opus 5.5', 'sonnet 5.5', 'Sonnet 5.5 ', 'claude-sonnet-5-5', '', null]) {
    expectUnverified('display', { ...observation, catalog, display }, JSON.stringify(display));
  }
});

test('rejects a canonical label shared with a different model', () => {
  const catalog = [canonical, { ...other, label: 'Sonnet 5.5' }];
  expectUnverified('display', { ...observation, catalog });
});
