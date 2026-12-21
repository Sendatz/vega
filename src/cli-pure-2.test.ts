import assert from 'node:assert/strict';

import { mkdirSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, invoke } from './cli-ext.test.fixture.js';

test('strict mission preparation and headless execution reject identical runner targets', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  const options = ['--cwd', cwd, '--home', home, '--prompt', 'Review the project', '--builder', 'claude', '--verifier', 'claude'];
  for (const action of ['prepare', 'run']) {
    const result = await invoke('mission', action, '--require-distinct-verifier', ...options);
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /requires an independent verifier distinct from the builder/);
  }
  assert.equal(git('worktree', 'list', '--porcelain').toString().match(/^worktree /gm)?.length, 1);
  assert.match((await invoke('mission', '--help')).stdout, /--allow-same-verifier/);
});
