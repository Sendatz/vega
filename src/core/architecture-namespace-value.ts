import ts from 'typescript';
import { hasModifier } from './architecture-local-type.js';
import { namesCompetingWithTypes } from './architecture-value-names.js';

function isLocalBinding(namespace: ts.ModuleDeclaration): namespace is ts.ModuleDeclaration & { name: ts.Identifier } {
  return ts.isIdentifier(namespace.name) && (namespace.flags & ts.NodeFlags.GlobalAugmentation) === 0;
}

function isAmbient(node: ts.Node): boolean {
  if (ts.isSourceFile(node)) return node.isDeclarationFile;
  const parent: ts.Node | undefined = node.parent;
  return hasModifier(node, ts.SyntaxKind.DeclareKeyword) || (parent !== undefined && isAmbient(parent));
}

function isErased(statement: ts.Statement): boolean {
  if (ts.isEmptyStatement(statement) || hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) return true;
  if (ts.isModuleDeclaration(statement)) return !namespaceHasValue(statement);
  if (ts.isFunctionDeclaration(statement)) return statement.body === undefined;
  if (ts.isEnumDeclaration(statement)) return hasModifier(statement, ts.SyntaxKind.ConstKeyword);
  if (ts.isImportEqualsDeclaration(statement)) return statement.isTypeOnly;
  return ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)
    || ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement);
}

function isErasedMember(statement: ts.Statement): boolean {
  if (ts.isImportEqualsDeclaration(statement) && !hasModifier(statement, ts.SyntaxKind.ExportKeyword)) return true;
  return isErased(statement);
}

export function namespaceHasValue(namespace: ts.ModuleDeclaration): boolean {
  if (!isLocalBinding(namespace) || isAmbient(namespace)) return false;
  const body = namespace.body;
  if (body === undefined) return false;
  if (ts.isModuleDeclaration(body)) return !isErased(body);
  return ts.isModuleBlock(body) && body.statements.some((statement) => !isErasedMember(statement));
}

function valueImportNames(statement: ts.Statement): string[] {
  if (!ts.isImportDeclaration(statement)) return [];
  const clause = statement.importClause;
  if (clause === undefined || clause.isTypeOnly) return [];
  const named = clause.namedBindings;
  const elements = named === undefined ? [] : ts.isNamespaceImport(named) ? [named]
    : named.elements.filter((element) => !element.isTypeOnly);
  return [...(clause.name === undefined ? [] : [clause.name.text]), ...elements.map((element) => element.name.text)];
}

export function erasedNamespaceNames(sourceFile: ts.SourceFile): ReadonlySet<string> {
  const erased = sourceFile.statements.flatMap((statement) =>
    ts.isModuleDeclaration(statement) && isLocalBinding(statement)
      && (sourceFile.isDeclarationFile || !namespaceHasValue(statement))
      ? [statement.name.text] : []);
  if (erased.length === 0 || sourceFile.isDeclarationFile) return new Set(erased);
  const valueNames = new Set([
    ...sourceFile.statements.flatMap(valueImportNames),
    ...namesCompetingWithTypes(ts.factory.updateSourceFile(
      sourceFile, sourceFile.statements.filter((statement) => !isErased(statement)))),
  ]);
  return new Set(erased.filter((name) => !valueNames.has(name)));
}
