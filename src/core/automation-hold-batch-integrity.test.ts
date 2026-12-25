import assert from 'node:assert/strict';
import type { PathLike } from 'node:fs';
import fsPromises, { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  batchName, cart, held, invalid, plan, recordPath, search, sorted, store, tree, withFailedLinks,
} from './automation-hold-batch.test.fixture.js';
import {
  listAutomationHolds, publishHoldBatch, recordAutomationHold, resolveAutomationHold, type AutomationHold,
} from './automation-hold.js';
import { recordLandedHolds } from './landed-hold-store.js';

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

function edit(change: (batch: StoredBatch) => unknown): (batch: StoredBatch) => string {
  return (batch) => JSON.stringify(change(batch));
}

const bodies: readonly (readonly [string, (batch: StoredBatch) => string])[] = [
  ['malformed JSON', () => '{'],
  ['a null record', edit(() => null)],
  ['a wrong batch id', edit((batch) => ({ ...batch, id: '0'.repeat(64) }))],
  ['reordered members', edit((batch) => ({ ...batch, holds: batch.holds.toReversed() }))],
  ['a missing member', edit((batch) => ({ ...batch, holds: batch.holds.slice(0, 1) }))],
  ['duplicate members', edit((batch) => ({ ...batch, holds: [...batch.holds, ...batch.holds] }))],
  ['an extra invalid member', edit((batch) => ({ ...batch, holds: [...batch.holds, invalid] }))],
  ['a changed member', edit((batch) => ({ ...batch, holds: batch.holds.map((hold) => ({ ...hold, reason: 'feature' })) }))],
];

const topologies: readonly (readonly [string, (path: string) => Promise<unknown>])[] = [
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

async function assertRefused(dir: string, name: string): Promise<void> {
  const before = await tree(dir);
  await assert.rejects(listAutomationHolds(dir), name);
  for (const each of plan) await assert.rejects(resolveAutomationHold(dir, held(each).id, 'aki', 'fixed'), `${name}: ${each.featureId}`);
  assert.deepEqual(await recordLandedHolds(dir, plan), {
    holds: [],
    holdErrors: ['Hold 1 could not be recorded.', 'Hold 2 could not be recorded.', 'Active holds could not be verified.'],
  }, name);
  assert.deepEqual(await tree(dir), before, name);
}

test('a corrupt batch is refused by every entry point without writing anything', async (t) => {
  const seeded = await store(t);
  await publishHoldBatch(seeded, plan);
  await recordAutomationHold(seeded, cart);
  const path = join(seeded, 'batches', batchName);
  const canonical: StoredBatch = JSON.parse(await readFile(path, 'utf8'));
  for (const [name, body] of bodies) {
    await writeFile(path, body(canonical));
    await assertRefused(seeded, name);
  }
  for (const [name, corrupt] of topologies) {
    const dir = await store(t);
    await publishHoldBatch(dir, plan);
    await recordAutomationHold(dir, cart);
    await corrupt(join(dir, 'batches', batchName));
    await assertRefused(dir, name);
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
    await assert.rejects(resolveAutomationHold(dir, held(search).id, 'aki', 'fixed'), /Corrupt automation hold store/);
    assert.deepEqual((await readdir(dir)).sort(), ['batches', 'holds']);
  }
});
