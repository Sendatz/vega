import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { approved, attempts, mission, nfc, nfd, outside, owning, stage, tracking, write } from './mission-scope.test.fixture.js';

test('denies another Unicode form when a tree tracks both spellings of an owned directory', async (t) => {
  const written: Readonly<Record<string, string>> = { base: `${nfd}/new.txt`, prepared: `${nfd}-late/new.txt` };
  let aliases = false;
  const { report } = await mission(t, {
    jobIds: ['base', 'prepared'],
    prepare: tracking(`${nfc}/one.txt`, `${nfd}/two.txt`),
    budget: owning({ base: [`${nfd}/`], prepared: [`${nfd}-late/`] }),
    build: async (cwd, jobId) => {
      await write(cwd, written[jobId] ?? '');
      if (jobId === 'base') aliases = existsSync(join(cwd, `${nfc}/new.txt`));
      else await stage(cwd, `${nfd}-late/staged.txt`);
    },
  });
  const [base, prepared] = attempts(report);
  if (aliases && process.platform === 'darwin') {
    assert.deepEqual(base, outside(`${nfc}/new.txt`, `${nfc}/two.txt`));
    assert.deepEqual(prepared, outside(`${nfc}-late/new.txt`, `${nfc}-late/staged.txt`, `${nfc}/two.txt`));
  } else assert.deepEqual([base, prepared], [approved, approved]);
});
