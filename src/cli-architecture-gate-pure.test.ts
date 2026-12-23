import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, forbidden } from './cli-architecture.test.fixture.js';

test('check passes a clean tree and fails an uncommitted forbidden import within the selected files', async (t) => {
  const { check, write } = fixture(t);
  const clean = await check();
  assert.deepEqual([clean.code, clean.report.status, clean.architecture.status], [0, 'pass', 'pass']);

  write('src/core/added.js', forbidden);
  const failed = await check();
  assert.deepEqual([failed.code, failed.report.status, failed.architecture.status], [1, 'fail', 'fail']);
  assert.deepEqual(failed.architecture.blocking.map(({ ruleId, file }) => [ruleId, file]), [
    ['architecture/forbidden-edge', 'src/core/added.js'],
  ]);

  const unrelated = await check('--files', 'src/ui/view.js');
  assert.deepEqual([unrelated.code, unrelated.architecture.status, unrelated.architecture.blocking], [0, 'pass', []]);
  const selected = await check('--files', 'src/core/added.js');
  assert.deepEqual([selected.code, selected.architecture.blocking.length], [1, 1]);
});

test('check grandfathers a base architecture violation unless the run is full', async (t) => {
  const { check, commit, write } = fixture(t);
  write('src/core/added.js', forbidden);
  commit();
  const ratcheted = await check();
  assert.deepEqual([ratcheted.code, ratcheted.architecture.suppressedBaselineCount], [0, 1]);
  const full = await check('--full');
  assert.deepEqual([full.code, full.architecture.status], [1, 'fail']);
});

test('check reports advisory architecture violations without failing', async (t) => {
  const { check, write } = fixture(t, 'advisory');
  write('src/core/added.js', forbidden);
  const advised = await check();
  assert.deepEqual([advised.code, advised.architecture.status, advised.architecture.blocking], [0, 'pass', []]);
  assert.ok(advised.report.advisories.includes(
    'Architecture advisory: 1 new architecture violation(s) detected (enforce: advisory).',
  ));
  const unrelated = await check('--files', 'src/ui/view.js');
  assert.deepEqual(unrelated.report.advisories.filter((line) => line.startsWith('Architecture')), []);
});
