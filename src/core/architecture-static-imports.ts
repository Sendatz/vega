import ts from 'typescript';
import { importBindings, type ImportBinding } from './architecture-bindings.js';
import type { ImportSource } from './architecture-export-identity.js';

export function collectStaticImport(
  sourceFile: ts.SourceFile,
  statement: ts.Statement,
  imports: Map<string, ImportSource>,
  addDependency: (specifier: string, node: ts.Node, bindings: ImportBinding[], wholeFile: boolean) => string | undefined,
): void {
  if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
    const { bindings, wholeFile } = importBindings(sourceFile, statement.importClause, statement.importClause?.isTypeOnly === true);
    const target = addDependency(statement.moduleSpecifier.text, statement, bindings, wholeFile);
    if (target !== undefined) {
      for (const bound of bindings) imports.set(bound.local, { target, imported: bound.imported, ...(bound.typeOnly ? { typeOnly: true } : {}) });
    }
  } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)
    && ts.isStringLiteral(statement.moduleReference.expression)) {
    addDependency(statement.moduleReference.expression.text, statement, [], true);
  }
}
