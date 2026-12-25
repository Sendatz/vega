import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { reviewed, SPELLINGS } from './cli-pr-preview-ci.test.fixture.js';

test('missing verdicts, dependent reviews, and other impacts do not read required CI', async (t) => {
  const { fx, gh } = await reviewed(t, '42');
  const options = gh.options({ repoReadable: false });
  for (const spelling of SPELLINGS) {
    const missing = await fx.run([...spelling, '--pr', '43', '--json'], options);
    assert.equal(missing.code, 1, missing.stderr);
    assert.partialDeepStrictEqual(JSON.parse(missing.stdout), { action: 'blocked-no-verdict' });
    const stack = await fx.run([...spelling, '--pr', '42', '--stacked'], options);
    assert.equal(stack.code, 0, stack.stderr);
    assert.match(stack.stdout, /^Review valid for dependent PR\.\nTrunk impact: merge$/m);
  }
  fx.git(fx.repo, 'checkout', 'main');
  writeFileSync(join(fx.repo, 'app.js'), 'export const value = 3;\n');
  fx.git(fx.repo, 'commit', '-am', 'advance trunk');
  fx.git(fx.repo, 'checkout', 'topic');
  for (const spelling of SPELLINGS) {
    const moved = await fx.run([...spelling, '--pr', '42', '--json'], options);
    assert.equal(moved.code, 1, moved.stderr);
    assert.partialDeepStrictEqual(JSON.parse(moved.stdout), { action: 'rebase-required' });
  }
  assert.deepEqual(gh.calls(), []);
});
