import assert from 'node:assert/strict';

import { writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, invoke } from './cli-ext.test.fixture.js';

test('generic stack check runs node --check on changed JS files and skips when none changed', async (t) => {
  const { cwd, home } = fixture(t);
  const clean = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stdout, /js-syntax SKIP — no changed JS files to syntax-check/);

  writeFileSync(join(cwd, 'broken.js'), 'const x = (;\n');
  const failed = await invoke('check', '--cwd', cwd, '--home', home);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /js-syntax FAIL/);
  assert.match(failed.stdout, /broken\.js:1/);
});
