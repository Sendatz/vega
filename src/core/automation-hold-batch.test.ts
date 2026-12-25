import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { PathLike } from 'node:fs';
import fsPromises, { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  listAutomationHolds, publishHoldBatch, readAutomationHoldSnapshot, recordAutomationHold, resolveAutomationHold,
  type AutomationHold, type AutomationIncident,
} from './automation-hold.js';
import { recordLandedHolds } from './landed-hold-store.js';
import { decideUnattended } from './unattended.js';

const cart: AutomationIncident = {
  featureId: 'cart', revision: 'a'.repeat(40), reason: 'ci', policyDigest: 'b'.repeat(64),
};
const search: AutomationIncident = { ...cart, featureId: 'search' };
const invalid: AutomationIncident = { ...cart, featureId: ' bad' };
const plan = [cart, search];

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function held(incident: AutomationIncident): AutomationHold {
  const { featureId, revision, reason, policyDigest } = incident;
  return { id: digest([featureId, revision, reason, policyDigest]), ...incident };
}

function sorted(incidents: readonly AutomationIncident[]): AutomationHold[] {
  return incidents.map(held).sort((a, b) => a.id < b.id ? -1 : 1);
}

const batchName = `${digest(sorted(plan).map(({ id }) => id))}.json`;
const recordPath = (kind: string, incident: AutomationIncident) => join(kind, `${held(incident).id}.json`);

async function store(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'svega-hold-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'holds-store');
}

async function tree(dir: string): Promise<string[]> {
  return (await readdir(dirname(dir), { recursive: true })).sort();
}

async function files(dir: string, kind: string): Promise<string[]> {
  return (await readdir(join(dir, kind)).catch((): string[] => [])).sort();
}

async function withFailedLinks<T>(t: TestContext, failed: readonly string[], run: () => Promise<T>): Promise<T> {
  const original = fsPromises.link;
  const mocked = t.mock.method(fsPromises, 'link', async (from: PathLike, to: PathLike) => {
    if (failed.some((part) => String(to).includes(part))) {
      throw Object.assign(new Error('publication failure'), { code: 'EIO' });
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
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

for (const boundary of ['resolutions', 'holds']) {
  test(`a partial recording right after ${boundary} are enumerated is seen as a whole batch`, async (t) => {
    const dir = await store(t);
    const billing = { ...cart, featureId: 'billing' };
    await recordAutomationHold(dir, billing);
    await mkdir(join(dir, 'resolutions'));
    const original = fsPromises.readdir;
    let pending = true;
    const mocked = t.mock.method(fsPromises, 'readdir', async (path: PathLike, options: { withFileTypes: true }) => {
      const entries = await original(path, options);
      if (pending && path === join(dir, boundary)) {
        pending = false;
        await withFailedLinks(t, [recordPath('holds', search)], () => recordLandedHolds(dir, plan));
      }
      return entries;
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await listAutomationHolds(dir), sorted([billing, ...plan]));
      assert.equal(pending, false);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

interface StoredBatch { readonly id: string; readonly holds: readonly AutomationHold[] }

function edit(change: (batch: StoredBatch) => unknown): (path: string) => Promise<void> {
  return async (path) => {
    const batch: StoredBatch = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify(change(batch)));
  };
}

const corruptions: readonly (readonly [string, (path: string) => Promise<unknown>])[] = [
  ['malformed JSON', (path) => writeFile(path, '{')],
  ['a null record', edit(() => null)],
  ['a wrong batch id', edit((batch) => ({ ...batch, id: '0'.repeat(64) }))],
  ['reordered members', edit((batch) => ({ ...batch, holds: batch.holds.toReversed() }))],
  ['a missing member', edit((batch) => ({ ...batch, holds: batch.holds.slice(0, 1) }))],
  ['duplicate members', edit((batch) => ({ ...batch, holds: [...batch.holds, ...batch.holds] }))],
  ['an extra invalid member', edit((batch) => ({ ...batch, holds: [...batch.holds, invalid] }))],
  ['a changed member', edit((batch) => ({ ...batch, holds: batch.holds.map((hold) => ({ ...hold, reason: 'feature' })) }))],
  ['a linked record', async (path) => {
    const moved = join(dirname(dirname(path)), 'moved.json');
    await rename(path, moved);
    await symlink(moved, path);
  }],
  ['a directory record', async (path) => {
    await rm(path);
    await mkdir(path);
  }],
  ['a linked batches directory', async (path) => {
    const moved = join(dirname(dirname(path)), 'moved');
    await rename(dirname(path), moved);
    await symlink(moved, dirname(path));
  }],
  ['a batches path that is a file', async (path) => {
    await rm(dirname(path), { recursive: true });
    await writeFile(dirname(path), '');
  }],
];

test('a corrupt batch is refused by every entry point without writing anything', async (t) => {
  for (const [name, corrupt] of corruptions) {
    const dir = await store(t);
    await publishHoldBatch(dir, plan);
    await corrupt(join(dir, 'batches', batchName));
    const before = await tree(dir);
    await assert.rejects(listAutomationHolds(dir), name);
    await assert.rejects(resolveAutomationHold(dir, held(search).id, 'aki', 'fixed'), name);
    assert.deepEqual(await recordLandedHolds(dir, plan), {
      holds: [],
      holdErrors: ['Hold 1 could not be recorded.', 'Hold 2 could not be recorded.', 'Active holds could not be verified.'],
    }, name);
    assert.deepEqual(await tree(dir), before, name);
  }
});

test('a stray or misnamed batch entry stops listing, resolving and confirming holds', async (t) => {
  for (const name of ['stray.txt', `${'0'.repeat(64)}.json`]) {
    const dir = await store(t);
    await publishHoldBatch(dir, plan);
    await writeFile(join(dir, 'batches', name), await readFile(join(dir, 'batches', batchName)));
    const before = await tree(dir);
    await assert.rejects(listAutomationHolds(dir), /Corrupt automation hold store/);
    await assert.rejects(resolveAutomationHold(dir, held(search).id, 'aki', 'fixed'), /Corrupt automation hold store/);
    assert.deepEqual(await tree(dir), before);
    assert.deepEqual(await recordLandedHolds(dir, plan), {
      holds: [], holdErrors: ['Active holds could not be verified.'],
    });
  }
});
