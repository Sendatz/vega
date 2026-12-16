import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  listAutomationHolds, readAutomationHoldSnapshot, recordAutomationHold, resolveAutomationHold,
  type AutomationIncident,
} from './automation-hold.js';

const incident: AutomationIncident = {
  featureId: 'checkout',
  revision: 'a'.repeat(40),
  reason: 'ci',
  policyDigest: 'b'.repeat(64),
};

async function store(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'svega-hold-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'holds-store');
}

test('a missing store stays missing and has an empty validated snapshot', async (t) => {
  const dir = await store(t);
  assert.deepEqual(await readAutomationHoldSnapshot(dir), { active: [], resolved: [] });
  await assert.rejects(lstat(dir), { code: 'ENOENT' });
  assert.deepEqual(await listAutomationHolds(dir), []);
});

test('snapshot partitions holds in stable order and legacy listing returns only active holds', async (t) => {
  const dir = await store(t);
  const incidents = [
    incident,
    { ...incident, revision: 'c'.repeat(40) },
    { ...incident, policyDigest: 'd'.repeat(64) },
  ];
  const holds = await Promise.all(incidents.map((each) => recordAutomationHold(dir, each)));
  const resolved = holds[1];
  assert.ok(resolved);
  await resolveAutomationHold(dir, resolved.id, 'aki', 'fixed');

  const first = await readAutomationHoldSnapshot(dir);
  const second = await readAutomationHoldSnapshot(dir);
  assert.deepEqual(first, second);
  assert.deepEqual(first.active, holds.filter((hold) => hold.id !== resolved.id).sort((a, b) => a.id.localeCompare(b.id)));
  assert.deepEqual(first.resolved, [resolved]);
  assert.deepEqual(await listAutomationHolds(dir), first.active);
  assert.equal(first.active.some((hold) => first.resolved.some((each) => each.id === hold.id)), false);
});

test('replaying one of two same-feature holds does not cancel the other', async (t) => {
  const dir = await store(t);
  const [first, second] = await Promise.all([
    recordAutomationHold(dir, incident),
    recordAutomationHold(dir, { ...incident, revision: 'c'.repeat(40) }),
  ]);
  assert.ok(first);
  assert.ok(second);
  await resolveAutomationHold(dir, first.id, 'aki', 'fixed');
  assert.deepEqual(await recordAutomationHold(dir, { ...incident, revision: 'c'.repeat(40) }), second);
  const snapshot = await readAutomationHoldSnapshot(dir);
  assert.deepEqual(snapshot.active, [second]);
  assert.deepEqual(snapshot.resolved, [first]);
  await assert.rejects(recordAutomationHold(dir, incident), /already resolved/);
  assert.deepEqual(await readAutomationHoldSnapshot(dir), snapshot);
});

test('both listing APIs reject corrupt, orphaned, and linked store entries', async (t) => {
  const invalidStores: (() => Promise<string>)[] = [
    async () => {
      const dir = await store(t);
      await mkdir(join(dir, 'holds'), { recursive: true });
      await writeFile(join(dir, 'holds', `${'0'.repeat(64)}.json`), '{');
      return dir;
    },
    async () => {
      const dir = await store(t);
      const id = '0'.repeat(64);
      await mkdir(join(dir, 'resolutions'), { recursive: true });
      await writeFile(join(dir, 'resolutions', `${id}.json`), JSON.stringify({ id, operator: 'aki', note: 'fixed', resolvedAt: '2026-01-01T00:00:00.000Z' }));
      return dir;
    },
    async () => {
      const dir = await store(t);
      await mkdir(join(dir, 'holds'), { recursive: true });
      await mkdir(join(dir, 'resolutions'), { recursive: true });
      const id = '0'.repeat(64);
      await writeFile(join(dir, 'resolutions', `${id}.json`), JSON.stringify({ id, operator: 'aki', note: 'fixed', resolvedAt: '2026-01-01T00:00:00.000Z' }));
      return dir;
    },
    async () => {
      const dir = await store(t);
      await mkdir(join(dir, 'holds'), { recursive: true });
      await symlink(join(dir, 'holds', 'missing.json'), join(dir, 'holds', `${'0'.repeat(64)}.json`));
      return dir;
    },
    async () => {
      const dir = await store(t);
      await mkdir(join(dir, 'resolutions'), { recursive: true });
      await symlink(join(dir, 'resolutions', 'missing.json'), join(dir, 'resolutions', `${'0'.repeat(64)}.json`));
      return dir;
    },
  ];

  for (const create of invalidStores) {
    const dir = await create();
    await assert.rejects(readAutomationHoldSnapshot(dir));
    await assert.rejects(listAutomationHolds(dir));
  }
});
