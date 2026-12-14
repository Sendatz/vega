import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { binding, importBindings, replacementText, type ImportBinding } from './architecture-bindings.js';

function parse(text: string): ts.SourceFile {
  return ts.createSourceFile('sample.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function importsOf(text: string): ReturnType<typeof importBindings> {
  const sourceFile = parse(text);
  const [statement] = sourceFile.statements;
  assert.ok(statement !== undefined && ts.isImportDeclaration(statement));
  return importBindings(sourceFile, statement.importClause, false);
}

function summarize(text: string): unknown {
  const { bindings, wholeFile } = importsOf(text);
  return {
    wholeFile,
    bindings: bindings.map(({ imported, local, typeOnly, editable }) => ({ imported, local, typeOnly, editable })),
  };
}

test('side-effect and namespace imports claim the whole file', () => {
  assert.deepEqual(summarize("import './effect.js';"), { wholeFile: true, bindings: [] });
  assert.deepEqual(summarize("import * as all from './m.js';"), { wholeFile: true, bindings: [] });
});

test('default import is bound as noneditable, also beside a namespace', () => {
  const fallback = { imported: 'default', local: 'Main', typeOnly: false, editable: false };
  assert.deepEqual(summarize("import Main from './m.js';"), { wholeFile: false, bindings: [fallback] });
  assert.deepEqual(summarize("import Main, * as all from './m.js';"), { wholeFile: true, bindings: [fallback] });
});

test('named imports keep aliases and inline type-only flags', () => {
  assert.deepEqual(summarize("import { alpha as beta, type Gamma, delta } from './m.js';"), {
    wholeFile: false,
    bindings: [
      { imported: 'alpha', local: 'beta', typeOnly: false, editable: true },
      { imported: 'Gamma', local: 'Gamma', typeOnly: true, editable: true },
      { imported: 'delta', local: 'delta', typeOnly: false, editable: true },
    ],
  });
});

test('statement type-only flag reaches default and named bindings', () => {
  assert.deepEqual(summarize("import type Main from './m.js';"), {
    wholeFile: false,
    bindings: [{ imported: 'default', local: 'Main', typeOnly: true, editable: false }],
  });
  assert.deepEqual(summarize("import type { alpha as beta } from './m.js';"), {
    wholeFile: false,
    bindings: [{ imported: 'alpha', local: 'beta', typeOnly: true, editable: true }],
  });
});

test('caller-supplied statement type-only flag applies to every binding', () => {
  const sourceFile = parse("import Main, { alpha } from './m.js';");
  const [statement] = sourceFile.statements;
  assert.ok(statement !== undefined && ts.isImportDeclaration(statement));
  const { bindings } = importBindings(sourceFile, statement.importClause, true);
  assert.deepEqual(bindings.map((entry) => entry.typeOnly), [true, true]);
});

test('binding describes a named re-export', () => {
  const text = "export { alpha as beta } from './m.js';";
  const sourceFile = parse(text);
  const [statement] = sourceFile.statements;
  assert.ok(statement !== undefined && ts.isExportDeclaration(statement));
  assert.ok(statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause));
  const [element] = statement.exportClause.elements;
  assert.ok(element !== undefined);
  assert.deepEqual(binding(sourceFile, element, 'alpha', 'beta', false, true), {
    imported: 'alpha',
    local: 'beta',
    typeOnly: false,
    start: 9,
    end: 22,
    oldText: 'alpha as beta',
    importedSpan: [0, 5],
    line: 1,
    column: 10,
    editable: true,
  });
});

test('positions are 1-based UTF-16 coordinates that slice the source after CRLF and non-BMP trivia', () => {
  const text = "// 😀 header\r\n/* 😀 */ import Main, { type alpha as beta } from './m.js';\r\n";
  const { bindings } = importsOf(text);
  assert.deepEqual(
    bindings.map((entry) => ({
      line: entry.line,
      column: entry.column,
      oldText: entry.oldText,
      sliced: text.slice(entry.start, entry.end),
      imported: entry.oldText.slice(...entry.importedSpan),
    })),
    [
      { line: 2, column: 17, oldText: 'Main', sliced: 'Main', imported: 'Main' },
      { line: 2, column: 25, oldText: 'type alpha as beta', sliced: 'type alpha as beta', imported: 'alpha' },
    ],
  );
});

function specifier(text: string): ImportBinding {
  const sourceFile = parse(text);
  const [statement] = sourceFile.statements;
  assert.ok(statement !== undefined);
  if (ts.isImportDeclaration(statement)) {
    const [entry] = importBindings(sourceFile, statement.importClause, false).bindings;
    assert.ok(entry !== undefined);
    return entry;
  }
  assert.ok(ts.isExportDeclaration(statement) && statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause));
  const [element] = statement.exportClause.elements;
  assert.ok(element !== undefined);
  return binding(
    sourceFile, element, (element.propertyName ?? element.name).text, element.name.text,
    statement.isTypeOnly || element.isTypeOnly, true,
  );
}

const previews = [
  { title: 'plain', before: 'alpha', replacement: 'beta', after: 'beta as alpha' },
  { title: 'plain, same name', before: 'alpha', replacement: 'alpha', after: 'alpha' },
  { title: 'already aliased', before: 'alpha as kept', replacement: 'beta', after: 'beta as kept' },
  { title: 'redundant alias in source', before: 'alpha as alpha', replacement: 'beta', after: 'beta as alpha' },
  { title: 'alias made redundant', before: 'alpha as beta', replacement: 'beta', after: 'beta' },
  { title: 'multiline type-only', before: 'type\n  alpha', replacement: 'beta', after: 'type\n  beta as alpha' },
  { title: 'multiline type-only alias', before: 'type alpha\n  as kept', replacement: 'beta', after: 'type beta\n  as kept' },
  { title: 'multiline type-only redundant alias', before: 'type alpha\n  as beta', replacement: 'beta', after: 'type beta' },
  { title: 'block comment in redundant alias', before: 'alpha /* keep */ as beta', replacement: 'beta', after: 'beta /* keep */ as beta' },
  { title: 'line comment in redundant alias', before: 'alpha as // keep\n  beta', replacement: 'beta', after: 'beta as // keep\n  beta' },
];

for (const keyword of ['import', 'export', 'import type', 'export type']) {
  for (const { title, before, replacement, after } of previews) {
    // A statement-level `type` cannot be combined with an element-level one.
    if (keyword.endsWith('type') && before.startsWith('type')) continue;
    test(`replacement preview for ${keyword}: ${title}`, () => {
      const source = `${keyword} {\n  ${before},\n} from './m.js';`;
      const old = specifier(source);
      const preview = replacementText(old, replacement);
      assert.equal(preview, after);
      const renamed = specifier(`${source.slice(0, old.start)}${preview}${source.slice(old.end)}`);
      assert.deepEqual(
        { imported: renamed.imported, local: renamed.local, typeOnly: renamed.typeOnly, oldText: renamed.oldText },
        { imported: replacement, local: old.local, typeOnly: old.typeOnly, oldText: after },
      );
    });
  }
}

const quotedPreviews = [
  { title: 'double quotes', before: '"old-name"', after: 'modern as "old-name"', exported: 'old-name' },
  { title: 'single quotes', before: "'old-name'", after: "modern as 'old-name'", exported: 'old-name' },
  { title: 'unicode escape', before: '"old\\u002dname"', after: 'modern as "old\\u002dname"', exported: 'old-name' },
  { title: 'escaped quote', before: "'it\\'s \\\\ here'", after: "modern as 'it\\'s \\\\ here'", exported: "it's \\ here" },
  { title: 'multiline type with comment', before: 'type /* keep */\n  "old-name"', after: 'type /* keep */\n  modern as "old-name"', exported: 'old-name' },
  { title: 'explicit quoted alias', before: 'alpha as "old-name"', after: 'modern as "old-name"', exported: 'old-name' },
  { title: 'quoted source with alias', before: '"old-name" as kept', after: 'modern as kept', exported: 'kept' },
  { title: 'escaped identifier', before: '\\u0061lpha', after: 'modern as \\u0061lpha', exported: 'alpha' },
];

for (const keyword of ['export', 'export type']) {
  for (const { title, before, after, exported } of quotedPreviews) {
    if (keyword.endsWith('type') && before.startsWith('type')) continue;
    test(`replacement preview keeps the public name for ${keyword}: ${title}`, () => {
      const source = `${keyword} {\n  // leading\n  ${before},\n} from './m.js';`;
      const old = specifier(source);
      assert.equal(old.local, exported);
      const preview = replacementText(old, 'modern');
      assert.equal(preview, after);
      const rewritten = `${source.slice(0, old.start)}${preview}${source.slice(old.end)}`;
      assert.deepEqual(ts.transpileModule(rewritten, { reportDiagnostics: true }).diagnostics, []);
      const renamed = specifier(rewritten);
      assert.deepEqual(
        { imported: renamed.imported, local: renamed.local, typeOnly: renamed.typeOnly },
        { imported: 'modern', local: exported, typeOnly: old.typeOnly },
      );
    });
  }
}
