import assert from 'node:assert/strict';
import test from 'node:test';
import type { Dependency } from './architecture-dependency.js';
import { forbiddenEdge } from './architecture-edge.js';
import type { ArchitecturePolicy } from './architecture-policy.js';

const policy: ArchitecturePolicy = {
  modules: [
    { id: 'app', root: 'src/app', allow: ['core'] },
    { id: 'core', root: 'src/core', allow: [] },
    { id: 'internal', root: 'src/core/internal', allow: [] },
  ],
  retired: [],
};

function dependency(file: string, target: string, overrides: Partial<Dependency> = {}): Dependency {
  return { file, target, specifier: './x.js', line: 3, column: 7, bindings: [], wholeFile: false, ...overrides };
}

test('forbiddenEdge reports the exact finding without introduced', () => {
  assert.deepStrictEqual(forbiddenEdge(policy, dependency('src/core/a.ts', 'src/app/b.ts', { specifier: '../app/b.js' })), {
    ruleId: 'architecture/forbidden-edge',
    file: 'src/core/a.ts',
    line: 3,
    column: 7,
    message: 'Module "core" must not depend on module "app" (imports "../app/b.js").',
    fixHint: 'Route the dependency through an allowed module or add "app" to "core".allow in the policy.',
  });
});

test('forbiddenEdge applies allow in the source direction only', () => {
  assert.equal(forbiddenEdge(policy, dependency('src/app/a.ts', 'src/core/b.ts')), undefined);
  assert.notEqual(forbiddenEdge(policy, dependency('src/core/b.ts', 'src/app/a.ts')), undefined);
});

test('forbiddenEdge accepts dependencies within one module', () => {
  assert.equal(forbiddenEdge(policy, dependency('src/core/a.ts', 'src/core/b.ts')), undefined);
});

test('forbiddenEdge assigns files to the deepest nested root', () => {
  assert.equal(
    forbiddenEdge(policy, dependency('src/core/a.ts', 'src/core/internal/b.ts'))?.message,
    'Module "core" must not depend on module "internal" (imports "./x.js").',
  );
  assert.equal(
    forbiddenEdge(policy, dependency('src/app/a.ts', 'src/core/internal/b.ts'))?.message,
    'Module "app" must not depend on module "internal" (imports "./x.js").',
  );
});

test('forbiddenEdge ignores unowned sides, including prefix siblings of a root', () => {
  for (const outside of ['scripts/a.ts', 'src/core-utils/a.ts']) {
    assert.equal(forbiddenEdge(policy, dependency(outside, 'src/app/b.ts')), undefined);
    assert.equal(forbiddenEdge(policy, dependency('src/core/b.ts', outside)), undefined);
  }
});

test('forbiddenEdge reports named and whole-file edges alike', () => {
  const named = dependency('src/core/a.ts', 'src/app/b.ts', {
    bindings: [{
      imported: 'run', local: 'run', typeOnly: false, start: 9, end: 12, oldText: 'run',
      importedSpan: [0, 3], line: 1, column: 10, editable: true,
    }],
  });
  const whole = dependency('src/core/a.ts', 'src/app/b.ts', { wholeFile: true });
  const expected = forbiddenEdge(policy, dependency('src/core/a.ts', 'src/app/b.ts'));
  assert.notEqual(expected, undefined);
  assert.deepStrictEqual(forbiddenEdge(policy, named), expected);
  assert.deepStrictEqual(forbiddenEdge(policy, whole), expected);
});
