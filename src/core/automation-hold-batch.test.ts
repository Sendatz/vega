import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
  batchName, cart, held, invalid, plan, recordPath, search, sorted, store, tree, withFailedLinks,
} from './automation-hold-batch.test.fixture.js';
import {
  listAutomationHolds, publishHoldBatch, readAutomationHoldSnapshot, recordAutomationHold, resolveAutomationHold,
  type AutomationIncident,
} from './automation-hold.js';
import { recordLandedHolds } from './landed-hold-store.js';
import { decideUnattended } from './unattended.js';

async function files(dir: string, kind: string): Promise<string[]> {
  try {
    return (await readdir(join(dir, kind))).sort();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

async function eligibility(dir: string): Promise<boolean[]> {
  const features = ['cart', 'search', 'docs'];
  const heldFeatures = [...new Set((await listAutomationHolds(dir)).map(({ featureId }) => featureId))];
  return features.map((featureId) => decideUnattended({
    risk: { tier: 'low', decision: 'auto-merge', reasons: [] }, verified: true,
    requiredFeatures: [featureId], coveredFeatures: [featureId], uncoveredPaths: [],
    allowedFeatures: features, heldFeatures, candidateTreeSha: 'c'.repeat(40), samplePercent: 0,
  }).eligible);
}

const interruptions: readonly (readonly [string, readonly AutomationIncident[]])[] = [
  ['the first member', [cart]], ['the second member', [search]], ['every member', plan],
];
for (const [name, failed] of interruptions) {
  test(`a published batch holds all its features when ${name} cannot be written`, async (t) => {
    const dir = await store(t);
    const written = plan.filter((each) => !failed.includes(each));
    const result = await withFailedLinks(t, failed.map((each) => recordPath('holds', each)), () => recordLandedHolds(dir, plan));
    assert.deepEqual(result, {
      holds: written.map(held),
      holdErrors: failed.map((each) => `Hold ${plan.indexOf(each) + 1} could not be recorded.`),
    });
    assert.deepEqual(await files(dir, 'holds'), sorted(written).map(({ id }) => `${id}.json`));
    assert.deepEqual(await listAutomationHolds(dir), sorted(plan));
    assert.deepEqual(await eligibility(dir), [false, false, true]);

    assert.deepEqual(await recordLandedHolds(dir, plan), { holds: plan.map(held), holdErrors: [] });
    assert.deepEqual(await listAutomationHolds(dir), sorted(plan));
    assert.deepEqual(await files(dir, 'holds'), sorted(plan).map(({ id }) => `${id}.json`));
    assert.deepEqual(await files(dir, 'batches'), [batchName]);
  });
}

test('a failed batch publication writes no member and reports every item until a retry succeeds', async (t) => {
  const dir = await store(t);
  const mixed = [cart, invalid, search];
  assert.deepEqual(await withFailedLinks(t, ['batches'], () => recordLandedHolds(dir, mixed)), {
    holds: [], holdErrors: [1, 2, 3].map((index) => `Hold ${index} could not be recorded.`),
  });
  assert.deepEqual([await files(dir, 'batches'), await files(dir, 'holds')], [[], []]);
  assert.deepEqual(await eligibility(dir), [true, true, true]);
  assert.deepEqual(await recordLandedHolds(dir, mixed), {
    holds: plan.map(held), holdErrors: ['Hold 2 could not be recorded.'],
  });
  assert.deepEqual(await files(dir, 'batches'), [batchName]);
});

test('order and duplicates share one batch, and fewer than two distinct valid incidents publish none', async (t) => {
  const dir = await store(t);
  for (const incidents of [[], [cart], [cart, cart], [cart, invalid], [invalid]]) {
    await publishHoldBatch(dir, incidents);
    assert.deepEqual(await tree(dir), []);
  }
  await Promise.all([[cart, search, cart], [search, cart]].map((incidents) => publishHoldBatch(dir, incidents)));
  assert.deepEqual(await files(dir, 'batches'), [batchName]);
  assert.deepEqual(await files(dir, 'holds'), []);
  const before = await tree(dir);
  assert.deepEqual(await readAutomationHoldSnapshot(dir), { active: sorted(plan), resolved: [] });
  assert.deepEqual(await tree(dir), before);
});

test('an operator resolves only the listed member that was never written, and replay keeps it resolved', async (t) => {
  const dir = await store(t);
  await withFailedLinks(t, [recordPath('holds', search)], () => recordLandedHolds(dir, plan));
  const before = await tree(dir);
  await assert.rejects(resolveAutomationHold(dir, '0'.repeat(64), 'aki', 'fixed'), /No automation hold/);
  assert.deepEqual(await tree(dir), before);

  await resolveAutomationHold(dir, held(search).id, 'aki', 'fixed');
  const snapshot = { active: [held(cart)], resolved: [held(search)] };
  assert.deepEqual(await readAutomationHoldSnapshot(dir), snapshot);
  assert.deepEqual(await eligibility(dir), [false, true, true]);
  const audit = await readFile(join(dir, recordPath('resolutions', search)), 'utf8');

  await assert.rejects(resolveAutomationHold(dir, held(search).id, 'other', 'again'), /already resolved/);
  assert.deepEqual(await recordLandedHolds(dir, plan), {
    holds: [held(cart)], holdErrors: ['Hold 2 is already resolved.'],
  });
  assert.deepEqual(await readAutomationHoldSnapshot(dir), snapshot);
  assert.equal(await readFile(join(dir, recordPath('resolutions', search)), 'utf8'), audit);
});

test('a batch does not reopen a member that was resolved before it was published', async (t) => {
  const dir = await store(t);
  const { id } = await recordAutomationHold(dir, cart);
  await resolveAutomationHold(dir, id, 'aki', 'fixed');
  const result = await withFailedLinks(t, [recordPath('holds', search)], () => recordLandedHolds(dir, plan));
  assert.deepEqual(result, {
    holds: [], holdErrors: ['Hold 1 is already resolved.', 'Hold 2 could not be recorded.'],
  });
  assert.deepEqual(await readAutomationHoldSnapshot(dir), { active: [held(search)], resolved: [held(cart)] });
});

for (const kind of ['holds', 'resolutions']) {
  test(`a resolution interrupted while writing ${kind} leaves the member active until a retry`, async (t) => {
    const dir = await store(t);
    await publishHoldBatch(dir, plan);
    const resolveSearch = () => resolveAutomationHold(dir, held(search).id, 'aki', 'fixed');
    await assert.rejects(withFailedLinks(t, [recordPath(kind, search)], resolveSearch), /publication failure/);
    assert.deepEqual(await readAutomationHoldSnapshot(dir), { active: sorted(plan), resolved: [] });
    await resolveSearch();
    assert.deepEqual(await readAutomationHoldSnapshot(dir), { active: [held(cart)], resolved: [held(search)] });
  });
}

test('one of several concurrent operators resolves a member that was never written', async (t) => {
  const dir = await store(t);
  await publishHoldBatch(dir, plan);
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) =>
    resolveAutomationHold(dir, held(search).id, `operator-${index}`, 'fixed')));
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  for (const result of results) {
    if (result.status === 'rejected') assert.match(String(result.reason), /already resolved/);
  }
  assert.deepEqual(await listAutomationHolds(dir), [held(cart)]);
});
