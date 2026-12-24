import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

interface Selection {
  readonly explicit: readonly string[];
  readonly changed: readonly string[];
  readonly inventory: readonly string[];
}

const phase5 = 'dist/phase5-mutants.test.js';
const here = 'dist/here.test.js';

function createRoot(t: TestContext, files: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'svega-test-inventory-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of files) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
  return root;
}

async function findMissing(root: string, selection: Partial<Selection>): Promise<readonly string[]> {
  const module: { missingTests: (selection: Selection, root: string) => Promise<readonly string[]> } =
    await import(new URL('../scripts/test-inventory.mjs', import.meta.url).href);
  return module.missingTests({ explicit: [], changed: [], inventory: [phase5, here], ...selection }, root);
}

test('explicit files and matching globs are accepted without a full build', async (t) => {
  const files = [here, 'dist/nested/deep.test.js', 'dist/copy (1).test.js', 'dist/{x}.test.js', 'checks/custom.mjs'];
  const root = createRoot(t, files);
  const globs = ['dist/*.test.js', 'dist/**/deep.test.js', 'dist/{here,absent}.test.js', 'dist/her[e].test.js'];
  assert.deepEqual(await findMissing(root, { explicit: [...files, ...globs], inventory: [] }), []);
});

test('every missing explicit selection is named, alone or beside an existing file', async (t) => {
  const root = createRoot(t, [here, 'dist/folder/helper.js']);
  for (const absent of ['dist/missing.test.js', 'dist/missing-*.test.js', 'dist/folder', 'dist/fold*']) {
    for (const explicit of [[absent], [here, absent], [absent, here]]) {
      assert.deepEqual(await findMissing(root, { explicit }), [absent], explicit.join(' '));
    }
  }
  const absent = ['dist/a.test.js', 'dist/b.test.js'];
  assert.deepEqual(await findMissing(root, { explicit: ['dist/a.test.js', here, 'dist/b.test.js'] }), absent);
});

test('a file name that the runner would read as a different glob is reported', async (t) => {
  const root = createRoot(t, ['dist/[id].test.js', 'dist/i.test.js']);
  assert.deepEqual(await findMissing(root, { explicit: ['dist/[id].test.js'] }), ['dist/[id].test.js']);
});

test('a changed test that is present but not compiled is reported', async (t) => {
  const root = createRoot(t, ['src/here.test.ts', 'src/core/new.test.ts']);
  for (const changed of [['src/core/new.test.ts'], ['package.json', 'src/here.test.ts', 'src/core/new.test.ts']]) {
    assert.deepEqual(await findMissing(root, { changed }), ['dist/core/new.test.js']);
  }
});

test('compiled, deleted and non-test changes keep the existing selection', async (t) => {
  const root = createRoot(t, ['src/here.test.ts', 'src/helper.ts', 'src/here.test.fixture.ts']);
  const changed = ['src/here.test.ts', 'src/deleted.test.ts', 'src/helper.ts', 'src/here.test.fixture.ts', 'README.md'];
  assert.deepEqual(await findMissing(root, { changed }), []);
  assert.deepEqual(await findMissing(root, { changed: [] }), []);
});

test('full and changed runs require the Phase 5 test', async (t) => {
  const root = createRoot(t, [here, 'src/here.test.ts']);
  for (const changed of [[], ['src/here.test.ts']]) {
    assert.deepEqual(await findMissing(root, { changed, inventory: [here] }), [phase5]);
  }
});
