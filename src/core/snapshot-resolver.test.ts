import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshotResolver } from './snapshot-resolver.js';

const resolveIn = (...files: string[]) => createSnapshotResolver(new Set(files));

test('a relative .js specifier resolves to the tracked TypeScript source', () => {
  assert.equal(resolveIn('src/use.ts', 'src/lib.ts')('src/use.ts', './lib.js'), 'src/lib.ts');
});

test('a directory index and a parent-relative sibling resolve', () => {
  const resolve = resolveIn('src/a/use.ts', 'src/a/dir/index.ts', 'src/b/sibling.ts');
  assert.equal(resolve('src/a/use.ts', './dir'), 'src/a/dir/index.ts');
  assert.equal(resolve('src/a/use.ts', '../b/sibling.js'), 'src/b/sibling.ts');
});

test("a segment named '..name' stays inside the repository", () => {
  assert.equal(resolveIn('use.ts', '..name/lib.ts')('use.ts', './..name/lib.js'), '..name/lib.ts');
});

test('a specifier that escapes the repository root is refused', () => {
  const resolve = resolveIn('src/use.ts', 'outside.ts', '../outside.ts');
  assert.equal(resolve('src/use.ts', '../../outside.js'), undefined);
  assert.equal(resolve('src/use.ts', '../..'), undefined);
});

test('absolute, bare and absent specifiers are undefined', () => {
  const resolve = resolveIn('src/use.ts', 'src/lib.ts', 'node_modules/pkg/index.ts');
  assert.equal(resolve('src/use.ts', '/src/lib.js'), undefined);
  assert.equal(resolve('src/use.ts', 'pkg'), undefined);
  assert.equal(resolve('src/use.ts', 'src/lib.js'), undefined);
  assert.equal(resolve('src/use.ts', './missing.js'), undefined);
});

test('a file on disk outside the supplied set never resolves', () => {
  // src/core/snapshot-resolver.ts exists in the checkout the tests run from.
  assert.equal(resolveIn('src/core/use.ts')('src/core/use.ts', './snapshot-resolver.js'), undefined);
});

test('TypeScript source wins over JavaScript on the same path', () => {
  assert.equal(resolveIn('src/lib.js', 'src/lib.ts')('src/use.ts', './lib.js'), 'src/lib.ts');
  assert.equal(resolveIn('src/lib.js')('src/use.ts', './lib.js'), 'src/lib.js');
});

test('disjoint snapshots resolve the same input independently', () => {
  const ts = resolveIn('src/lib.ts');
  const index = resolveIn('src/lib/index.ts');
  const empty = resolveIn();
  assert.equal(ts('src/use.ts', './lib'), 'src/lib.ts');
  assert.equal(index('src/use.ts', './lib'), 'src/lib/index.ts');
  assert.equal(empty('src/use.ts', './lib'), undefined);
  assert.equal(ts('src/use.ts', './lib'), 'src/lib.ts');
});
