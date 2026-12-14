import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { migratePackManifest } from './pack-migrate.js';
import { computeDirectorySha256, resolvePackSource, resolvePackSourceReadOnly } from './pack-sources.js';
import { mergePolicyPacks, validatePolicyPack } from './policy-pack.js';

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('policy-pack validates repositoryModelDirs and requiredModelChecks and merges requirements by union with origin', () => {
  assert.throws(
    () => validatePolicyPack({
      version: 1,
      id: 'bad-dir',
      name: 'Bad Dir',
      scope: 'project',
      repositoryModelDirs: ['../outside'],
    }),
    /repositoryModelDirs/,
  );

  assert.throws(
    () => validatePolicyPack({
      version: 1,
      id: 'bad-req',
      name: 'Bad Req',
      scope: 'project',
      requiredModelChecks: [{ source: 'invalid', id: 'x' }],
    }),
    /requiredModelChecks/,
  );

  const merged = mergePolicyPacks([
    {
      manifest: {
        version: 1,
        id: 'org-pack',
        name: 'Org Pack',
        scope: 'org',
        repositoryModelDirs: ['./specs/quint/'],
        requiredModelChecks: [{ source: 'pack', id: 'retry-once' }, { source: 'repository', id: 'ledger' }],
      },
      source: 'org-source',
    },
    {
      manifest: {
        version: 1,
        id: 'project-pack',
        name: 'Project Pack',
        scope: 'project',
        repositoryModelDirs: ['specs/quint', 'models'],
        requiredModelChecks: [{ source: 'repository', id: 'ledger' }, { source: 'pack', id: 'retry-once' }],
      },
      source: 'project-source',
    },
  ]);

  assert.deepEqual(merged.repositoryModelDirs.map((entry) => entry.dir), ['specs/quint', 'models']);
  assert.equal(merged.requiredModelChecks.length, 3);
  assert.deepEqual(
    merged.requiredModelChecks.map((entry) => `${entry.source}:${entry.origin.packId}:${entry.id}`),
    ['pack:org-pack:retry-once', 'repository:org-pack:ledger', 'pack:project-pack:retry-once'],
  );
});

test('pack-sources validates formalDir containment, rejects standalone JSON formalDir, and allows repositoryModelDirs', async (t) => {
  const root = makeTempDir(t, 'svega-pack-sources-formal-');
  const worktreeRoot = join(root, 'repo');
  const cachePacksDir = join(root, 'cache', 'packs');
  mkdirSync(worktreeRoot, { recursive: true });

  const dirPack = join(root, 'dir-pack');
  mkdirSync(join(dirPack, 'formal'), { recursive: true });
  writeFileSync(join(dirPack, 'formal', 'retry.qnt'), 'module Retry {}\n');
  writeFileSync(join(dirPack, 'formal', 'manifest.json'), JSON.stringify([{ id: 'retry', file: 'retry.qnt' }]));
  writeFileSync(join(dirPack, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'dir-pack',
    name: 'Dir Pack',
    scope: 'project',
    formalDir: 'formal',
  }));

  const dirSha = await computeDirectorySha256(dirPack);
  const resolvedDir = await resolvePackSource(
    { id: 'dir-pack', source: dirPack, sha256: dirSha, addedAt: '2026-12-08T00:00:00Z' },
    { cachePacksDir, worktreeRoot, inspectAssets: true },
  );
  assert.equal(resolvedDir.manifest.id, 'dir-pack');

  const resolvedReadOnly = await resolvePackSourceReadOnly(
    { id: 'dir-pack', source: dirPack, sha256: dirSha, addedAt: '2026-12-08T00:00:00Z' },
    { cachePacksDir, worktreeRoot },
  );
  assert.equal(resolvedReadOnly.manifest.id, 'dir-pack');

  const standaloneWithFormal = join(root, 'standalone-formal.json');
  writeFileSync(standaloneWithFormal, JSON.stringify({
    version: 1,
    id: 'standalone-formal',
    name: 'Standalone Formal',
    scope: 'project',
    formalDir: 'formal',
  }));
  await assert.rejects(
    resolvePackSource(
      { id: 'standalone-formal', source: standaloneWithFormal, addedAt: '2026-12-08T00:00:00Z' },
      { cachePacksDir, worktreeRoot, inspectAssets: true },
    ),
    /standalone manifest cannot include assets/,
  );
  await assert.rejects(
    resolvePackSourceReadOnly(
      { id: 'standalone-formal', source: standaloneWithFormal, addedAt: '2026-12-08T00:00:00Z' },
      { cachePacksDir, worktreeRoot },
    ),
    /standalone manifest cannot include assets/,
  );

  const standaloneWithRepoModelDirs = join(root, 'standalone-repo-models.json');
  writeFileSync(standaloneWithRepoModelDirs, JSON.stringify({
    version: 1,
    id: 'standalone-repo-models',
    name: 'Standalone Repo Models',
    scope: 'project',
    repositoryModelDirs: ['specs/quint'],
  }));
  const resolvedStandalone = await resolvePackSource(
    { id: 'standalone-repo-models', source: standaloneWithRepoModelDirs, addedAt: '2026-12-08T00:00:00Z' },
    { cachePacksDir, worktreeRoot, inspectAssets: true },
  );
  assert.deepEqual(resolvedStandalone.manifest.repositoryModelDirs, ['specs/quint']);

  const badImportPack = join(root, 'bad-import-pack');
  mkdirSync(join(badImportPack, 'formal'), { recursive: true });
  writeFileSync(join(root, 'outside.qnt'), 'module Outside {}\n');
  writeFileSync(join(badImportPack, 'formal', 'bad.qnt'), 'import Outside.* from "../../outside"\nmodule Bad {}\n');
  writeFileSync(join(badImportPack, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'bad-import-pack',
    name: 'Bad Import Pack',
    scope: 'project',
    formalDir: 'formal',
  }));
  await assert.rejects(
    resolvePackSource(
      { id: 'bad-import-pack', source: badImportPack, addedAt: '2026-12-08T00:00:00Z' },
      { cachePacksDir, worktreeRoot, inspectAssets: true },
    ),
    /escapes formalDir/,
  );

  const symlinkPack = join(root, 'symlink-pack');
  mkdirSync(join(symlinkPack, 'formal'), { recursive: true });
  symlinkSync(join(root, 'outside.qnt'), join(symlinkPack, 'formal', 'linked.qnt'));
  writeFileSync(join(symlinkPack, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'symlink-pack',
    name: 'Symlink Pack',
    scope: 'project',
    formalDir: 'formal',
  }));
  await assert.rejects(
    resolvePackSourceReadOnly(
      { id: 'symlink-pack', source: symlinkPack, addedAt: '2026-12-08T00:00:00Z' },
      { cachePacksDir, worktreeRoot },
    ),
    /Unsupported pack entry|Symlink is not allowed/,
  );
});

test('migratePackManifest keeps additive model fields as a no-op migration', () => {
  const result = migratePackManifest({
    version: 1,
    minVegaVersion: '0.2.0',
    id: 'model-pack',
    name: 'Model Pack',
    scope: 'project',
    match: { repos: ['acme/app'] },
    repositoryModelDirs: ['specs/quint'],
    requiredModelChecks: [{ source: 'repository', id: 'retry-once' }],
  });
  assert.equal(result.changed, false);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.manifest.repositoryModelDirs, ['specs/quint']);
  assert.deepEqual(result.manifest.requiredModelChecks, [{ source: 'repository', id: 'retry-once' }]);
});

test('pack archive tar processes never inherit verification-only variables or TAR_OPTIONS', (t) => {
  const root = makeTempDir(t, 'svega-pack-tar-env-');
  const bin = join(root, 'bin');
  const pack = join(root, 'pack');
  const worktree = join(root, 'repo');
  for (const dir of [bin, pack, worktree]) mkdirSync(dir);
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({ version: 1, id: 'env-pack', name: 'Env Pack', scope: 'project' }));

  const protectedNames = [
    'SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY', 'SVEGA_EXPECTED_JSON', 'SVEGA_BEFORE_JSON',
  ];
  const forbidden = [...protectedNames, 'TAR_OPTIONS'];
  const path = bin + delimiter + (process.env['PATH'] ?? '');
  const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
  const realTar = execFileSync('/bin/sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
  const log = join(root, 'tar-calls');
  writeFileSync(join(bin, 'tar'), [
    '#!/bin/sh',
    'call=$1',
    ...forbidden.map((name) => `[ -z "\${${name}+set}" ] || call="$call ${name}"`),
    `[ "$PATH" = ${quote(path)} ] || call="$call PATH-changed"`,
    `echo "$call" >> ${quote(log)}`,
    `exec ${quote(realTar)} "$@"`,
  ].join('\n') + '\n', { mode: 0o700 });

  const script = `
    import assert from 'node:assert/strict';
    import { bundlePolicyPack, resolvePackSource } from ${JSON.stringify(new URL('./pack-sources.js', import.meta.url).href)};
    const [pack, output, cachePacksDir, worktreeRoot] = process.argv.slice(1);
    const before = { ...process.env };
    const { sha256 } = await bundlePolicyPack(pack, output);
    const resolved = await resolvePackSource(
      { id: 'env-pack', source: output, sha256, addedAt: '2026-12-12T00:00:00Z' },
      { cachePacksDir, worktreeRoot },
    );
    assert.equal(resolved.manifest.id, 'env-pack');
    assert.deepEqual({ ...process.env }, before);
  `;
  execFileSync(process.execPath, [
    '--input-type=module', '--eval', script, pack, join(root, 'bundle.tgz'), join(root, 'cache', 'packs'), worktree,
  ], {
    cwd: root,
    env: { HOME: root, TMPDIR: root, PATH: path, ...Object.fromEntries(forbidden.map((name) => [name, 'fixture-marker'])) },
    stdio: 'pipe',
  });

  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['-czf', '-tvzf', '-tzf', '-xzf']);
});
