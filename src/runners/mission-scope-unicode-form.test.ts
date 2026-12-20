import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { approved, attempts, mission, nfc, nfd, outside, owning, reported, write } from './mission-scope.test.fixture.js';

test('accepts an owned path Git reports in another Unicode form only for the same file', async (t) => {
  let aliases = false;
  const written: Readonly<Record<string, readonly string[]>> = {
    file: [`${nfd}.txt`],
    directory: [`${nfd}/a.txt`],
    case: [`${nfd}.txt`],
    sibling: [`${nfd}.txt`, `${nfd}-not.txt`],
    'file-as-directory': [`${nfd}.txt`],
  };
  const { report } = await mission(t, {
    jobIds: Object.keys(written),
    budget: owning({
      file: [`${nfd}.txt`],
      directory: [`${nfd}/`],
      case: ['Café.txt'],
      sibling: [`${nfd}.txt`],
      'file-as-directory': [`${nfd}.txt/`],
    }),
    build: async (cwd, jobId) => {
      for (const file of written[jobId] ?? []) await write(cwd, file);
      if (jobId === 'file') aliases = existsSync(join(cwd, `${nfc}.txt`));
    },
  });
  const same = (file: string) => aliases || reported(file).startsWith(nfd) ? approved : outside(reported(file));
  assert.deepEqual(attempts(report), [
    same(`${nfd}.txt`),
    same(`${nfd}/a.txt`),
    outside(reported(`${nfd}.txt`)),
    outside(reported(`${nfd}-not.txt`)),
    outside(reported(`${nfd}.txt`)),
  ]);
});
