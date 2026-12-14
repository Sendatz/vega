import ts from 'typescript';
import { importBindings } from './architecture-bindings.js';
import { collectDeclaredExports } from './architecture-declared-exports.js';
import type { createExportRecorder } from './architecture-export-record.js';
import { hasModifier, isDefaultExport, localTypeName } from './architecture-local-type.js';
import { namespaceHasValue } from './architecture-namespace-value.js';
import { collectExportDeclaration } from './architecture-reexports.js';
import { namesCompetingWithTypes } from './architecture-value-names.js';
import type { createSnapshotResolver } from './snapshot-resolver.js';

function mayCompeteWithImport(sourceFile: ts.SourceFile, statement: ts.Statement): boolean {
  if (ts.isImportDeclaration(statement)) return false;
  return !ts.isModuleDeclaration(statement) || (statement.flags & ts.NodeFlags.GlobalAugmentation) !== 0
    || namespaceHasValue(statement, sourceFile);
}

interface DefaultImport {
  readonly local: string;
  readonly typeOnly: boolean;
  readonly specifier: string | undefined;
}

function importedBinding(sourceFile: ts.SourceFile, expression: ts.Expression): DefaultImport | undefined {
  if (!ts.isIdentifier(expression)) return undefined;
  const [first, ...others] = sourceFile.statements
    .flatMap((statement) => {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return [];
      const specifier = statement.moduleSpecifier.text;
      return importBindings(sourceFile, statement.importClause, false).bindings.map((bound) => ({ ...bound, specifier }));
    })
    .filter((bound) => bound.local === expression.text);
  if (first === undefined) return undefined;
  const declarations = sourceFile.statements.filter((statement) => mayCompeteWithImport(sourceFile, statement));
  if (namesCompetingWithTypes(ts.factory.updateSourceFile(sourceFile, declarations)).has(first.local)) return undefined;
  return {
    local: first.local,
    typeOnly: [first, ...others].every((bound) => bound.typeOnly),
    specifier: others.length === 0 ? first.specifier : undefined,
  };
}

function sharedIdentity(
  sourceFile: ts.SourceFile,
  imported: DefaultImport | undefined,
  resolve: ReturnType<typeof createSnapshotResolver> | undefined,
): string | undefined {
  if (imported?.specifier === undefined || sourceFile.statements.filter(isDefaultExport).length > 1) return undefined;
  return resolve?.(sourceFile.fileName, imported.specifier) === undefined ? undefined : imported.local;
}

export function collectExportStatement(
  sourceFile: ts.SourceFile,
  statement: ts.Statement,
  facts: Parameters<typeof collectExportDeclaration>[2],
  addExport: ReturnType<typeof createExportRecorder>,
  addDependency: Parameters<typeof collectExportDeclaration>[4],
  resolve?: ReturnType<typeof createSnapshotResolver>,
): void {
  if (ts.isExportDeclaration(statement)) {
    collectExportDeclaration(sourceFile, statement, facts, addExport, addDependency);
  } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
    const imported = importedBinding(sourceFile, statement.expression);
    const identity = sharedIdentity(sourceFile, imported, resolve);
    const typeOnlyName = imported?.typeOnly ? identity ?? 'default' : localTypeName(sourceFile, statement.expression);
    addExport('default', statement, undefined, identity, 'local', typeOnlyName);
  } else if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
    collectDeclaredExports(statement, addExport);
  }
}
