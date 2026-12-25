import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

interface Selection {
  readonly explicit: readonly string[];
  readonly changed: readonly string[];
  readonly inventory: readonly string[];
}

interface UnpairedTests {
  readonly missing: readonly string[];
  readonly extra: readonly string[];
}

interface InventoryModule {
  readonly isSamePath: (left: string, right: string) => Promise<boolean>;
  readonly isSameProject: (left: string, right: string) => Promise<boolean>;
  readonly unpairedTests: (inventory: readonly string[], root: string) => Promise<UnpairedTests>;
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

async function findUnpaired(t: TestContext, sources: readonly string[], inventory: readonly string[]): Promise<UnpairedTests> {
  const { unpairedTests } = await loadInventory();
  const root = createRoot(t, [...sources, ...inventory]);
  const unpaired = await unpairedTests(inventory, root);
  for (const file of [...sources, ...inventory]) assert.ok(existsSync(join(root, file)), file);
  return unpaired;
}

async function whileUnreadable(
  t: TestContext, method: 'readdir' | 'stat', target: string, run: () => Promise<void>, code = 'EIO',
): Promise<void> {
  const original = fsPromises[method];
  const mocked = t.mock.method(fsPromises, method, (...args: unknown[]): unknown => (
    args[0] === target
      ? Promise.reject(Object.assign(new Error(`${code}: ${method} failed`), { code }))
      : Reflect.apply(original, fsPromises, args)
  ));
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

function cannotRead(path: string): (error: unknown) => boolean {
  return (error) => error instanceof Error && error.message.startsWith(`cannot read ${path}: `);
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

test('sources and compiled tests with the same paths are paired', async (t) => {
  const names = ['phase5-mutants', 'here', 'nested/deep', 'nested/here', ...specialNames];
  const sources = names.map((name) => `src/${name}.test.ts`);
  const compiled = names.map((name) => `dist/${name}.test.js`);
  assert.deepEqual(await findUnpaired(t, sources, compiled), { missing: [], extra: [] });
});

test('every missing and extra compiled test is named, even when the totals match', async (t) => {
  const old = 'dist/nested/old.test.js';
  const renamed = 'dist/nested/renamed.test.js';
  const sources = ['src/here.test.ts', 'src/nested/renamed.test.ts'];
  assert.deepEqual(await findUnpaired(t, sources, [here, old]), { missing: [renamed], extra: [old] });
  assert.deepEqual(await findUnpaired(t, sources, [here, old, renamed]), { missing: [], extra: [old] });
  assert.deepEqual(await findUnpaired(t, sources, [here]), { missing: [renamed], extra: [] });
  assert.deepEqual(
    await findUnpaired(t, ['src/b.test.ts', 'src/a.test.ts'], ['dist/c.test.js', 'dist/d.test.js']),
    { missing: ['dist/a.test.js', 'dist/b.test.js'], extra: ['dist/c.test.js', 'dist/d.test.js'] },
  );
});

test('missing and extra compiled tests with special names are named exactly', async (t) => {
  const sources = specialNames.map((name) => `src/new/${name}.test.ts`);
  const missing = specialNames.map((name) => `dist/new/${name}.test.js`).sort();
  const extra = specialNames.map((name) => `dist/old/${name}.test.js`);
  assert.deepEqual(await findUnpaired(t, sources, extra), { missing, extra });
});

test('helpers, fixtures and folders are not sources of compiled tests', async (t) => {
  const others = ['src/helper.ts', 'src/here.test.fixture.ts', 'src/folder.test.ts/note.txt'];
  const folder = 'dist/folder.test.js';
  assert.deepEqual(await findUnpaired(t, ['src/here.test.ts', ...others], [here]), { missing: [], extra: [] });
  assert.deepEqual(await findUnpaired(t, ['src/here.test.ts', ...others], [here, folder]), { missing: [], extra: [folder] });
});

test('names that differ only in case are not paired', async (t) => {
  assert.deepEqual(
    await findUnpaired(t, ['src/Case.test.ts'], ['dist/case.test.js']),
    { missing: ['dist/Case.test.js'], extra: ['dist/case.test.js'] },
  );
});

test('composed and decomposed names are paired only where they open the same file', async (t) => {
  const { unpairedTests } = await loadInventory();
  const composed = 'dist/f\u00fcr.test.js';
  const decomposed = 'dist/fu\u0308r.test.js';
  const root = createRoot(t, ['src/fu\u0308r.test.ts', composed]);
  const expected = existsSync(join(root, decomposed))
    ? { missing: [], extra: [] }
    : { missing: [decomposed], extra: [composed] };
  assert.deepEqual(await unpairedTests([composed], root), expected);
});

test('only an existing path that opens the same entry is the same path', async (t) => {
  const { isSamePath } = await loadInventory();
  const root = createRoot(t, [here, 'src/here.test.ts']);
  assert.equal(await isSamePath(root, `${root}/src/..`), true);
  assert.equal(await isSamePath(root, join(root, 'src')), false);
  assert.equal(await isSamePath(join(root, 'absent'), join(root, 'absent')), false);
});

test('a source that cannot be inspected is an error, not a missing source', async (t) => {
  const { unpairedTests } = await loadInventory();
  const root = createRoot(t, [here, 'src/here.test.ts', 'src/gap.test.ts']);
  const gap = join(root, 'src', 'gap.test.ts');
  await whileUnreadable(t, 'stat', gap, async () => {
    await assert.rejects(unpairedTests([here], root), cannotRead(gap));
  });
  assert.deepEqual(await unpairedTests([here], root), { missing: ['dist/gap.test.js'], extra: [] });
});

test('a source link that leads only to itself is an error', async (t) => {
  const { unpairedTests } = await loadInventory();
  const root = createRoot(t, [here, 'src/here.test.ts']);
  const loop = join(root, 'src', 'loop.test.ts');
  symlinkSync(loop, loop, 'junction');
  await assert.rejects(unpairedTests([here], root), cannotRead(loop));
});

test('a source folder that cannot be listed is an error, not an empty folder', async (t) => {
  const { unpairedTests } = await loadInventory();
  const deep = 'dist/nested/deep.test.js';
  const root = createRoot(t, ['src/here.test.ts', 'src/nested/deep.test.ts', 'src/node_modules/skipped.js']);
  for (const folder of [join(root, 'src'), join(root, 'src', 'nested')]) {
    await whileUnreadable(t, 'readdir', folder, async () => {
      await assert.rejects(unpairedTests([here, deep], root), cannotRead(folder));
    });
  }
  await whileUnreadable(t, 'readdir', join(root, 'src', 'node_modules'), async () => {
    assert.deepEqual(await unpairedTests([here, deep], root), { missing: [], extra: [] });
  });
});

test('every compiled test is extra when the source folder is absent', async (t) => {
  assert.deepEqual(await findUnpaired(t, [], [here]), { missing: [], extra: [here] });
});

test('a path that cannot be inspected is an error, not a different path', async (t) => {
  const { isSamePath } = await loadInventory();
  const root = createRoot(t, ['src/here.test.ts']);
  const source = join(root, 'src');
  await whileUnreadable(t, 'stat', root, async () => {
    for (const [left, right] of [[root, root], [root, source], [source, root]] as const) {
      await assert.rejects(isSamePath(left, right), cannotRead(root));
    }
  });
  const invalid = `${root}\0`;
  await assert.rejects(isSamePath(root, invalid), cannotRead(invalid));
  assert.equal(await isSamePath(root, root), true);
});

test('a project folder that cannot be found is an error, not a different project', async (t) => {
  const { isSameProject } = await loadInventory();
  const root = createRoot(t, ['other/file']);
  const other = join(root, 'other');
  assert.equal(await isSameProject(root, `${other}/..`), true);
  assert.equal(await isSameProject(root, other), false);
  for (const code of ['ENOENT', 'ENOTDIR', 'EIO']) {
    await whileUnreadable(t, 'stat', root, async () => {
      for (const [left, right] of [[root, root], [root, other], [other, root]] as const) {
        await assert.rejects(isSameProject(left, right), cannotRead(root), code);
      }
    }, code);
  }
  for (const absent of [join(root, 'absent'), join(other, 'file', 'below')]) {
    await assert.rejects(isSameProject(absent, root), cannotRead(absent));
    await assert.rejects(isSameProject(root, absent), cannotRead(absent));
  }
});

test('a source that disappears while sources are listed is an error', async (t) => {
  const { unpairedTests } = await loadInventory();
  const root = createRoot(t, ['src/here.test.ts', 'src/nested/deep.test.ts']);
  const nested = join(root, 'src', 'nested');
  for (const [method, target] of [['readdir', nested], ['stat', join(nested, 'deep.test.ts')]] as const) {
    await whileUnreadable(t, method, target, async () => {
      await assert.rejects(unpairedTests([here], root), cannotRead(target));
    }, 'ENOENT');
  }
});

test('a source link with no target is an error', async (t) => {
  const { unpairedTests } = await loadInventory();
  const root = createRoot(t, ['src/here.test.ts']);
  const broken = join(root, 'src', 'broken.test.ts');
  symlinkSync(join(root, 'absent'), broken, 'junction');
  await assert.rejects(unpairedTests([here], root), cannotRead(broken));
});

test('hidden, installed and linked folders are not searched for sources', async (t) => {
  const { unpairedTests } = await loadInventory();
  const skipped = ['.a.test.ts', '.hidden/b.test.ts', 'nested/.hidden/c.test.ts', 'nested/node_modules/d.test.ts'];
  const root = createRoot(t, [
    ...skipped.map((name) => `src/${name}`), 'src/outer.test.ts/inner.test.ts', 'other/linked.test.ts',
  ]);
  for (const link of ['folder', 'folder.test.ts']) {
    symlinkSync(join(root, 'other'), join(root, 'src', link), 'junction');
  }
  assert.deepEqual(await unpairedTests([], root), { missing: ['dist/outer.test.ts/inner.test.js'], extra: [] });
});

test('the case of a source suffix matters only where the runner globs respect case', async (t) => {
  const foldsCase = process.platform === 'darwin' || process.platform === 'win32';
  const missing = foldsCase ? ['dist/upper.TEST.js'] : [];
  assert.deepEqual(await findUnpaired(t, ['src/upper.TEST.ts'], []), { missing, extra: [] });
});

test('full and changed runs require the Phase 5 test', async (t) => {
  const root = createRoot(t, [here, 'src/here.test.ts']);
  for (const changed of [[], ['src/here.test.ts']]) {
    assert.deepEqual(await findMissing(root, { changed, inventory: [here] }), [phase5]);
  }
});
