import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { seed } from './cli-task-exception-approval.test.fixture.js';

test('accepts a base ref that advanced without changing the effective base', async (t) => {
  const s = await seed(t);
  await s.fail(s.target);
  writeFileSync(join(s.fx.repo, 'trunk.txt'), 'trunk\n');
  s.fx.git(s.fx.repo, 'add', 'trunk.txt');
  s.fx.git(s.fx.repo, 'commit', '-m', 'trunk moves');
  const result = await s.approve();
  assert.equal(result.code, 0, result.stderr);
});
