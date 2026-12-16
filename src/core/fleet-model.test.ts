import assert from 'node:assert/strict';
import test from 'node:test';
import type { FleetItem } from '../types.js';
import { transitionFleetStage, upsertFleetItem, type FleetStore } from './fleet.js';

const startedAt = '2026-01-01T00:00:00.000Z';
const refusal = /full model ID/;
const ambiguousModels = ['sonnet', 'codex', 'latest'];
const versionedModels = ['claude-sonnet-5-5', 'gpt-5.2', 'vendor/model-4.1:20260101'];

function item(id: string, fields: Partial<FleetItem> = {}): FleetItem {
  return {
    id, title: `Work on ${id}`, branch: `work/${id}`, ownerId: id, stage: 'build',
    startedAt, stuckAfterMs: 60_000, attempts: 1, rebasedCount: 0, ...fields,
  };
}

function fleet(...items: FleetItem[]): FleetStore {
  return { version: 1, repoRoot: '/repo', updatedAt: startedAt, items };
}

function rejectsUnchanged(store: FleetStore, write: () => unknown): void {
  const before = structuredClone(store);
  assert.throws(write, refusal);
  assert.deepEqual(store, before);
}

test('a new item accepts a versioned builder model or no model', () => {
  for (const ownerModel of versionedModels) {
    assert.equal(upsertFleetItem(fleet(), item('one', { ownerModel })).items[0]?.ownerModel, ownerModel);
  }
  assert.deepEqual(upsertFleetItem(fleet(), item('one')).items, [item('one')]);
});

test('a new item rejects an ambiguous model without changing the store', () => {
  const store = fleet(item('other'));
  for (const ownerModel of ambiguousModels) {
    rejectsUnchanged(store, () => upsertFleetItem(store, item('one', { ownerModel })));
  }
});

test('replacing the owner or model rejects an ambiguous model', () => {
  const store = fleet(item('one', { ownerModel: 'sonnet' }));
  rejectsUnchanged(store, () => upsertFleetItem(store, item('one', { ownerId: 'second', ownerModel: 'sonnet' })));
  rejectsUnchanged(store, () => upsertFleetItem(store, item('one', { ownerModel: 'codex' })));
});

test('an old alias can be replaced with a versioned model or cleared', () => {
  const store = fleet(item('one', { ownerModel: 'sonnet' }));
  const replacement = item('one', { ownerId: 'second', ownerModel: 'claude-sonnet-5-5' });
  assert.deepEqual(upsertFleetItem(store, replacement).items, [replacement]);
  assert.equal(
    transitionFleetStage(store, 'one', { stage: 'build', ownerModel: 'claude-sonnet-5-5' }).items[0]?.ownerModel,
    'claude-sonnet-5-5',
  );
  assert.deepEqual(upsertFleetItem(store, item('one', { ownerId: 'second' })).items, [item('one', { ownerId: 'second' })]);
});

test('a transition rejects an explicit ambiguous model, including the stored one', () => {
  const store = fleet(item('one', { ownerModel: 'sonnet' }));
  for (const ownerModel of ambiguousModels) {
    rejectsUnchanged(store, () => transitionFleetStage(store, 'one', { stage: 'build', ownerModel }));
  }
  rejectsUnchanged(store, () => transitionFleetStage(store, 'one', { stage: 'build', ownerId: 'second', ownerModel: 'sonnet' }));
});

test('an old alias survives replays and updates that do not specify a model', () => {
  const stored = item('one', { ownerModel: 'sonnet' });
  const store = fleet(stored);
  assert.equal(upsertFleetItem(store, { ...stored }), store);
  assert.equal(upsertFleetItem(store, { ...stored, title: 'Renamed' }).items[0]?.ownerModel, 'sonnet');
  assert.equal(transitionFleetStage(store, 'one', { stage: 'build' }), store);
  assert.equal(transitionFleetStage(store, 'one', { stage: 'verify' }).items[0]?.ownerModel, 'sonnet');
  assert.equal(transitionFleetStage(store, 'one', { stage: 'build', ownerId: 'one' }), store);
});

for (const ownerModel of ['sonnet', 'codex', 'claude-sonnet-5-5']) {
  test(`a transition to a new owner without a model does not inherit ${ownerModel}`, () => {
    const store = fleet(item('one', { ownerId: 'alice', ownerModel, estimatedCostUsd: 2 }));
    const next = transitionFleetStage(store, 'one', { stage: 'build', ownerId: 'bob', estimatedCostUsd: 3 });
    const replaced = next.items[0];
    assert.equal(replaced?.ownerId, 'bob');
    assert.equal(Object.hasOwn(replaced ?? {}, 'ownerModel'), false);
    assert.deepEqual(replaced?.costHistory?.map(({ model, estimatedCostUsd }) => [model, estimatedCostUsd]), [
      [ownerModel, 2], [undefined, 3],
    ]);
    assert.equal(Object.hasOwn(replaced?.costHistory?.at(-1) ?? {}, 'model'), false);
    assert.equal(transitionFleetStage(next, 'one', { stage: 'build', ownerId: 'bob', estimatedCostUsd: 3 }), next);
  });
}

test('a transition to a new owner keeps recorded history and accepts an explicit model', () => {
  const costHistory = [{
    role: 'owner' as const, runId: 'first', durationMs: 0, attempts: 1, model: 'sonnet', estimatedCostUsd: 2,
  }];
  const store = fleet(item('one', { ownerId: 'alice', ownerModel: 'sonnet', estimatedCostUsd: 2, costHistory }));
  const unknown = transitionFleetStage(store, 'one', { stage: 'build', ownerId: 'bob', estimatedCostUsd: 3 }).items[0];
  assert.deepEqual(unknown?.costHistory?.[0], costHistory[0]);
  assert.equal(unknown?.ownerModel, undefined);
  assert.equal(unknown?.costHistory?.at(-1)?.model, undefined);
  const explicit = transitionFleetStage(
    store, 'one', { stage: 'build', ownerId: 'bob', ownerModel: 'gpt-5.2', estimatedCostUsd: 3 },
  ).items[0];
  assert.equal(explicit?.ownerModel, 'gpt-5.2');
  assert.equal(explicit?.costHistory?.at(-1)?.model, 'gpt-5.2');
});
