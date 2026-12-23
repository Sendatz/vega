import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { attempts, blocked, mission, move, owning, write } from './mission-scope.test.fixture.js';

test('blocks untracked, nested, removed and lookalike paths outside literal job ownership', async (t) => {
  const { report, reviewed } = await mission(t, {
    base: ['src/keep.ts', 'app/[id]/page.tsx', 'app/i/page.tsx'],
    budget: owning({ fix: ['lib', 'docs/', 'notes/', 'app/[id]/page.tsx', 'src\\keep.ts', 'Case.txt'] }),
    build: async (cwd) => {
      for (const file of [
        'lib/deep/new.ts', 'docs/nested/guide.md', 'app/[id]/page.tsx', 'app/i/page.tsx',
        'lib\\evil.ts', 'libx.ts', 'notes', 'src/keep.ts', 'case.txt',
      ]) await write(cwd, file, 'changed\n');
      await rm(join(cwd, 'tracked.txt'));
    },
  });
  assert.equal(report.status, 'fail');
  assert.deepEqual(attempts(report), [blocked(
    'app/i/page.tsx: not-allowed', 'case.txt: not-allowed', ...(process.platform === 'win32' ? [] : ['lib\\evil.ts: not-allowed']), 'libx.ts: not-allowed',
    'notes: not-allowed', 'src/keep.ts: not-allowed', 'tracked.txt: not-allowed',
  )]);
  assert.deepEqual(reviewed, []);
});

test('blocks the unowned side of a rename in either direction', async (t) => {
  const { report, reviewed } = await mission(t, {
    base: ['owned/leaving.txt', 'other/arriving.txt'],
    budget: owning({ fix: ['owned/'] }),
    build: async (cwd) => {
      await move(cwd, 'owned/leaving.txt', 'other/left.txt');
      await move(cwd, 'other/arriving.txt', 'owned/arrived.txt');
    },
  });
  assert.deepEqual(attempts(report), [blocked('other/arriving.txt: not-allowed', 'other/left.txt: not-allowed')]);
  assert.deepEqual(reviewed, []);
});
