import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, modules } from './cli-architecture.test.fixture.js';

test('readiness counts repository architecture and locked organization architecture as configured gates', async (t) => {
  const { invoke, readiness, root, write } = fixture(t);
  const repository = await readiness();
  assert.equal(repository.level, 'custom-configured');
  assert.ok(repository.gate.effective.includes('architecture'));
  assert.ok(!repository.gaps.some(({ id }) => id === 'no-project-checks'));

  write('.svega.json', '{}');
  assert.equal((await readiness()).level, 'built-in-only');
  const pack = join(root, 'org-pack');
  mkdirSync(pack);
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'acme-org', name: 'Acme', scope: 'org', architecture: { modules, enforce: 'locked' },
  }));
  const added = await invoke('pack', 'add', pack);
  assert.equal(added.code, 0, added.stderr);
  const locked = await readiness();
  assert.equal(locked.level, 'shared-rules-locked');
  assert.ok(locked.gate.effective.includes('architecture'));
});

test('readiness reports advisory repository architecture as a configured gate', async (t) => {
  const { readiness } = fixture(t, 'advisory');
  const report = await readiness();
  assert.equal(report.level, 'custom-configured');
  assert.ok(report.gate.effective.includes('architecture'));
});

test('readiness ignores repository and locked organization architecture without modules', async (t) => {
  const { invoke, readiness, root, write } = fixture(t);
  const empty = { modules: [] };
  const assertUnconfigured = async () => {
    const report = await readiness();
    assert.equal(report.level, 'built-in-only');
    assert.ok(!report.gate.effective.includes('architecture'));
    assert.ok(report.gaps.some(({ id }) => id === 'no-project-checks'));
  };
  write('.svega.json', JSON.stringify({ architecture: empty }));
  await assertUnconfigured();

  write('.svega.json', '{}');
  const pack = join(root, 'org-pack');
  mkdirSync(pack);
  const manifest = { version: 1, id: 'acme-org', name: 'Acme', scope: 'org', architecture: { ...empty, enforce: 'locked' } };
  writeFileSync(join(pack, 'svega-pack.json'), JSON.stringify(manifest));
  const added = await invoke('pack', 'add', pack);
  assert.equal(added.code, 0, added.stderr);
  await assertUnconfigured();

  write('.svega.json', JSON.stringify({ filePatternChecks: [{ id: 'no-fixme', pattern: 'FIXME', reason: 'Fix before merge' }] }));
  const withPattern = await readiness();
  assert.equal(withPattern.level, 'custom-configured');
  assert.ok(!withPattern.gate.effective.includes('architecture'));
});
