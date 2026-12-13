import assert from 'node:assert/strict';
import test from 'node:test';
import { isArchitectureSourcePath, isArchitectureTestPath, moduleOf } from './architecture-paths.js';
import { parseArchitecturePolicy, type ArchitecturePolicy } from './architecture-policy.js';

function policyOf(...roots: readonly string[]): ArchitecturePolicy {
  return parseArchitecturePolicy({
    modules: roots.map((root, index) => ({ id: `m${index}`, root, allow: [] })),
    retired: [],
  });
}

function ownerRoot(policy: ArchitecturePolicy, file: string): string | undefined {
  return moduleOf(policy, file)?.root;
}

test('moduleOf owns the exact root and its descendants', () => {
  const policy = policyOf('src/api');
  assert.equal(moduleOf(policy, 'src/api'), policy.modules[0]);
  assert.equal(moduleOf(policy, 'src/api/index.ts'), policy.modules[0]);
  assert.equal(moduleOf(policy, 'src/api/v1/users.ts'), policy.modules[0]);
});

test('moduleOf selects the deepest nested root in any declaration order', () => {
  for (const policy of [policyOf('src', 'src/api', 'src/api/v1'), policyOf('src/api/v1', 'src/api', 'src')]) {
    assert.equal(ownerRoot(policy, 'src/api/v1/users.ts'), 'src/api/v1');
    assert.equal(ownerRoot(policy, 'src/api/index.ts'), 'src/api');
    assert.equal(ownerRoot(policy, 'src/index.ts'), 'src');
  }
});

test('moduleOf does not give a prefix sibling to a shorter root', () => {
  assert.equal(ownerRoot(policyOf('src/api'), 'src/api2/index.ts'), undefined);
  assert.equal(ownerRoot(policyOf('src', 'src/api'), 'src/api2/index.ts'), 'src');
});

test('moduleOf returns undefined for outside paths, empty paths and empty policies', () => {
  const policy = policyOf('src/api');
  assert.equal(moduleOf(policy, 'lib/index.ts'), undefined);
  assert.equal(moduleOf(policy, 'src'), undefined);
  assert.equal(moduleOf(policy, ''), undefined);
  assert.equal(moduleOf(policyOf(), 'src/api/index.ts'), undefined);
});

test('moduleOf matches dotted roots literally and case-sensitively', () => {
  const policy = policyOf('packages/lib.v2', '.config');
  assert.equal(ownerRoot(policy, 'packages/lib.v2/index.ts'), 'packages/lib.v2');
  assert.equal(ownerRoot(policy, '.config/build.ts'), '.config');
  assert.equal(ownerRoot(policy, 'packages/libxv2/index.ts'), undefined);
  assert.equal(ownerRoot(policy, 'packages/Lib.v2/index.ts'), undefined);
  assert.equal(ownerRoot(policy, '.Config/build.ts'), undefined);
});

test('isArchitectureSourcePath accepts every script extension', () => {
  for (const extension of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
    assert.equal(isArchitectureSourcePath(`src/file${extension}`), true, extension);
  }
  assert.equal(isArchitectureSourcePath('src/types.d.ts'), true);
});

test('isArchitectureSourcePath rejects other suffixes and uppercase extensions', () => {
  for (const path of ['src/file.ts.map', 'package.json', 'src/file.TS', 'src/ts', '']) {
    assert.equal(isArchitectureSourcePath(path), false, path);
  }
});

test('isArchitectureTestPath accepts test and spec suffixes and __tests__ directories', () => {
  for (const path of ['x.test.ts', 'src/ui/x.spec.tsx', 'x.test.d.ts', '__tests__/x.js', 'src/core/__tests__/x.js']) {
    assert.equal(isArchitectureTestPath(path), true, path);
  }
});

test('isArchitectureTestPath rejects lookalike paths, case differences and missing extensions', () => {
  for (const path of [
    'src/test/x.ts',
    'x.test.ts/y.ts',
    '__tests__x/y.ts',
    'x.TEST.ts',
    'x.Spec.ts',
    '__Tests__/x.js',
    'x.test',
    'src/x.spec',
  ]) {
    assert.equal(isArchitectureTestPath(path), false, path);
  }
});
