import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, previewLanding, recordArgs } from './inverted-pyramid.test.fixture.js';

test('linked checkouts of the same policy and patch verify a shared verdict', async (t) => {
  const main = fixture(t);
  main.commit('.svega.json', JSON.stringify({
    tests: { unit: { command: 'cat "${packDir}/result.txt"' } },
    conventions: [{ id: 'result', path: 'result.txt', stage: 'any' }],
  }), 'Configure repository policy');
  main.git('switch', '-qc', 'topic');
  main.commit('result.txt', 'Verified result\n', 'Add result');
  const linked = main.checkout(join(main.root, 'linked-candidate'));
  main.git('worktree', 'add', '-q', '--detach', linked.cwd, 'HEAD');

  const record = await main.json(recordArgs('41'));
  assert.partialDeepStrictEqual(await linked.json(['verdict', 'check', '--pr', '41']), { valid: true });
  assert.partialDeepStrictEqual(await previewLanding(main, linked, '41'), { action: 'merge' });
  assert.ok(record && typeof record === 'object' && 'policyHash' in record && typeof record.policyHash === 'string');
  assert.partialDeepStrictEqual(await linked.json(recordArgs('42')), { policyHash: record.policyHash });
});
