import ts from 'typescript';
import { namesCompetingWithTypes, sharesNameWithValue } from './architecture-value-names.js';

export function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

export function isDefaultExport(statement: ts.Statement): boolean {
  if (ts.isExportAssignment(statement)) return true;
  if (!ts.isExportDeclaration(statement)) return hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
  const clause = statement.exportClause;
  if (clause === undefined) return false;
  return ts.isNamespaceExport(clause) ? clause.name.text === 'default' : clause.elements.some((element) => element.name.text === 'default');
}

export function localTypeName(sourceFile: ts.SourceFile, expression: ts.Expression): string | undefined {
  if (!ts.isIdentifier(expression) || sourceFile.statements.filter(isDefaultExport).length > 1) return undefined;
  const [declaration, ...others] = sourceFile.statements.filter((statement): statement is ts.InterfaceDeclaration | ts.TypeAliasDeclaration =>
    (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name.text === expression.text);
  return declaration === undefined || others.length > 0 || sharesNameWithValue(declaration) ? undefined : expression.text;
}

export function localTypeOnlyNames(sourceFile: ts.SourceFile): ReadonlySet<string> {
  const valueNames = namesCompetingWithTypes(sourceFile);
  return new Set(sourceFile.statements
    .filter((statement): statement is ts.InterfaceDeclaration | ts.TypeAliasDeclaration =>
      ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement))
    .map((declaration) => declaration.name.text)
    .filter((name) => !valueNames.has(name)));
}
