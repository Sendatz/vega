import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { approved, attempts, mission, nfc, nfd, outside, owning, tracking, write } from './mission-scope.test.fixture.js';

test('denies another Unicode form when the base tracks both spellings of the owned file', async (t) => {
  let aliases = false;
  const { report } = await mission(t, {
    prepare: tracking(`${nfc}.txt`, `${nfd}.txt`),
    budget: owning({ fix: [`${nfd}.txt`] }),
    build: async (cwd) => {
      await write(cwd, `${nfd}.txt`, 'changed\n');
      aliases = existsSync(join(cwd, `${nfc}.txt`)) && process.platform === 'darwin';
    },
  });
  assert.deepEqual(attempts(report), [aliases ? outside(`${nfc}.txt`) : approved]);
});
