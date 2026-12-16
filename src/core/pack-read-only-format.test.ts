import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { bundlePolicyPack, resolvePackSource, resolvePackSourceReadOnly } from './pack-sources.js';
import { validatePolicyPack } from './policy-pack.js';

const manifest = { version: 1, id: 'plain-pack', name: 'Plain Pack', scope: 'project' } as const;

async function fixture(t: test.TestContext) {
  const base = join(resolveCacheRoot(), 'test');
  await ensureDir(base);
  const root = await mkdtemp(join(base, 'read-only-format-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, 'cache', 'packs');
  const plainDir = join(root, 'plain');
  await mkdir(plainDir);
  return { root, packsDir, plainDir };
}

async function inventory(dir: string): Promise<string[]> {
  const names = (await readdir(dir, { recursive: true })).sort();
  return Promise.all(names.map(async (name) => {
    const path = join(dir, name);
    const stat = await lstat(path);
    return JSON.stringify([name, stat.ino, stat.mtimeMs, stat.mode, stat.isFile() ? await readFile(path, 'base64') : '']);
  }));
}

test('read-only resolution recognizes plain JSON files by content and preserves their byte digest', async (t) => {
  const { packsDir, plainDir } = await fixture(t);
  const bytes = Buffer.from(JSON.stringify(manifest));
  const expected = validatePolicyPack(manifest);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  for (const name of ['policy', 'policy.tgz', 'policy.conf', 'policy.json']) {
    const source = join(plainDir, name);
    await writeFile(source, bytes);
    const resolved = await resolvePackSourceReadOnly(
      { id: 'plain-pack', source, sha256, addedAt: '2026-12-16T00:00:00Z' },
      { cachePacksDir: packsDir },
    );
    assert.equal(resolved.sha256, sha256, name);
    assert.deepEqual(resolved.manifest, expected, name);
    assert.equal(resolved.packDir, plainDir, name);
  }
  await assert.rejects(lstat(packsDir), { code: 'ENOENT' });
  assert.equal(await readFile(join(plainDir, 'policy.tgz'), 'utf8'), bytes.toString('utf8'));
  await assert.rejects(
    resolvePackSourceReadOnly(
      { id: 'plain-pack', source: join(plainDir, 'policy.tgz'), sha256: '0'.repeat(64), addedAt: '2026-12-16T00:00:00Z' },
      { cachePacksDir: packsDir },
    ),
    /SHA-256 mismatch/,
  );
  const malformed = join(plainDir, 'broken.conf');
  await writeFile(malformed, '{');
  await assert.rejects(
    resolvePackSourceReadOnly(
      { id: 'plain-pack', source: malformed, sha256: '0'.repeat(64), addedAt: '2026-12-16T00:00:00Z' },
      { cachePacksDir: packsDir },
    ),
    /SHA-256 mismatch/,
  );
  await assert.rejects(
    resolvePackSourceReadOnly(
      { id: 'plain-pack', source: malformed, addedAt: '2026-12-16T00:00:00Z' },
      { cachePacksDir: packsDir },
    ),
    SyntaxError,
  );
});

test('read-only resolution keeps gzip artifacts on the pinned local archive snapshot path', async (t) => {
  const { root, packsDir, plainDir } = await fixture(t);
  const packDir = join(root, 'archive-pack');
  await mkdir(packDir);
  await writeFile(join(packDir, 'svega-pack.json'), JSON.stringify({ ...manifest, id: 'archive-pack' }));
  const archive = join(plainDir, 'bundle.tgz');
  const { sha256 } = await bundlePolicyPack(packDir, archive);
  const disguised = join(plainDir, 'bundle.json');
  await cp(archive, disguised);
  const registration = { id: 'archive-pack', source: disguised, sha256, addedAt: '2026-12-16T00:00:00Z' };
  await assert.rejects(
    resolvePackSourceReadOnly(registration, { cachePacksDir: packsDir }),
    /Cached snapshot unavailable for archive pack/,
  );
  await assert.rejects(lstat(packsDir), { code: 'ENOENT' });
  const stored = await resolvePackSource(
    { ...registration, source: archive },
    { cachePacksDir: packsDir },
  );
  const before = await inventory(packsDir);
  const resolved = await resolvePackSourceReadOnly(registration, { cachePacksDir: packsDir });
  assert.deepEqual(await inventory(packsDir), before);
  assert.equal(resolved.packDir, stored.packDir);
  assert.equal(resolved.sha256, sha256);
  assert.deepEqual(resolved.manifest, stored.manifest);
});
