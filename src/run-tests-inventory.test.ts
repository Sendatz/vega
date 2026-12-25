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

interface InventoryModule {
  readonly gitPaths: (args: readonly string[], git: (args: readonly string[]) => string) => readonly string[];
  readonly inexactTests: (targets: readonly string[], root: string) => Promise<readonly string[]>;
  readonly missingTests: (selection: Selection, root: string) => Promise<readonly string[]>;
}

const phase5 = 'dist/phase5-mutants.test.js';
const here = 'dist/here.test.js';
const portableNames = ['dir/日本語', '日付', 'f\u00fcr', ' lead'];
const posixNames = ['tab\there', 'two\nlines', '\n', '"quoted"', 'back\\slash'];
const specialNames = process.platform === 'win32' ? portableNames : [...portableNames, ...posixNames];

async function loadInventory(): Promise<InventoryModule> {
  const module: InventoryModule = await import(new URL('../scripts/test-inventory.mjs', import.meta.url).href);
  return module;
}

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
  const { missingTests } = await loadInventory();
  return missingTests({ explicit: [], changed: [], inventory: [phase5, here], ...selection }, root);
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

test('explicit and inventory targets that would run other files are reported', async (t) => {
  const { inexactTests } = await loadInventory();
  const decoys = ['dist/i.test.js', 'dist/a.test.js', 'dist/wide.test.js', 'dist/back/slash.test.js'];
  const names = ['[id]', '{a,b}', ...(process.platform === 'win32' ? [] : ['w*', 'back\\slash'])];
  const ambiguous = names.map((name) => `dist/${name}.test.js`);
  const root = createRoot(t, [phase5, ...decoys, ...ambiguous]);
  for (const file of ambiguous) assert.deepEqual(await inexactTests([file], root), [file]);
  assert.deepEqual(await inexactTests([phase5, ...decoys, ...ambiguous], root), ambiguous);
  assert.deepEqual(await inexactTests([phase5, ...decoys], root), []);
});

test('exact names, true globs and missing files are not reported as inexact', async (t) => {
  const { inexactTests } = await loadInventory();
  const files = [here, 'dist/two words.test.js', 'dist/日付.test.js', 'dist/copy (1).test.js', 'dist/{x}.test.js'];
  const root = createRoot(t, files);
  const others = ['dist/*.test.js', 'dist/{here,absent}.test.js', 'dist/[id].test.js', 'dist/missing.test.js'];
  assert.deepEqual(await inexactTests([...files, ...others], root), []);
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

test('Git lookups request NUL-separated names and keep them exact', async () => {
  const { gitPaths } = await loadInventory();
  const names = [...portableNames, ...posixNames, 'trail ', 'end\n', 'plain.ts'];
  for (const [command, ...rest] of [['diff', '--name-only', 'HEAD'], ['ls-files', '--others', '--exclude-standard']] as const) {
    const calls: (readonly string[])[] = [];
    const paths = gitPaths([command, ...rest], (args) => {
      calls.push(args);
      return names.map((name) => `${name}\0`).join('');
    });
    assert.deepEqual(paths, names);
    assert.deepEqual(calls, [[command, '-z', ...rest]]);
    assert.deepEqual(gitPaths([command, ...rest], () => ''), []);
  }
});

test('changed tests with special names are reported until they are compiled', async (t) => {
  const { gitPaths } = await loadInventory();
  const sources = specialNames.map((name) => `src/${name}.test.ts`);
  const compiled = specialNames.map((name) => `dist/${name}.test.js`);
  const root = createRoot(t, sources);
  const changed = gitPaths(['diff', '--name-only', 'HEAD'], () => [...sources, 'src/削除.test.ts', ''].join('\0'));
  assert.deepEqual(await findMissing(root, { changed }), compiled);
  assert.deepEqual(await findMissing(root, { changed, inventory: [phase5, ...compiled] }), []);
});

test('a compiled test is accepted when Git composes its decomposed file name', async (t) => {
  const compiled = 'dist/fu\u0308r.test.js';
  const root = createRoot(t, ['src/fu\u0308r.test.ts', compiled]);
  assert.deepEqual(await findMissing(root, { changed: ['src/f\u00fcr.test.ts'], inventory: [phase5, compiled] }), []);
});

test('full and changed runs require the Phase 5 test', async (t) => {
  const root = createRoot(t, [here, 'src/here.test.ts']);
  for (const changed of [[], ['src/here.test.ts']]) {
    assert.deepEqual(await findMissing(root, { changed, inventory: [here] }), [phase5]);
  }
});
