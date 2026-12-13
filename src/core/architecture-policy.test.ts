import assert from 'node:assert/strict';
import test from 'node:test';
import { ArchitecturePolicyError, parseArchitecturePolicy } from './architecture-policy.js';

function assertIssues(input: unknown, expected: readonly string[]): void {
  assert.throws(() => parseArchitecturePolicy(input), (error: unknown) => {
    assert.ok(error instanceof ArchitecturePolicyError);
    assert.equal(error.name, 'ArchitecturePolicyError');
    assert.deepEqual(error.issues, expected);
    assert.equal(error.message, `Invalid architecture policy: ${expected.join('; ')}`);
    return true;
  });
}

function moduleEntry(id: string, root: string, allow: readonly string[] = []): Record<string, unknown> {
  return { id, root, allow };
}

test('parseArchitecturePolicy returns nested roots, dotted names and retired mappings', () => {
  const policy = {
    modules: [
      { id: 'app', root: 'src', allow: ['app.core', '@scope:lib_1-x'] },
      { id: 'app.core', root: 'src/core', allow: [] },
      { id: '@scope:lib_1-x', root: 'packages/lib.v2/src/..hidden', allow: ['app.core'] },
    ],
    retired: [
      { module: 'app.core', export: 'oldName', replacement: 'newName' },
      { module: 'app', export: 'oldName', replacement: 'ns.newName' },
    ],
  };

  assert.deepEqual(parseArchitecturePolicy(JSON.parse(JSON.stringify(policy))), policy);
});

test('parseArchitecturePolicy accepts empty arrays and null-prototype records', () => {
  assert.deepEqual(parseArchitecturePolicy({ modules: [], retired: [] }), { modules: [], retired: [] });
  const input: unknown = Object.assign(Object.create(null), { modules: [], retired: [] });
  assert.deepEqual(parseArchitecturePolicy(input), { modules: [], retired: [] });
});

test('parseArchitecturePolicy rejects input that is not a plain object', () => {
  for (const input of [undefined, null, 1, 'policy', true, [], new Map(), new Date(0)]) {
    assertIssues(input, ['policy must be an object']);
  }
});

test('parseArchitecturePolicy rejects missing arrays and unknown policy keys', () => {
  assertIssues({ modules: {}, extra: 1 }, [
    'policy has unknown key "extra"',
    'policy.modules must be an array',
    'policy.retired must be an array',
  ]);
});

test('parseArchitecturePolicy rejects malformed entries in declaration order', () => {
  assertIssues({
    modules: [
      null,
      { id: ' app', root: '', allow: 'core', extra: true },
      { id: 'bad id', root: 'src', allow: [''] },
      { id: 'n', root: 'lib', allow: [1] },
    ],
    retired: [
      [],
      { module: 1, export: 'a ', replacement: '', extra: true },
    ],
  }, [
    'modules[0] must be an object',
    'modules[1] has unknown key "extra"',
    'modules[1].id must be a non-empty string without surrounding whitespace',
    'modules[1].root must be a non-empty string without surrounding whitespace',
    'modules[1].allow must be an array of non-empty strings',
    'modules[2].id contains unsupported characters',
    'modules[2].allow must be an array of non-empty strings',
    'modules[3].allow must be an array of non-empty strings',
    'retired[0] must be an object',
    'retired[1] has unknown key "extra"',
    'retired[1].module must be a non-empty string without surrounding whitespace',
    'retired[1].export must be a non-empty string without surrounding whitespace',
    'retired[1].replacement must be a non-empty string without surrounding whitespace',
  ]);
});

test('parseArchitecturePolicy rejects bad root path segments', () => {
  const separators = 'must use "/" separators';
  const relative = 'must be relative to the repository root';
  const trailing = 'must not end with "/"';
  const segments = 'must not contain empty, "." or ".." segments';
  const cases: readonly (readonly [string, string])[] = [
    ['src\\core', separators],
    ['/src', relative],
    ['src/', trailing],
    ['src//core', segments],
    ['.', segments],
    ['./src', segments],
    ['src/./core', segments],
    ['..', segments],
    ['src/../core', segments],
  ];
  for (const [root, problem] of cases) {
    assertIssues({ modules: [moduleEntry('app', root)], retired: [] }, [`modules[0].root ${problem}`]);
  }
});

test('parseArchitecturePolicy accumulates duplicate, reference and retirement issues in order', () => {
  assertIssues({
    modules: [
      moduleEntry('a', 'src/a', ['b', 'b', 'b', 'a', 'ghost']),
      moduleEntry('b', 'src/b'),
      moduleEntry('a', 'src/b'),
      moduleEntry('a', 'src/b'),
    ],
    retired: [
      { module: 'ghost', export: 'x', replacement: 'x' },
      { module: 'b', export: 'y', replacement: 'z' },
      { module: 'b', export: 'y', replacement: 'w' },
      { module: 'b', export: 'y', replacement: 'v' },
    ],
  }, [
    'retired[0].replacement must differ from export',
    'duplicate module id "a"',
    'duplicate module root "src/b"',
    'module "a" lists "b" twice in allow',
    'module "a" must not allow itself',
    'module "a" allows unknown module "ghost"',
    'retired export "x" names unknown module "ghost"',
    'duplicate retired entry "b#y"',
  ]);
});
