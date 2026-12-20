import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsPromises, { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  const root = await mkdtemp(join(tmpdir(), 'svega-hold-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'holds-store');
}

function expectedId({ featureId, revision, reason, policyDigest }: AutomationIncident): string {
  return createHash('sha256').update(JSON.stringify([featureId, revision, reason, policyDigest])).digest('hex');
}

function afterListing(t: TestContext, directory: string, act: () => Promise<unknown>): void {
  const original = fsPromises.readdir as (...args: unknown[]) => Promise<unknown>;
  let pending = true;
  const mocked = t.mock.method(fsPromises, 'readdir', (async (...args: unknown[]) => {
    const entries = await original(...args);
    if (pending && String(args[0]).endsWith(directory)) {
      pending = false;
      await act();
    }
    return entries;
  }) as typeof fsPromises.readdir);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

async function resolvedStore(t: TestContext): Promise<{ dir: string; id: string }> {
  const dir = await store(t);
  const { id } = await recordAutomationHold(dir, incident);
  await resolveAutomationHold(dir, id, 'aki', 'fixed');
  return { dir, id };
}

test('a record that is a symlink or a directory is corrupt, even when it leads to valid JSON', async (t) => {
  const replacements: [string, (path: string) => Promise<unknown>][] = [
    ['live symlink', async (path) => {
      await rename(path, join(dirname(dirname(path)), 'elsewhere.json'));
      await symlink(join(dirname(dirname(path)), 'elsewhere.json'), path);
    }],
    ['dangling symlink', async (path) => {
      await rm(path);
      await symlink('missing-target', path);
    }],
    ['directory', async (path) => {
      await rm(path);
      await mkdir(path);
    }],
  ];
  for (const kind of ['holds', 'resolutions']) {
    for (const [name, replace] of replacements) {
      const { dir, id } = await resolvedStore(t);
      await replace(join(dir, kind, `${id}.json`));
      await assert.rejects(listAutomationHolds(dir), /Corrupt automation hold store/, `${kind}: ${name}`);
    }
  }
});

test('a holds or resolutions path that is not a real directory is corrupt, not a fresh store', async (t) => {
  for (const kind of ['holds', 'resolutions']) {
    for (const shape of ['live symlink', 'dangling symlink', 'file']) {
      const { dir } = await resolvedStore(t);
      const path = join(dir, kind);
      await rename(path, join(dir, 'moved'));
      if (shape === 'file') await writeFile(path, '');
      else await symlink(shape === 'live symlink' ? join(dir, 'moved') : 'missing-target', path);
      await assert.rejects(listAutomationHolds(dir), /Corrupt automation hold store/, `${kind}: ${shape}`);
    }
  }
});

for (const kind of ['holds', 'resolutions']) {
  test(`an entry that disappears after ${kind} is enumerated is corrupt`, async (t) => {
    const { dir, id } = await resolvedStore(t);
    afterListing(t, kind, () => rm(join(dir, kind, `${id}.json`)));
    await assert.rejects(listAutomationHolds(dir), /Corrupt automation hold store/);
  });
}

test('records that are hard linked elsewhere in the store stay valid', async (t) => {
  const { dir, id } = await resolvedStore(t);
  await link(join(dir, 'holds', `${id}.json`), join(dir, 'hold-copy.json'));
  await link(join(dir, 'resolutions', `${id}.json`), join(dir, 'audit-copy.json'));
  const active = await recordAutomationHold(dir, { ...incident, featureId: 'search' });
  await link(join(dir, 'holds', `${active.id}.json`), join(dir, 'active-copy.json'));
  assert.deepEqual(await listAutomationHolds(dir), [active]);
});

for (const boundary of ['resolutions', 'holds']) {
  test(`a handoff right after ${boundary} are enumerated never lists as uncovered`, async (t) => {
    const { dir } = await resolvedStore(t);
    const current = await recordAutomationHold(dir, { ...incident, featureId: 'billing' });
    const successor = { ...incident, featureId: 'search' };
    let handedOff = false;
    afterListing(t, boundary, async () => {
      handedOff = true;
      await recordAutomationHold(dir, successor);
      await resolveAutomationHold(dir, current.id, 'aki', 'handoff');
    });
    const seen = (await listAutomationHolds(dir)).map((hold) => hold.id);
    assert.ok(handedOff);
    const expected = boundary === 'resolutions' ? [current.id, expectedId(successor)].sort() : [current.id];
    assert.deepEqual(seen, expected);
    assert.deepEqual((await listAutomationHolds(dir)).map((hold) => hold.id), [expectedId(successor)]);
  });
}

test('records racing a resolution never mistake it for an orphan', async (t) => {
  for (let round = 0; round < 3; round += 1) {
    const dir = await store(t);
    const { id } = await recordAutomationHold(dir, incident);
    const [resolution, ...replays] = await Promise.allSettled([
      resolveAutomationHold(dir, id, 'aki', 'fixed'),
      ...Array.from({ length: 8 }, () => recordAutomationHold(dir, incident)),
    ]);
    assert.equal(resolution.status, 'fulfilled');
    for (const replay of replays) {
      if (replay.status === 'rejected') assert.match(String(replay.reason), /already resolved/);
    }
    assert.deepEqual(await listAutomationHolds(dir), []);
  }
});
