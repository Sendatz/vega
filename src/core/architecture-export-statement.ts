import ts from 'typescript';
import { collectDeclaredExports } from './architecture-declared-exports.js';
import type { createExportRecorder } from './architecture-export-record.js';
import { hasModifier, localTypeName } from './architecture-local-type.js';
import { collectExportDeclaration } from './architecture-reexports.js';

export function collectExportStatement(
  sourceFile: ts.SourceFile,
  statement: ts.Statement,
  facts: Parameters<typeof collectExportDeclaration>[2],
  addExport: ReturnType<typeof createExportRecorder>,
  addDependency: Parameters<typeof collectExportDeclaration>[4],
): void {
  if (ts.isExportDeclaration(statement)) {
    collectExportDeclaration(sourceFile, statement, facts, addExport, addDependency);
  } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
    addExport('default', statement, undefined, undefined, 'local', localTypeName(sourceFile, statement.expression));
  } else if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
    collectDeclaredExports(statement, addExport);
  }
}
