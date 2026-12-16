import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import {
  listAutomationHolds, recordAutomationHold, resolveAutomationHold, type AutomationIncident,
} from './automation-hold.js';
import { recordLandedHolds } from './landed-hold-store.js';

const incident: AutomationIncident = {
  featureId: 'checkout', revision: 'a'.repeat(40), reason: 'ci', policyDigest: 'b'.repeat(64),
};

async function store(t: TestContext): Promise<string> {
  const parent = join(homedir(), '.cache', 'svega');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'landed-hold-store-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'holds');
}

async function diskIds(dir: string): Promise<string[]> {
  try {
    return await readdir(join(dir, 'holds'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

function holdId(value: AutomationIncident): string {
  return createHash('sha256').update(JSON.stringify([
    value.featureId, value.revision, value.reason, value.policyDigest,
  ])).digest('hex');
}

test('an empty plan verifies the store without creating it', async (t) => {
  const dir = await store(t);
  assert.deepEqual(await recordLandedHolds(dir, []), { holds: [], holdErrors: [] });
  await assert.rejects(readFile(dir));
  assert.deepEqual(await diskIds(dir), []);
});

test('an identical retry after interruption confirms each hold once in plan order', async (t) => {
  const dir = await store(t);
  const second = { ...incident, featureId: 'search' };
  await recordAutomationHold(dir, incident);
  const result = await recordLandedHolds(dir, [incident, second]);
  assert.deepEqual(result.holds.map((hold) => hold.featureId), ['checkout', 'search']);
  assert.deepEqual(result.holdErrors, []);
  assert.deepEqual((await listAutomationHolds(dir)).map((hold) => hold.id).sort(), result.holds.map((hold) => hold.id).sort());
  assert.deepEqual((await diskIds(dir)).sort(), result.holds.map((hold) => `${hold.id}.json`).sort());
});

test('duplicate incidents are written once and returned once', async (t) => {
  const dir = await store(t);
  const result = await recordLandedHolds(dir, [incident, incident, incident]);
  assert.equal(result.holds.length, 1);
  assert.deepEqual(result.holdErrors, []);
  assert.deepEqual(await diskIds(dir), [`${result.holds[0]?.id}.json`]);
});

test('concurrent recordings converge on the complete active store', async (t) => {
  const dir = await store(t);
  const other = { ...incident, featureId: 'search' };
  const results = await Promise.all([
    recordLandedHolds(dir, [incident, other]), recordLandedHolds(dir, [other, incident]),
  ]);
  for (const result of results) {
    assert.deepEqual(result.holdErrors, []);
    assert.deepEqual(new Set(result.holds.map((hold) => hold.id)), new Set((await listAutomationHolds(dir)).map((hold) => hold.id)));
  }
  assert.equal((await diskIds(dir)).length, 2);
});

test('a later revision remains a separate hold', async (t) => {
  const dir = await store(t);
  const later = { ...incident, revision: 'c'.repeat(40) };
  const result = await recordLandedHolds(dir, [incident, later]);
  assert.deepEqual(result.holds.map((hold) => hold.revision), [incident.revision, later.revision]);
  assert.deepEqual(result.holdErrors, []);
  assert.equal((await diskIds(dir)).length, 2);
});

test('one invalid item does not prevent later valid items from being confirmed', async (t) => {
  const dir = await store(t);
  const invalid = { ...incident, featureId: ' bad' };
  const good = { ...incident, featureId: 'search' };
  const result = await recordLandedHolds(dir, [incident, invalid, good]);
  assert.deepEqual(result.holds.map((hold) => hold.featureId), ['checkout', 'search']);
  assert.deepEqual(result.holdErrors, ['Hold 2 could not be recorded.']);
  assert.deepEqual(new Set((await listAutomationHolds(dir)).map((hold) => hold.id)), new Set(result.holds.map((hold) => hold.id)));
  assert.equal((await diskIds(dir)).length, 2);
});

test('resolved replay is reported without restoring the hold', async (t) => {
  const dir = await store(t);
  const original = await recordAutomationHold(dir, incident);
  await resolveAutomationHold(dir, original.id, 'operator', 'fixed');
  const good = { ...incident, featureId: 'search' };
  const result = await recordLandedHolds(dir, [incident, good]);
  assert.deepEqual(result.holds.map((hold) => hold.featureId), ['search']);
  assert.deepEqual(result.holdErrors, ['Hold 1 is already resolved.']);
  assert.deepEqual(await listAutomationHolds(dir), result.holds);
  assert.deepEqual((await readdir(join(dir, 'resolutions'))), [`${original.id}.json`]);
  assert.deepEqual((await diskIds(dir)).sort(), [original.id, result.holds[0]?.id].map((id) => `${id}.json`).sort());
});

test('corrupt hold contents that mention resolution are not reported as resolved', async (t) => {
  const dir = await store(t);
  await mkdir(join(dir, 'holds'), { recursive: true });
  await writeFile(join(dir, 'holds', `${holdId(incident)}.json`), 'Automation hold already resolved');
  const result = await recordLandedHolds(dir, [incident]);
  assert.deepEqual(result, {
    holds: [], holdErrors: ['Hold 1 could not be recorded.', 'Active holds could not be verified.'],
  });
  assert.deepEqual(await diskIds(dir), [`${holdId(incident)}.json`]);
});

test('a filesystem error path that mentions resolution is not reported as resolved', async (t) => {
  const parent = await store(t);
  const dir = join(parent, 'already resolved');
  await mkdir(parent, { recursive: true });
  await writeFile(dir, 'not a directory');
  const result = await recordLandedHolds(dir, [incident]);
  assert.deepEqual(result, {
    holds: [], holdErrors: ['Hold 1 could not be recorded.', 'Active holds could not be verified.'],
  });
  assert.equal(await readFile(dir, 'utf8'), 'not a directory');
});

test('a retry success keeps the first planned occurrence order', async (t) => {
  const dir = await store(t);
  const first = incident;
  const middle = { ...incident, featureId: 'search' };
  const original = fsPromises.link as (...args: unknown[]) => Promise<unknown>;
  let shouldFail = true;
  const mocked = t.mock.method(fsPromises, 'link', (async (...args: unknown[]) => {
    if (shouldFail && String(args[1]).endsWith(`${holdId(first)}.json`)) {
      shouldFail = false;
      throw Object.assign(new Error('temporary publication failure'), { code: 'EIO' });
    }
    return original(...args);
  }) as typeof fsPromises.link);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const result = await recordLandedHolds(dir, [first, middle, first]);
  assert.deepEqual(result.holds.map((hold) => hold.featureId), ['checkout', 'search']);
  assert.deepEqual(result.holdErrors, ['Hold 1 could not be recorded.']);
  assert.deepEqual((await diskIds(dir)).sort(), [`${holdId(first)}.json`, `${holdId(middle)}.json`].sort());
});

test('wildcard and release holds remain distinct active records', async (t) => {
  const dir = await store(t);
  const wildcard = { ...incident, featureId: '*' };
  const release = { ...incident, featureId: '@release', reason: 'release' as const };
  const result = await recordLandedHolds(dir, [wildcard, release]);
  assert.deepEqual(result.holds.map((hold) => hold.featureId), ['*', '@release']);
  assert.deepEqual(result.holdErrors, []);
  assert.equal((await diskIds(dir)).length, 2);
});

test('a partial publication is never reported as verified when readback is corrupt', async (t) => {
  const dir = await store(t);
  await mkdir(join(dir, 'holds'), { recursive: true });
  await writeFile(join(dir, 'holds', 'stray.txt'), 'corrupt');
  const result = await recordLandedHolds(dir, [incident]);
  assert.deepEqual(result, { holds: [], holdErrors: ['Active holds could not be verified.'] });
  const id = createHash('sha256').update(JSON.stringify([
    incident.featureId, incident.revision, incident.reason, incident.policyDigest,
  ])).digest('hex');
  assert.deepEqual((await diskIds(dir)).sort(), [`${id}.json`, 'stray.txt']);
  await assert.rejects(listAutomationHolds(dir));
});

test('a store listing failure returns no confirmed holds and does not write', async (t) => {
  const dir = await store(t);
  await writeFile(dir, 'not a directory');
  const result = await recordLandedHolds(dir, []);
  assert.deepEqual(result, { holds: [], holdErrors: ['Active holds could not be verified.'] });
  assert.equal(await readFile(dir, 'utf8'), 'not a directory');
});
