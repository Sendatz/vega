import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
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
  const root = await mkdtemp(join(tmpdir(), 'svega-hold-redir-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'holds-store');
}

function expectedId({ featureId, revision, reason, policyDigest }: AutomationIncident): string {
  return createHash('sha256').update(JSON.stringify([featureId, revision, reason, policyDigest])).digest('hex');
}

async function resolvedStore(t: TestContext): Promise<{ dir: string; id: string }> {
  const dir = await store(t);
  const { id } = await recordAutomationHold(dir, incident);
  await resolveAutomationHold(dir, id, 'aki', 'fixed');
  return { dir, id };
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
      for (const [name, run] of entryPoints) {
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
      const { dir } = await resolvedStore(t);
      await replace(join(dir, kind, `${id}.json`), join(dirname(dir), 'moved.json'));
      const before = await tree(dirname(dir));
      for (const [name, run] of [
        ['record', (target: string) => recordAutomationHold(target, incident)],
        ['resolve', (target: string) => resolveAutomationHold(target, id, 'aki', 'again')],
      ] as const) {
        if (name === 'resolve' && kind === 'resolutions') continue;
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
