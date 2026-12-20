import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-pure.test.fixture.js';

test('upgrade and pack migrate refuse tampered packs, skip remote/in-repo packs, and enforce minVegaVersion + future schema', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  git('remote', 'add', 'origin', 'https://github.com/acme/secure-repo.git');

  const localPackDir = join(root, 'ext-pack');
  mkdirSync(localPackDir);
  const localManifestPath = join(localPackDir, 'svega-pack.json');
  writeFileSync(localManifestPath, JSON.stringify({
    version: 1,
    id: 'ext-pack',
    name: 'External Pack',
    scope: 'project',
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'add', localPackDir, '--cwd', cwd, '--home', home)).code, 0);

  const registryPath = join(home, '.config', 'svega', 'packs.json');
  const regBeforeTamper = JSON.parse(readFileSync(registryPath, 'utf8'));
  const originalPin = regBeforeTamper.packs.find((p: { id: string }) => p.id === 'ext-pack').sha256;

  const tamperedText = JSON.stringify({
    version: 1,
    id: 'ext-pack',
    name: 'Tampered On Disk',
    scope: 'project',
  }, null, 2) + '\n';
  writeFileSync(localManifestPath, tamperedText);

  const migrateTampered = await invoke('pack', 'migrate', 'ext-pack', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(migrateTampered.code, 1);
  assert.match(migrateTampered.stderr, /svega pack sync --update-all-checksums/);
  assert.equal(readFileSync(localManifestPath, 'utf8'), tamperedText);
  assert.equal(
    JSON.parse(readFileSync(registryPath, 'utf8')).packs.find((p: { id: string }) => p.id === 'ext-pack').sha256,
    originalPin,
  );

  const upgradeTampered = await invoke('upgrade', '--apply', '--cwd', cwd, '--home', home);
  assert.equal(upgradeTampered.code, 1);
  assert.match(upgradeTampered.stdout, /svega pack sync --update-all-checksums/);
  assert.equal(readFileSync(localManifestPath, 'utf8'), tamperedText);
  assert.equal(
    JSON.parse(readFileSync(registryPath, 'utf8')).packs.find((p: { id: string }) => p.id === 'ext-pack').sha256,
    originalPin,
  );

  assert.equal((await invoke('pack', 'remove', 'ext-pack', '--cwd', cwd, '--home', home)).code, 0);

  const inRepoPackDir = join(cwd, 'repo-pack');
  mkdirSync(inRepoPackDir);
  const inRepoManifestPath = join(inRepoPackDir, 'svega-pack.json');
  const inRepoOriginal = JSON.stringify({ version: 1, id: 'in-repo-pack', name: 'In Repo', scope: 'project' }, null, 2) + '\n';
  writeFileSync(inRepoManifestPath, inRepoOriginal);
  assert.equal((await invoke('pack', 'add', './repo-pack', '--cwd', cwd, '--home', home)).code, 0);

  const currentReg = JSON.parse(readFileSync(registryPath, 'utf8'));
  currentReg.packs.push({
    id: 'remote-pack',
    source: 'https://example.test/packs/org.tgz',
    scope: 'org',
    sha256: 'b'.repeat(64),
    addedAt: '2026-01-01T00:00:00.000Z',
  });
  writeFileSync(registryPath, JSON.stringify(currentReg, null, 2) + '\n');

  const trustPath = join(home, '.config', 'svega', 'trust.json');
  const trustExistedBefore = existsSync(trustPath);
  const upgradeSkip = await invoke('upgrade', '--apply', '--all-packs', '--cwd', cwd, '--home', home, '--json');
  assert.equal(upgradeSkip.code, 1);
  const skipData = JSON.parse(upgradeSkip.stdout);
  assert.equal(skipData.outcome, 'needs-attention');
  const skippedIds = (skipData.skipped as { target: string }[]).map((s) => s.target);
  assert.ok(skippedIds.includes('in-repo-pack'));
  assert.ok(skippedIds.includes('remote-pack'));
  assert.equal(readFileSync(inRepoManifestPath, 'utf8'), inRepoOriginal);
  assert.equal(existsSync(trustPath), trustExistedBefore);

  assert.equal((await invoke('pack', 'remove', 'in-repo-pack', '--cwd', cwd, '--home', home)).code, 0);
  assert.equal((await invoke('pack', 'remove', 'remote-pack', '--cwd', cwd, '--home', home)).code, 0);

  const minVersionDir = join(root, 'future-min-pack');
  mkdirSync(minVersionDir);
  writeFileSync(join(minVersionDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    minVegaVersion: '99.0.0',
    id: 'future-min',
    name: 'Future Min',
    scope: 'team',
  }, null, 2) + '\n');
  assert.equal((await invoke('pack', 'add', minVersionDir, '--cwd', cwd, '--home', home)).code, 0);

  const explainFuture = await invoke('pack', 'explain', '--cwd', cwd, '--home', home);
  assert.equal(explainFuture.code, 1);
  assert.match(explainFuture.stderr, /requires svega >= 99\.0\.0/);

  const checkFuture = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(checkFuture.code, 1);
  assert.match(checkFuture.stderr, /requires svega >= 99\.0\.0/);

  const upgradeFuture = await invoke('upgrade', '--cwd', cwd, '--home', home, '--json');
  assert.equal(upgradeFuture.code, 0, upgradeFuture.stderr);
  assert.ok((JSON.parse(upgradeFuture.stdout).findings as { code: string }[])
    .some((f) => f.code === 'pack-min-version-unsatisfied'));

  const futureSchemaDir = join(root, 'future-schema');
  mkdirSync(futureSchemaDir);
  const futureSchemaFile = join(futureSchemaDir, 'svega-pack.json');
  const futureSchemaText = JSON.stringify({ version: 99, id: 'future-schema', name: 'Future Schema', scope: 'team' }) + '\n';
  writeFileSync(futureSchemaFile, futureSchemaText);
  const migrateFuture = await invoke('pack', 'migrate', futureSchemaDir, '--apply', '--cwd', cwd, '--home', home);
  assert.equal(migrateFuture.code, 1);
  assert.match(migrateFuture.stderr, /newer than this svega supports/);
  assert.equal(readFileSync(futureSchemaFile, 'utf8'), futureSchemaText);
});
