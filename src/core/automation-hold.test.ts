import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsPromises, { link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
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

async function audit(dir: string, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, 'resolutions', `${id}.json`), 'utf8')) as Record<string, unknown>;
}

test('resolving a hold removes it from the active list and keeps the original with an audit', async (t) => {
  const dir = await store(t);
  const hold = await recordAutomationHold(dir, incident);
  const original = await readFile(join(dir, 'holds', `${hold.id}.json`), 'utf8');
  await resolveAutomationHold(dir, hold.id, 'aki', 'reran CI, green');
  assert.deepEqual(await listAutomationHolds(dir), []);
  assert.equal(await readFile(join(dir, 'holds', `${hold.id}.json`), 'utf8'), original);
  const { resolvedAt, ...recorded } = await audit(dir, hold.id);
  assert.deepEqual(recorded, { id: hold.id, operator: 'aki', note: 'reran CI, green' });
  assert.equal(new Date(String(resolvedAt)).toISOString(), resolvedAt);
});

test('a stale second resolution fails and leaves the first audit untouched', async (t) => {
  const dir = await store(t);
  const { id } = await recordAutomationHold(dir, incident);
  await resolveAutomationHold(dir, id, 'first', 'fixed');
  const before = await audit(dir, id);
  await assert.rejects(resolveAutomationHold(dir, id, 'second', 'also fixed'), /already resolved/);
  assert.deepEqual(await audit(dir, id), before);
});

test('only one of several concurrent resolutions succeeds, and its audit is the one kept', async (t) => {
  const dir = await store(t);
  const { id } = await recordAutomationHold(dir, incident);
  const operators = Array.from({ length: 16 }, (_, index) => `operator-${index}`);
  const results = await Promise.allSettled(operators.map((operator) => resolveAutomationHold(dir, id, operator, 'done')));
  const winners = operators.filter((_, index) => results[index]?.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.equal((await audit(dir, id)).operator, winners[0]);
});

test('a delayed resolution cannot clear a later revision, another feature, or a newer policy', async (t) => {
  const dir = await store(t);
  const old = await recordAutomationHold(dir, incident);
  const later = await Promise.all([
    { ...incident, revision: 'c'.repeat(40) },
    { ...incident, featureId: 'search' },
    { ...incident, policyDigest: 'd'.repeat(64) },
  ].map((each) => recordAutomationHold(dir, each)));
  await resolveAutomationHold(dir, old.id, 'aki', 'old incident');
  await assert.rejects(resolveAutomationHold(dir, old.id, 'aki', 'delayed'), /already resolved/);
  assert.deepEqual(
    (await listAutomationHolds(dir)).map((hold) => hold.id),
    later.map((hold) => hold.id).sort(),
  );
});

test('replaying a resolved incident is refused out loud, with the audit unchanged', async (t) => {
  const dir = await store(t);
  const { id } = await recordAutomationHold(dir, incident);
  await resolveAutomationHold(dir, id, 'aki', 'fixed');
  const before = await audit(dir, id);
  await assert.rejects(recordAutomationHold(dir, incident), /already resolved/);
  assert.deepEqual(await audit(dir, id), before);
});

test('resolution needs an exact active hold, an operator, and a note', async (t) => {
  const dir = await store(t);
  const hold = await recordAutomationHold(dir, incident);
  const invalid: [string, string, string][] = [
    ['0'.repeat(64), 'aki', 'note'],
    [hold.id.slice(0, 12), 'aki', 'note'],
    [hold.id.toUpperCase(), 'aki', 'note'],
    [`../holds/${hold.id}`, 'aki', 'note'],
    [hold.id, '', 'note'],
    [hold.id, '  ', 'note'],
    [hold.id, 'aki', ''],
    [hold.id, 'aki', '\n'],
  ];
  for (const [id, operator, note] of invalid) {
    await assert.rejects(resolveAutomationHold(dir, id, operator, note), JSON.stringify([id, operator, note]));
  }
  assert.deepEqual(await listAutomationHolds(dir), [hold]);
  assert.deepEqual(await readdir(dir), ['holds']);
});

test('a corrupt or orphaned resolution throws instead of hiding a hold', async (t) => {
  const id = expectedId(incident);
  const corruptions: [string, string][] = [
    [`${id}.json`, '{not-json'],
    [`${id}.json`, '{}'],
    [`${id}.json`, JSON.stringify({ id, operator: '', note: 'n', resolvedAt: '2026-01-01T00:00:00.000Z' })],
    [`${'0'.repeat(64)}.json`, JSON.stringify({ id: '0'.repeat(64), operator: 'a', note: 'n', resolvedAt: '2026-01-01T00:00:00.000Z' })],
    ['stray.txt', ''],
  ];
  for (const [name, content] of corruptions) {
    const dir = await store(t);
    await recordAutomationHold(dir, incident);
    await mkdir(join(dir, 'resolutions'));
    await writeFile(join(dir, 'resolutions', name), content);
    await assert.rejects(listAutomationHolds(dir), name);
  }
});

async function storeWithResolution(t: TestContext, resolvedAt: unknown): Promise<string> {
  const dir = await store(t);
  const { id } = await recordAutomationHold(dir, incident);
  await mkdir(join(dir, 'resolutions'));
  await writeFile(join(dir, 'resolutions', `${id}.json`), JSON.stringify({ id, operator: 'aki', note: 'fixed', resolvedAt }));
  return dir;
}

test('a resolution whose timestamp is not an exact ISO instant is corrupt', async (t) => {
  const malformed: unknown[] = [
    'not-a-date',
    '2026-02-30T00:00:00.000Z',
    '2026-13-01T00:00:00.000Z',
    '2026-01-01',
    '2026-01-01T00:00:00Z',
    '2026-01-01T09:00:00.000+09:00',
    ' 2026-01-01T00:00:00.000Z',
    1767225600000,
  ];
  for (const resolvedAt of malformed) {
    const dir = await storeWithResolution(t, resolvedAt);
    await assert.rejects(listAutomationHolds(dir), /Corrupt automation hold resolution/, String(resolvedAt));
    await assert.rejects(recordAutomationHold(dir, incident), /Corrupt automation hold resolution/, String(resolvedAt));
  }
});

test('a stored resolution with a real leap-day instant stays valid', async (t) => {
  const dir = await storeWithResolution(t, '2024-02-29T23:59:59.999Z');
  assert.deepEqual(await listAutomationHolds(dir), []);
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

test('records racing a resolution never mistake it for an orphan', async (t) => {
  for (let round = 0; round < 25; round += 1) {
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

const linked: AutomationIncident = { ...incident, featureId: 'linked' };

const entryPoints: [string, (dir: string) => Promise<unknown>][] = [
  ['record', (dir) => recordAutomationHold(dir, linked)],
  ['resolve', (dir) => resolveAutomationHold(dir, expectedId(incident), 'aki', 'fixed')],
  ['list', (dir) => listAutomationHolds(dir)],
];

async function tree(path: string): Promise<string[]> {
  return (await readdir(path, { recursive: true })).sort();
}

test('a store directory that is redirected or not a directory is refused before anything is written', async (t) => {
  for (const kind of ['.', 'holds', 'resolutions']) {
    for (const shape of ['live symlink', 'live symlink with a trailing separator', 'dangling symlink', 'file']) {
      for (const [name, run] of entryPoints) {
        if (shape.endsWith('separator') && kind !== '.') continue;
        const dir = await store(t);
        await recordAutomationHold(dir, incident);
        await mkdir(join(dir, 'resolutions'));
        const path = join(dir, kind);
        const moved = join(dirname(dir), 'moved');
        await rename(path, moved);
        if (shape === 'file') await writeFile(path, '');
        else await symlink(shape === 'dangling symlink' ? 'missing-target' : moved, path);
        const before = await tree(dirname(dir));
        const label = `${name} ${kind}: ${shape}`;
        await assert.rejects(run(shape.endsWith('separator') ? `${path}/` : dir), /Corrupt automation hold store/, label);
        assert.deepEqual(await tree(dirname(dir)), before, label);
      }
    }
  }
});

test('record and resolve never read a hold or resolution through a symlink or from a non-file', async (t) => {
  const replacements: [string, (path: string, moved: string) => Promise<unknown>][] = [
    ['live symlink', async (path, moved) => {
      await rename(path, moved);
      await symlink(moved, path);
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
  const id = expectedId(incident);
  for (const kind of ['holds', 'resolutions']) {
    for (const [shape, replace] of replacements) {
      for (const [name, run] of [
        ['record', (dir: string) => recordAutomationHold(dir, incident)],
        ['resolve', (dir: string) => resolveAutomationHold(dir, id, 'aki', 'again')],
      ] as const) {
        // Resolving reads only the hold; an existing resolution already makes its publication fail.
        if (name === 'resolve' && kind === 'resolutions') continue;
        const { dir } = await resolvedStore(t);
        await replace(join(dir, kind, `${id}.json`), join(dirname(dir), 'moved.json'));
        const before = await tree(dirname(dir));
        const label = `${name} ${kind}: ${shape}`;
        await assert.rejects(run(dir), /Corrupt automation hold store/, label);
        assert.deepEqual(await tree(dirname(dir)), before, label);
      }
    }
  }
});

test('the first write initializes a missing store, and concurrent first writers agree', async (t) => {
  const dir = await store(t);
  await assert.rejects(resolveAutomationHold(dir, expectedId(incident), 'aki', 'fixed'), /No automation hold/);
  await assert.rejects(readdir(dir), /ENOENT/);
  const holds = await Promise.all(Array.from({ length: 16 }, () => recordAutomationHold(dir, incident)));
  assert.deepEqual(new Set(holds.map((hold) => hold.id)), new Set([expectedId(incident)]));
  assert.deepEqual(await tree(dir), ['holds', join('holds', `${expectedId(incident)}.json`)]);
});
