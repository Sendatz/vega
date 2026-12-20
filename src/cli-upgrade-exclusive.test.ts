import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke, snapshotTree } from './cli-pure.test.fixture.js';

test('convergent upgrade: proven exclusive binding auto-applies cleanly and second apply is a zero-write idempotent no-op', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/search.git');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: '@acme/search',
    version: '1.0.0',
    bin: { search: './bin/search.js' },
  }, null, 2) + '\n');
  mkdirSync(join(cwd, 'bin'), { recursive: true });
  writeFileSync(join(cwd, 'bin', 'search.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  git('add', '.');
  git('-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Add CLI');

  const packDir = join(root, 'exclusive-pack');
  mkdirSync(packDir, { recursive: true });
  const manifestPath = join(packDir, 'svega-pack.json');
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    id: 'acme-search',
    name: 'Acme Search',
    scope: 'project',
    match: { repos: ['acme/search'] },
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'register', packDir, '--cwd', cwd, '--home', home)).code, 0);

  const preview = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(preview.code, 0, preview.stderr);
  const previewData = JSON.parse(preview.stdout);
  assert.equal(previewData.upToDate, false);
  assert.ok(previewData.findings.some((f: { code: string }) => f.code === 'pack-bootstrap-drift'));
  assert.equal(previewData.reconciliation.autoCount, 1);

  const firstApply = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(firstApply.code, 0, firstApply.stderr);
  const firstData = JSON.parse(firstApply.stdout);
  assert.equal(firstData.outcome, 'clean');
  assert.equal(firstData.after.upToDate, true);
  assert.ok(firstData.applied.some((a: { kind: string }) => a.kind === 'refresh-bootstrap'));

  const beforeSecondHome = snapshotTree(home).filter((entry) => !entry.startsWith('.config/svega/locks:'));
  const beforeSecondManifest = readFileSync(manifestPath, 'utf8');
  const secondApply = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home, '--json');
  assert.equal(secondApply.code, 0, secondApply.stderr);
  const secondData = JSON.parse(secondApply.stdout);
  assert.equal(secondData.outcome, 'clean');
  assert.deepEqual(secondData.applied, []);
  assert.deepEqual(
    snapshotTree(home).filter((entry) => !entry.startsWith('.config/svega/locks:')),
    beforeSecondHome,
  );
  assert.equal(readFileSync(manifestPath, 'utf8'), beforeSecondManifest);
});
