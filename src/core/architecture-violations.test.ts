import assert from 'node:assert/strict';
import test from 'node:test';
import { collectSnapshotFacts } from './architecture-facts.js';
import type { ArchitecturePolicy, RetiredExport } from './architecture-policy.js';
import { detectViolations } from './architecture-violations.js';

function policyOf(retired: RetiredExport[], allow: string[] = []): ArchitecturePolicy {
  return {
    modules: [{ id: 'app', root: 'src/app', allow }, { id: 'lib', root: 'src/lib', allow: [] }],
    retired,
  };
}

const retireOld: RetiredExport = { module: 'lib', export: 'old', replacement: 'next' };

function detect(policy: ArchitecturePolicy, sources: Record<string, string>) {
  return detectViolations(policy, collectSnapshotFacts(new Map(Object.entries(sources))));
}

const lib = 'export const old = 1;\nexport const next = 2;';
const importOld = "import { old } from '../lib/index.js';";

test('one dependency reports its forbidden edge before its retired import', () => {
  const { findings } = detect(policyOf([retireOld]), { 'src/app/a.ts': importOld, 'src/lib/index.ts': lib });

  assert.deepStrictEqual(findings, [
    {
      ruleId: 'architecture/forbidden-edge',
      file: 'src/app/a.ts',
      line: 1,
      column: 1,
      message: 'Module "app" must not depend on module "lib" (imports "../lib/index.js").',
      fixHint: 'Route the dependency through an allowed module or add "lib" to "app".allow in the policy.',
    },
    {
      ruleId: 'architecture/retired-import',
      file: 'src/app/a.ts',
      line: 1,
      column: 10,
      message: '"old" from module "lib" is retired; use "next".',
      fixHint: 'Import "next" and keep the local name "old" (see migration preview).',
    },
  ]);
});

test('findings follow dependency order across files and statements', () => {
  const { findings } = detect(policyOf([retireOld]), {
    'src/app/a.ts': `${importOld}\nimport { next } from '../lib/index.js';`,
    'src/app/b.ts': importOld,
    'src/lib/index.ts': lib,
  });

  assert.deepStrictEqual(findings.map(({ file, line, ruleId }) => `${file}:${line} ${ruleId}`), [
    'src/app/a.ts:1 architecture/forbidden-edge',
    'src/app/a.ts:1 architecture/retired-import',
    'src/app/a.ts:2 architecture/forbidden-edge',
    'src/app/b.ts:1 architecture/forbidden-edge',
    'src/app/b.ts:1 architecture/retired-import',
  ]);
});

test('the preview replaces the imported name and preserves the local alias', () => {
  const source = "import { old as mine, type old as Kept } from '../lib/index.js';";
  const { edits } = detect(policyOf([retireOld], ['lib']), { 'src/app/a.ts': source, 'src/lib/index.ts': lib });

  assert.deepStrictEqual(edits, [
    { file: 'src/app/a.ts', line: 1, column: 10, start: 9, end: 20, oldText: 'old as mine', newText: 'next as mine' },
    { file: 'src/app/a.ts', line: 1, column: 23, start: 22, end: 38, oldText: 'type old as Kept', newText: 'type next as Kept' },
  ]);
  assert.deepStrictEqual(edits.map(({ start, end }) => source.slice(start, end)), ['old as mine', 'type old as Kept']);
});

test('an unaliased import keeps its local name in the preview', () => {
  const { edits } = detect(policyOf([retireOld], ['lib']), { 'src/app/a.ts': importOld, 'src/lib/index.ts': lib });

  assert.deepStrictEqual(edits.map(({ oldText, newText }) => [oldText, newText]), [['old', 'next as old']]);
});

test('an allowed edge still reports the retired import', () => {
  const { findings } = detect(policyOf([retireOld], ['lib']), { 'src/app/a.ts': importOld, 'src/lib/index.ts': lib });

  assert.deepStrictEqual(findings.map(({ ruleId }) => ruleId), ['architecture/retired-import']);
});

test('imports within the owning module and empty facts are clean', () => {
  const clean = { findings: [], edits: [] };

  assert.deepStrictEqual(detect(policyOf([retireOld]), {
    'src/lib/a.ts': "import { old } from './index.js';",
    'src/lib/index.ts': lib,
  }), clean);
  assert.deepStrictEqual(detect(policyOf([retireOld]), {}), clean);
});

test('an absent or competing replacement reports the import without an edit', () => {
  const unsupplied = [
    { 'src/lib/index.ts': 'export const old = 1;' },
    {
      'src/lib/index.ts': "export const old = 1;\nexport * from './one.js';\nexport * from './two.js';",
      'src/lib/one.ts': 'export const next = 1;',
      'src/lib/two.ts': 'export const next = 2;',
    },
  ];

  for (const sources of unsupplied) {
    const { findings, edits } = detect(policyOf([retireOld], ['lib']), { 'src/app/a.ts': importOld, ...sources });

    assert.deepStrictEqual(findings.map(({ fixHint }) => fixHint), [
      'Switch to "next"; it does not name exactly one export of "../lib/index.js" so no automatic edit is offered.',
    ]);
    assert.deepStrictEqual(edits, []);
  }
});

test('a default import with a valid replacement asks for a manual change', () => {
  const retireDefault: RetiredExport = { module: 'lib', export: 'default', replacement: 'next' };
  const { findings, edits } = detect(policyOf([retireDefault], ['lib']), {
    'src/app/a.ts': "import legacy from '../lib/index.js';",
    'src/lib/index.ts': 'export default 1;\nexport const next = 2;',
  });

  assert.deepStrictEqual(findings, [{
    ruleId: 'architecture/retired-import',
    file: 'src/app/a.ts',
    line: 1,
    column: 8,
    message: '"default" from module "lib" is retired; use "next".',
    fixHint: 'Switch to "next" by hand and keep the local name "legacy"; no automatic edit is supported for this syntax.',
  }]);
  assert.deepStrictEqual(edits, []);
});

test('a replacement declared once only as a type is previewed for type imports alone', () => {
  const sources = {
    'src/lib/index.ts': "export interface Old {}\nexport * from './renamed.js';\nexport * from './named.js';",
    'src/lib/renamed.ts': "export { default as Shape } from './shape.js';",
    'src/lib/named.ts': "export { Shape } from './shape.js';",
    'src/lib/shape.ts': 'export interface Shape {}\nexport default Shape;',
  };
  const policy = policyOf([{ module: 'lib', export: 'Old', replacement: 'Shape' }], ['lib']);
  const preview = (statement: string) =>
    detect(policy, { 'src/app/a.ts': statement, ...sources }).edits.map(({ newText }) => newText);

  assert.deepStrictEqual(preview("import type { Old } from '../lib/index.js';"), ['Shape as Old']);
  assert.deepStrictEqual(preview("import { type Old } from '../lib/index.js';"), ['type Shape as Old']);
  assert.deepStrictEqual(preview("import { Old } from '../lib/index.js';"), []);
});
