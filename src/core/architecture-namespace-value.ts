import ts from 'typescript';
import { hasModifier } from './architecture-local-type.js';
import { namespaceMemberKind } from './architecture-namespace-member.js';
import { bindingNames, namesCompetingWithTypes } from './architecture-value-names.js';

function isLocalBinding(namespace: ts.ModuleDeclaration): namespace is ts.ModuleDeclaration & { name: ts.Identifier } {
  return ts.isIdentifier(namespace.name) && (namespace.flags & ts.NodeFlags.GlobalAugmentation) === 0;
}

function reachesWithoutDeclare(node: ts.Node, target: ts.Node): boolean {
  if (hasModifier(node, ts.SyntaxKind.DeclareKeyword)) return false;
  return node === target || ts.forEachChild(node, (child) => reachesWithoutDeclare(child, target) || undefined) === true;
}

function isAmbient(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  if (hasModifier(node, ts.SyntaxKind.DeclareKeyword)) return true;
  const parent: ts.Node | undefined = node.parent;
  if (parent === undefined) return !reachesWithoutDeclare(sourceFile, node);
  return parent !== sourceFile && isAmbient(parent, sourceFile);
}

function isErased(statement: ts.Statement): boolean {
  if (ts.isEmptyStatement(statement) || hasModifier(statement, ts.SyntaxKind.DeclareKeyword)) return true;
  if (ts.isModuleDeclaration(statement)) return !hasRuntimeBody(statement);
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

function hasRuntimeBody(namespace: ts.ModuleDeclaration): boolean {
  if (!isLocalBinding(namespace)) return false;
  const body = namespace.body;
  if (body === undefined) return false;
  if (ts.isModuleDeclaration(body)) return !isErased(body);
  return ts.isModuleBlock(body) && body.statements.some((statement) => !isErasedMember(statement));
}

export function namespaceHasValue(namespace: ts.ModuleDeclaration, sourceFile: ts.SourceFile): boolean {
  return !sourceFile.isDeclarationFile && !isAmbient(namespace, sourceFile) && hasRuntimeBody(namespace);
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

function declaredNames(statement: ts.Statement, sourceFile: ts.SourceFile): string[] {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((variable) => bindingNames(variable.name).map((name) => name.text));
  }
  if (ts.isModuleDeclaration(statement)) return isLocalBinding(statement) ? [statement.name.text] : [];
  if (!ts.isFunctionDeclaration(statement) && !ts.isClassDeclaration(statement) && !ts.isEnumDeclaration(statement)) return [];
  if (statement.name !== undefined) return [statement.name.text];
  return sourceFile.isDeclarationFile ? ['default'] : [];
}

export function erasedNamespaceNames(sourceFile: ts.SourceFile): ReadonlySet<string> {
  const erased: string[] = [];
  const values: ts.Statement[] = [];
  for (const statement of sourceFile.statements) {
    if (ts.isImportEqualsDeclaration(statement) && !hasModifier(statement, ts.SyntaxKind.ExportKeyword)
      && ts.isQualifiedName(statement.moduleReference) && namespaceMemberKind(sourceFile, statement.moduleReference) === 'erased') {
      erased.push(statement.name.text);
    } else if (sourceFile.isDeclarationFile || isErased(statement)) {
      erased.push(...declaredNames(statement, sourceFile));
    } else {
      values.push(statement);
    }
  }
  if (erased.length === 0 || sourceFile.isDeclarationFile) return new Set(erased);
  const valueNames = new Set([
    ...sourceFile.statements.flatMap(valueImportNames),
    ...namesCompetingWithTypes(ts.factory.updateSourceFile(sourceFile, values)),
  ]);
  return new Set(erased.filter((name) => !valueNames.has(name)));
}
