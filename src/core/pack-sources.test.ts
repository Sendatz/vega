import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import test from 'node:test';
import { installTarRecorder } from './pack-sources.test.fixture.js';

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('pack archive tar processes never inherit verification-only variables or TAR_OPTIONS', (t) => {
  const root = makeTempDir(t, 'svega-pack-tar-env-');
  const pack = join(root, 'pack');
  const worktree = join(root, 'repo');
  for (const dir of [pack, worktree]) mkdirSync(dir);
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({ version: 1, id: 'env-pack', name: 'Env Pack', scope: 'project' }));

  const protectedNames = [
    'SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY', 'SVEGA_EXPECTED_JSON', 'SVEGA_BEFORE_JSON',
  ];
  const forbidden = [...protectedNames, 'TAR_OPTIONS'];
  const { path, log, nodeArgs } = installTarRecorder(root, forbidden);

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
    ...nodeArgs, '--input-type=module', '--eval', script, pack, join(root, 'bundle.tgz'), join(root, 'cache', 'packs'), worktree,
  ], {
    cwd: root,
    env: { HOME: root, TMPDIR: root, PATH: path, ...Object.fromEntries(forbidden.map((name) => [name, 'fixture-marker'])) },
    stdio: 'pipe',
  });

  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['-czf', '-tvzf', '-tzf', '-xzf']);
});
