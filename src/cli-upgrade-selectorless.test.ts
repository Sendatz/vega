import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-pure.test.fixture.js';

test('convergent upgrade: selectorless project pack outside Git with --all-packs reports manual item, exits 1, and never claims clean', async (t) => {
  const { home, root } = fixture(t);
  const outside = join(root, 'outside-git');
  mkdirSync(outside, { recursive: true });

  const packDir = join(root, 'selectorless-pack');
  mkdirSync(packDir, { recursive: true });
  const manifestPath = join(packDir, 'svega-pack.json');
  const originalManifest = JSON.stringify({
    version: 1,
    id: 'orphan-project',
    name: 'Orphan Project',
    scope: 'project',
  }, null, 2) + '\n';
  writeFileSync(manifestPath, originalManifest);
  assert.equal((await invoke('pack', 'register', packDir, '--cwd', outside, '--home', home)).code, 0);

  const installOnly = await invoke('upgrade', '--cwd', outside, '--home', home);
  assert.equal(installOnly.code, 0, installOnly.stderr);
  assert.match(installOnly.stdout, /Use --cwd to check a repository, or --all-packs to check registered rule sets/);

  const previewAll = await invoke('upgrade', '--all-packs', '--cwd', outside, '--home', home, '--json');
  assert.equal(previewAll.code, 0, previewAll.stderr);
  const previewData = JSON.parse(previewAll.stdout);
  assert.equal(previewData.upToDate, false);
  assert.deepEqual(previewData.actions, []);
  assert.ok(previewData.findings.some((f: { code: string }) => f.code === 'pack-missing-match'));
  assert.equal(previewData.reconciliation.manualCount, 1);

  const applyAllText = await invoke('upgrade', '--apply', '--all-packs', '--cwd', outside, '--home', home);
  assert.equal(applyAllText.code, 1);
  assert.doesNotMatch(applyAllText.stdout, /Nothing to upgrade|Vega is up to date/);
  assert.match(applyAllText.stdout, /pack-missing-match/);
  assert.match(applyAllText.stdout, /Remaining manual items:/);
  assert.equal(readFileSync(manifestPath, 'utf8'), originalManifest);
});
