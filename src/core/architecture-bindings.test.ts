import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import { binding, importBindings } from './architecture-bindings.js';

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
