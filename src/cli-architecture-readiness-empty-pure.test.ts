import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from './cli-architecture.test.fixture.js';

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
