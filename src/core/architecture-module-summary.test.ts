import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeModules } from './architecture-module-summary.js';
import type { ArchitecturePolicy } from './architecture-policy.js';

function policyOf(...modules: readonly (readonly [id: string, root: string])[]): ArchitecturePolicy {
  return { modules: modules.map(([id, root]) => ({ id, root, allow: [] })), retired: [] };
}

function factsOf(exports: readonly string[], ...targets: readonly string[]) {
  return {
    exports: new Map(exports.map((name) => [name, {}])),
    dependencies: targets.map((target) => ({ target })),
  };
}

test('summarizeModules lists every module in policy order, including empty ones', () => {
  const policy = policyOf(['z', 'src/z'], ['a', 'src/a']);
  assert.deepEqual(summarizeModules(policy, new Map()), [
    { id: 'z', root: 'src/z', files: 0, exports: 0, dependsOn: [] },
    { id: 'a', root: 'src/a', files: 0, exports: 0, dependsOn: [] },
  ]);
});

test('summarizeModules counts files and exports under the longest owning root and ignores unowned sources', () => {
  const policy = policyOf(['outer', 'src'], ['inner', 'src/inner']);
  const facts = new Map([
    ['src/a.ts', factsOf(['one', 'two'])],
    ['src/b.ts', factsOf([])],
    ['src/inner/c.ts', factsOf(['three', 'four', 'five'])],
    ['scripts/d.ts', factsOf(['six'], 'src/a.ts')],
    ['srcother/e.ts', factsOf(['seven'])],
  ]);
  assert.deepEqual(summarizeModules(policy, facts), [
    { id: 'outer', root: 'src', files: 2, exports: 2, dependsOn: [] },
    { id: 'inner', root: 'src/inner', files: 1, exports: 3, dependsOn: [] },
  ]);
});

test('summarizeModules lists each other owned dependency once in lexical order', () => {
  const policy = policyOf(['app', 'src/app'], ['z', 'src/z'], ['a', 'src/a'], ['B', 'src/b']);
  const facts = new Map([
    ['src/app/one.ts', factsOf([], 'src/z/x.ts', 'src/app/two.ts', 'node:fs', 'src/a/x.ts', 'src/a/y.ts')],
    ['src/app/two.ts', factsOf([], 'src/z/y.ts', 'src/b/x.ts', 'vendor/x.ts')],
  ]);
  assert.deepEqual(summarizeModules(policy, facts)[0], {
    id: 'app', root: 'src/app', files: 2, exports: 0, dependsOn: ['B', 'a', 'z'],
  });
});

test('summarizeModules resolves a dependency target to its longest owning root', () => {
  const policy = policyOf(['outer', 'src'], ['inner', 'src/inner']);
  const facts = new Map([
    ['src/a.ts', factsOf([], 'src/inner/absent.ts')],
    ['src/inner/b.ts', factsOf([], 'src/absent.ts')],
  ]);
  assert.deepEqual(summarizeModules(policy, facts).map((summary) => summary.dependsOn), [['inner'], ['outer']]);
});

test('summarizeModules is independent of fact order and leaves its inputs unchanged', () => {
  const policy = policyOf(['b', 'src/b'], ['a', 'src/a']);
  const entries = [
    ['src/b/one.ts', factsOf(['one'], 'src/a/one.ts')],
    ['src/a/one.ts', factsOf(['two'], 'src/b/one.ts')],
    ['src/b/two.ts', factsOf([], 'src/a/one.ts')],
  ] as const;
  const facts = new Map(entries);
  const policyBefore = structuredClone(policy);
  const entriesBefore = structuredClone([...facts]);

  const forward = summarizeModules(policy, facts);

  assert.deepEqual(forward, [
    { id: 'b', root: 'src/b', files: 2, exports: 1, dependsOn: ['a'] },
    { id: 'a', root: 'src/a', files: 1, exports: 1, dependsOn: ['b'] },
  ]);
  assert.deepEqual(summarizeModules(policy, new Map([...entries].reverse())), forward);
  assert.deepEqual(policy, policyBefore);
  assert.deepEqual([...facts], entriesBefore);
});
