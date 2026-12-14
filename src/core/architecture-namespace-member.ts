import ts from 'typescript';
import { hasModifier } from './architecture-local-type.js';

type MemberKind = 'erased' | 'value' | 'unknown';

interface Declaration {
  readonly node: ts.Statement;
  readonly ambient: boolean;
}

function combine(kinds: readonly MemberKind[]): MemberKind {
  if (kinds.includes('value')) return 'value';
  return kinds.every((kind) => kind === 'erased') ? 'erased' : 'unknown';
}

function declare(node: ts.Statement, inheritedAmbient: boolean): Declaration {
  return { node, ambient: inheritedAmbient || hasModifier(node, ts.SyntaxKind.DeclareKeyword) };
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => ts.isBindingElement(element) ? bindingNames(element.name) : []);
}

function declaredNames(statement: ts.Statement): string[] {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((declaration) => bindingNames(declaration.name));
  }
  if (ts.isModuleDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)
    || ts.isEnumDeclaration(statement) || ts.isInterfaceDeclaration(statement)
    || ts.isTypeAliasDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
    const name = statement.name;
    return name !== undefined && ts.isIdentifier(name) ? [name.text] : [];
  }
  return [];
}

function named(statements: readonly ts.Statement[], name: string, ambient: boolean): Declaration[] {
  return statements.filter((statement) => declaredNames(statement).includes(name))
    .map((statement) => declare(statement, ambient));
}

function exportedMembers({ node, ambient }: Declaration, name: string): Declaration[] {
  if (!ts.isModuleDeclaration(node) || node.body === undefined) return [];
  const body = node.body;
  if (ts.isModuleDeclaration(body)) return named([body], name, ambient);
  if (!ts.isModuleBlock(body)) return [];
  const exportsImplicitly = ambient && !body.statements.some((statement) =>
    ts.isExportDeclaration(statement) || ts.isExportAssignment(statement));
  return named(body.statements.filter((statement) =>
    exportsImplicitly || hasModifier(statement, ts.SyntaxKind.ExportKeyword)), name, ambient);
}

function declaresNestedNamespace(node: ts.Node, name: string): boolean {
  return ts.forEachChild(node, (child) => {
    const matches = (ts.isModuleDeclaration(child) || ts.isEnumDeclaration(child) || ts.isImportEqualsDeclaration(child))
      && ts.isIdentifier(child.name) && child.name.text === name;
    return matches || declaresNestedNamespace(child, name) || undefined;
  }) === true;
}

function segments(reference: ts.EntityName): [string, ...string[]] {
  if (ts.isIdentifier(reference)) return [reference.text];
  return [...segments(reference.left), reference.right.text];
}

function followAlias(
  sourceFile: ts.SourceFile, declaration: Declaration, seen: ReadonlySet<ts.Node>,
): Declaration[] | undefined {
  const { node, ambient } = declaration;
  if (!ts.isImportEqualsDeclaration(node) || node.isTypeOnly) return [declaration];
  if (ts.isExternalModuleReference(node.moduleReference) || seen.has(node)) return undefined;
  const targets = resolve(sourceFile, segments(node.moduleReference), new Set([...seen, node]));
  return targets?.map((target) => ({ node: target.node, ambient: ambient || target.ambient }));
}

function followAliases(
  sourceFile: ts.SourceFile, declarations: readonly Declaration[], seen: ReadonlySet<ts.Node>,
): Declaration[] | undefined {
  const followed = declarations.map((declaration) => followAlias(sourceFile, declaration, seen));
  return followed.every((targets) => targets !== undefined) ? followed.flat() : undefined;
}

function resolve(
  sourceFile: ts.SourceFile, [head, ...members]: [string, ...string[]], seen: ReadonlySet<ts.Node>,
): Declaration[] | undefined {
  if (sourceFile.statements.some((statement) => declaresNestedNamespace(statement, head))) return undefined;
  let found = followAliases(sourceFile, named(sourceFile.statements, head, sourceFile.isDeclarationFile), seen);
  for (const member of members) {
    if (found === undefined) return undefined;
    found = followAliases(sourceFile, found.flatMap((declaration) => exportedMembers(declaration, member)), seen);
  }
  return found;
}

function namespaceKind(namespace: ts.ModuleDeclaration): MemberKind {
  const body = namespace.body;
  if (body === undefined) return 'erased';
  if (ts.isModuleDeclaration(body)) return statementKind(declare(body, false));
  if (!ts.isModuleBlock(body)) return 'unknown';
  return combine(body.statements.map((statement) => statementKind(declare(statement, false))));
}

function statementKind({ node, ambient }: Declaration): MemberKind {
  if (ambient || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return 'erased';
  if (ts.isClassDeclaration(node) || ts.isVariableStatement(node)) return 'value';
  if (ts.isFunctionDeclaration(node)) return node.body === undefined ? 'erased' : 'value';
  if (ts.isEnumDeclaration(node)) return hasModifier(node, ts.SyntaxKind.ConstKeyword) ? 'erased' : 'value';
  if (ts.isModuleDeclaration(node)) return namespaceKind(node);
  if (ts.isImportEqualsDeclaration(node)) {
    return node.isTypeOnly || !hasModifier(node, ts.SyntaxKind.ExportKeyword) ? 'erased' : 'unknown';
  }
  return 'unknown';
}

export function namespaceMemberKind(sourceFile: ts.SourceFile, reference: ts.EntityName): MemberKind {
  if (!ts.isQualifiedName(reference)) return 'unknown';
  const found = resolve(sourceFile, segments(reference), new Set());
  return found === undefined || found.length === 0 ? 'unknown' : combine(found.map(statementKind));
}
