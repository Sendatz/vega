import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { measureBuild } from './build-identity.js';

const source = { sourceSha: 'a'.repeat(40), dirty: false } as const;
const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const fixture = async (): Promise<string> => {
  const cache = process.env.SVEGA_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'svega');
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(join(cache, 'build-identity-'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: ' 1.2.3 ' }));
  await mkdir(join(root, 'bin'));
  await mkdir(join(root, 'dist', 'nested'), { recursive: true });
  await writeFile(join(root, 'bin', 'svega'), '#!/usr/bin/env node\n');
  await writeFile(join(root, 'dist', 'cli.js'), 'cli');
  return root;
};
const cleanup = async (root: string): Promise<void> => rm(root, { recursive: true, force: true });
const expected = (version: string, sourceSha: string | null, dirty: boolean | null, entries: readonly (readonly [string, string])[]) => {
  const sorted = [...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const modulesSha256 = digest(JSON.stringify(sorted));
  const buildId = digest(JSON.stringify([1, version, sourceSha, dirty, sorted.length, modulesSha256]));
  return { schemaVersion: 1 as const, version, sourceSha, dirty, moduleCount: sorted.length, modulesSha256, buildId };
};

test('measures a deterministic package runtime digest with independent expected bytes', async () => {
  const root = await fixture();
  try {
    const nested = Buffer.from('nested runtime');
    await writeFile(join(root, 'dist', 'nested', 'runtime.mjs'), nested);
    const entries = [
      ['bin/svega', digest('#!/usr/bin/env node\n')],
      ['dist/cli.js', digest('cli')],
      ['dist/nested/runtime.mjs', digest(nested)],
    ] as const;
    assert.deepEqual(await measureBuild(root, source), expected('1.2.3', source.sourceSha, false, entries));
  } finally {
    await cleanup(root);
  }
});

test('detects changed bytes and renames outside cli.js', async () => {
  const root = await fixture();
  try {
    const path = join(root, 'dist', 'nested', 'runtime.cjs');
    await writeFile(path, 'before');
    const before = await measureBuild(root, source);
    await writeFile(path, 'after');
    const changed = await measureBuild(root, source);
    assert.notEqual(changed.buildId, before.buildId);
    await rm(path);
    await writeFile(join(root, 'dist', 'nested', 'renamed.cjs'), 'after');
    assert.notEqual((await measureBuild(root, source)).buildId, changed.buildId);
  } finally {
    await cleanup(root);
  }
});

test('ignores creation order, test modules, metadata, declarations, and source maps', async () => {
  const left = await fixture();
  const right = await fixture();
  try {
    const files = [['z.js', 'z'], ['a.mjs', 'a'], ['sub/b.cjs', 'b']] as const;
    for (const [name, body] of files) {
      await mkdir(join(left, 'dist', name, '..'), { recursive: true });
      await writeFile(join(left, 'dist', name), body);
    }
    for (const [name, body] of [...files].reverse()) {
      await mkdir(join(right, 'dist', name, '..'), { recursive: true });
      await writeFile(join(right, 'dist', name), body);
    }
    const baseline = await measureBuild(left, source);
    for (const name of ['feature.test.js', 'feature.test.fixture.js', 'cli.js.map', 'types.d.ts', 'ignored.json']) {
      await writeFile(join(left, 'dist', name), 'ignored');
      await writeFile(join(right, 'dist', name), 'different ignored');
    }
    await writeFile(join(left, 'package.json'), JSON.stringify({ version: '1.2.3', description: 'left' }));
    await writeFile(join(right, 'package.json'), JSON.stringify({ version: '1.2.3', description: 'right' }));
    assert.deepEqual(await measureBuild(left, source), baseline);
    assert.deepEqual(await measureBuild(right, source), baseline);
  } finally {
    await cleanup(left);
    await cleanup(right);
  }
});

test('excludes full relative paths matching the package test rule', async () => {
  const root = await fixture();
  try {
    const excludedPath = join(root, 'dist', 'b.test.module', 'live.js');
    await mkdir(join(root, 'dist', 'b.test.module'));
    await writeFile(excludedPath, 'excluded');
    const baseline = await measureBuild(root, source);
    assert.equal(baseline.moduleCount, 2);
    await writeFile(excludedPath, 'different excluded bytes');
    assert.deepEqual(await measureBuild(root, source), baseline);
    const nearbyPath = join(root, 'dist', 'b.testing.module', 'live.js');
    await mkdir(join(root, 'dist', 'b.testing.module'));
    await writeFile(nearbyPath, 'included');
    const included = await measureBuild(root, source);
    assert.equal(included.moduleCount, 3);
    assert.notEqual(included.buildId, baseline.buildId);
  } finally {
    await cleanup(root);
  }
});

test('matches both case-insensitive package exclusions across every path component', async () => {
  const root = await fixture();
  try {
    const includedPaths = [
      'a.test/x.js',
      'test/a.js',
      'leaf.testfile.js',
      'some.map.js',
      'b.testing.module/live.js',
      'old.mapping/live.js',
      'ordinary.cjs',
      'extra.mjs',
    ];
    const excludedPaths = [
      'FOO.TEST.js',
      'mixed.TeSt.module/live.js',
      'foo.map/live.js',
      'm.MAP/x.js',
      't.tEst.cjs',
      '.map/m.js',
    ];
    for (const path of [...includedPaths, ...excludedPaths]) {
      const fullPath = join(root, 'dist', path);
      await mkdir(join(fullPath, '..'), { recursive: true });
      await writeFile(fullPath, `bytes:${path}`);
    }
    const baseline = await measureBuild(root, source);
    assert.equal(baseline.moduleCount, 10);

    for (const path of excludedPaths) {
      const fullPath = join(root, 'dist', path);
      const before = await measureBuild(root, source);
      await writeFile(fullPath, `changed:${path}`);
      assert.deepEqual(await measureBuild(root, source), before);
    }

    for (const path of includedPaths) {
      const fullPath = join(root, 'dist', path);
      const before = await measureBuild(root, source);
      await writeFile(fullPath, `changed:${path}`);
      const after = await measureBuild(root, source);
      assert.notEqual(after.buildId, before.buildId, path);
    }
  } finally {
    await cleanup(root);
  }
});

test('allows the explicit package root itself to be a symlink', async () => {
  const root = await fixture();
  const parent = join(root, '..');
  const link = join(parent, `svega-build-identity-link-${process.pid}`);
  try {
    await symlink(root, link);
    assert.equal((await measureBuild(link, source)).version, '1.2.3');
  } finally {
    await rm(link, { force: true });
    await cleanup(root);
  }
});

test('accepts git-free null and valid SHA256 source identities', async () => {
  const root = await fixture();
  try {
    assert.deepEqual((await measureBuild(root, { sourceSha: null, dirty: null })).sourceSha, null);
    assert.deepEqual((await measureBuild(root, { sourceSha: 'b'.repeat(64), dirty: true })).dirty, true);
  } finally {
    await cleanup(root);
  }
});

test('source identity changes the build ID without reading Git', async () => {
  const root = await fixture();
  try {
    const first = await measureBuild(root, source);
    const changed = await measureBuild(root, { sourceSha: 'c'.repeat(64), dirty: true });
    assert.notEqual(changed.buildId, first.buildId);
    assert.notEqual((await measureBuild(root, { sourceSha: null, dirty: null })).buildId, first.buildId);
  } finally {
    await cleanup(root);
  }
});

test('rejects malformed source identity and package version', async () => {
  const root = await fixture();
  try {
    for (const input of [
      { sourceSha: 'A'.repeat(40), dirty: false },
      { sourceSha: 'a'.repeat(40), dirty: null },
      { sourceSha: null, dirty: false },
      { sourceSha: 'a'.repeat(39), dirty: false },
    ]) await assert.rejects(measureBuild(root, input));
    await writeFile(join(root, 'package.json'), JSON.stringify({ version: '  ' }));
    await assert.rejects(measureBuild(root, source));
  } finally {
    await cleanup(root);
  }
});

test('rejects missing required files and symlinked module trees', async () => {
  const root = await fixture();
  try {
    const cli = join(root, 'dist', 'cli.js');
    const cliBytes = await readFile(cli);
    await rm(cli);
    await assert.rejects(measureBuild(root, source));
    await writeFile(cli, cliBytes);
    const excludedDirectory = join(root, 'dist', 'excluded.test.directory');
    await mkdir(excludedDirectory);
    await symlink(cli, join(excludedDirectory, 'linked.js'));
    await assert.rejects(measureBuild(root, source));
  } finally {
    await cleanup(root);
  }
});

test('rejects missing binary and symlinked bin or dist entries', async () => {
  const root = await fixture();
  try {
    const bin = join(root, 'bin');
    const dist = join(root, 'dist');
    await rm(join(bin, 'svega'));
    await assert.rejects(measureBuild(root, source));
    await rm(bin, { recursive: true });
    await symlink(join(root, 'dist', 'cli.js'), join(root, 'svega-bin'));
    await symlink(join(root, 'svega-bin'), bin);
    await assert.rejects(measureBuild(root, source));
    await rm(bin);
    await mkdir(bin);
    await writeFile(join(bin, 'svega'), 'binary');
    await rm(dist, { recursive: true });
    await symlink(join(root, 'svega-bin'), dist);
    await assert.rejects(measureBuild(root, source));
  } finally {
    await cleanup(root);
  }
});
