import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  listAutomationHolds, recordAutomationHold, resolveAutomationHold, type AutomationIncident,
} from './automation-hold.js';

const incident: AutomationIncident = {
  featureId: 'checkout',
  revision: 'a'.repeat(40),
  reason: 'ci',
  policyDigest: 'b'.repeat(64),
};

async function store(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'svega-hold-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'holds-store');
}

function expectedId({ featureId, revision, reason, policyDigest }: AutomationIncident): string {
  return createHash('sha256').update(JSON.stringify([featureId, revision, reason, policyDigest])).digest('hex');
}

test('a store that does not exist yet has no holds', async (t) => {
  assert.deepEqual(await listAutomationHolds(await store(t)), []);
});

test('a recorded incident is listed with an id derived from its four fields', async (t) => {
  const dir = await store(t);
  const hold = await recordAutomationHold(dir, incident);
  assert.deepEqual(hold, { id: expectedId(incident), ...incident });
  assert.deepEqual(await listAutomationHolds(dir), [hold]);
});

test('fields outside the incident shape do not change the hold', async (t) => {
  const dir = await store(t);
  const hold = await recordAutomationHold(dir, { ...incident, id: 'forged' } as AutomationIncident);
  assert.deepEqual(hold, { id: expectedId(incident), ...incident });
});

test('concurrent duplicate records leave one hold', async (t) => {
  const dir = await store(t);
  const holds = await Promise.all(Array.from({ length: 16 }, () => recordAutomationHold(dir, incident)));
  assert.equal(new Set(holds.map((hold) => hold.id)).size, 1);
  assert.deepEqual(await listAutomationHolds(dir), [holds[0]]);
});

test('every differing field makes an independent hold, listed in id order', async (t) => {
  const dir = await store(t);
  const incidents: AutomationIncident[] = [
    incident,
    { ...incident, featureId: '*' },
    { ...incident, featureId: '@release', reason: 'release' },
    { ...incident, revision: 'c'.repeat(40) },
    { ...incident, reason: 'missing-proof' },
    { ...incident, reason: 'feature' },
    { ...incident, policyDigest: 'd'.repeat(64) },
  ];
  for (const each of incidents) await recordAutomationHold(dir, each);
  const ids = (await listAutomationHolds(dir)).map((hold) => hold.id);
  assert.deepEqual(ids, incidents.map(expectedId).sort());
});

test('malformed incidents are rejected and store nothing', async (t) => {
  const dir = await store(t);
  const invalid: Record<string, unknown>[] = [
    { featureId: '' },
    { featureId: '   ' },
    { featureId: ' checkout' },
    { featureId: 'checkout\n' },
    { featureId: 7 },
    { revision: 'a'.repeat(39) },
    { revision: 'A'.repeat(40) },
    { revision: 'HEAD' },
    { reason: 'flaky' },
    { policyDigest: 'b'.repeat(63) },
    { policyDigest: 'B'.repeat(64) },
  ];
  for (const change of invalid) {
    await assert.rejects(
      recordAutomationHold(dir, { ...incident, ...change } as AutomationIncident),
      /Invalid automation incident/,
      JSON.stringify(change),
    );
  }
  assert.deepEqual(await listAutomationHolds(dir), []);
});

test('a corrupt store throws instead of reporting fewer holds', async (t) => {
  const id = expectedId(incident);
  const corruptions: [string, string][] = [
    [`${id}.json`, '{not-json'],
    [`${id}.json`, 'null'],
    [`${id}.json`, JSON.stringify({ id, ...incident, featureId: 'other' })],
    [`${id}.json`, JSON.stringify({ id, ...incident, reason: 'flaky' })],
    [`${'0'.repeat(64)}.json`, JSON.stringify({ id, ...incident })],
    ['stray.txt', ''],
  ];
  for (const [name, content] of corruptions) {
    const dir = await store(t);
    await mkdir(join(dir, 'holds'), { recursive: true });
    await writeFile(join(dir, 'holds', name), content);
    await assert.rejects(listAutomationHolds(dir), name);
  }
});

test('recording over a corrupt hold throws', async (t) => {
  const dir = await store(t);
  await mkdir(join(dir, 'holds'), { recursive: true });
  await writeFile(join(dir, 'holds', `${expectedId(incident)}.json`), '{}');
  await assert.rejects(recordAutomationHold(dir, incident), /Corrupt automation hold/);
});

test('recording leaves only the published record behind', async (t) => {
  const dir = await store(t);
  const hold = await recordAutomationHold(dir, incident);
  await recordAutomationHold(dir, incident);
  assert.deepEqual(await readdir(dir), ['holds']);
  assert.deepEqual(await readdir(join(dir, 'holds')), [`${hold.id}.json`]);
});

test('replaying an incident whose resolved hold was removed stays corrupt and writes no hold', async (t) => {
  const dir = await store(t);
  const { id } = await recordAutomationHold(dir, incident);
  const other = await recordAutomationHold(dir, { ...incident, featureId: 'search' });
  await resolveAutomationHold(dir, id, 'aki', 'fixed');
  await rm(join(dir, 'holds', `${id}.json`));
  const orphan = /no hold for resolution/;
  await assert.rejects(listAutomationHolds(dir), orphan);
  await assert.rejects(recordAutomationHold(dir, incident), orphan);
  const replays = await Promise.allSettled(Array.from({ length: 16 }, () => recordAutomationHold(dir, incident)));
  for (const replay of replays) assert.match(String(replay.status === 'rejected' && replay.reason), orphan);
  assert.deepEqual(await readdir(join(dir, 'holds')), [`${other.id}.json`]);
  await assert.rejects(listAutomationHolds(dir), orphan);
});
