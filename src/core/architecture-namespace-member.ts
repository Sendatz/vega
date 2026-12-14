import ts from 'typescript';
import { hasModifier } from './architecture-local-type.js';

type MemberKind = 'erased' | 'value' | 'unknown';

interface Declaration {
  readonly node: ts.Statement;
  readonly ambient: boolean;
}

type Alias = 'ambient' | 'assignment';
type Target = (Declaration & { readonly alias?: Alias }) | 'unknown';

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
  if (ts.isModuleDeclaration(statement) && (statement.flags & ts.NodeFlags.GlobalAugmentation) !== 0) return [];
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

function named(declarations: readonly Declaration[], name: string): Declaration[] {
  return declarations.filter(({ node }) => declaredNames(node).includes(name));
}

function membersOf({ node, ambient }: Declaration, includePrivate = false): Declaration[] {
  if (!ts.isModuleDeclaration(node) || node.body === undefined) return [];
  const body = node.body;
  if (ts.isModuleDeclaration(body)) return [declare(body, ambient)];
  if (!ts.isModuleBlock(body)) return [];
  const exportsImplicitly = ambient && !body.statements.some((statement) =>
    ts.isExportDeclaration(statement) || ts.isExportAssignment(statement));
  return body.statements.filter((statement) => includePrivate || hasModifier(statement, ts.SyntaxKind.ExportKeyword)
    || (exportsImplicitly && !ts.isImportEqualsDeclaration(statement))).map((statement) => declare(statement, ambient));
}

function isShadowed(scope: readonly Declaration[], reference: ts.EntityName, name: string): boolean {
  const enclosing = scope.find(({ node }) =>
    ts.isModuleDeclaration(node) && node.pos <= reference.pos && reference.end <= node.end);
  if (enclosing === undefined) return false;
  if (!ts.isModuleDeclaration(enclosing.node) || !ts.isIdentifier(enclosing.node.name)) return true;
  const visible = named(scope, enclosing.node.name.text).flatMap((declaration) =>
    membersOf(declaration, declaration === enclosing));
  return named(visible, name).some(({ node }) =>
    ts.isModuleDeclaration(node) || ts.isEnumDeclaration(node) || ts.isImportEqualsDeclaration(node))
    || isShadowed(visible, reference, name);
}

function segments(reference: ts.EntityName): [string, ...string[]] {
  if (ts.isIdentifier(reference)) return [reference.text];
  return [...segments(reference.left), reference.right.text];
}

function throughAlias(targets: readonly Target[], alias: Alias): Target[] {
  return targets.map((target) => target === 'unknown' ? target : { ...target, alias });
}

function followAlias(
  sourceFile: ts.SourceFile, declaration: Declaration, seen: ReadonlySet<ts.Node>,
): Target[] {
  const { node, ambient } = declaration;
  if (!ts.isImportEqualsDeclaration(node) || node.isTypeOnly) return [declaration];
  if (ts.isExternalModuleReference(node.moduleReference) || seen.has(node)) return ['unknown'];
  const targets = resolve(sourceFile, node.moduleReference, new Set([...seen, node]));
  if (targets.length === 0) return ['unknown'];
  if (ambient) return throughAlias(targets, 'ambient');
  return hasModifier(node, ts.SyntaxKind.ExportKeyword) ? throughAlias(targets, 'assignment') : targets;
}

function resolve(
  sourceFile: ts.SourceFile, reference: ts.EntityName, seen: ReadonlySet<ts.Node>,
): Target[] {
  const [head, ...members] = segments(reference);
  const scope = sourceFile.statements.map((statement) => declare(statement, sourceFile.isDeclarationFile));
  if (isShadowed(scope, reference, head)) return ['unknown'];
  const follow = (declaration: Declaration) => followAlias(sourceFile, declaration, seen);
  let found = named(scope, head).flatMap(follow);
  for (const member of members) {
    found = found.flatMap((target): Target[] => {
      if (target === 'unknown') return [target];
      const children = named(membersOf(target), member).flatMap(follow);
      return target.alias === 'ambient' ? throughAlias(children, 'ambient') : children;
    });
  }
  return found;
}

function namespaceKind(namespace: ts.ModuleDeclaration, classify: (statement: ts.Statement) => MemberKind): MemberKind {
  const body = namespace.body;
  if (body === undefined) return 'erased';
  if (ts.isModuleDeclaration(body)) return classify(body);
  if (!ts.isModuleBlock(body)) return 'unknown';
  return combine(body.statements.map(classify));
}

function statementKind(
  declaration: Declaration, alias?: Alias, classifyExport?: (declaration: Declaration) => MemberKind,
): MemberKind {
  const { node, ambient } = declaration;
  if (alias === 'ambient' || (ambient && alias !== 'assignment')) return 'erased';
  if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return 'erased';
  if (ts.isClassDeclaration(node) || ts.isVariableStatement(node)) return 'value';
  if (ts.isFunctionDeclaration(node)) return ambient || node.body !== undefined ? 'value' : 'erased';
  if (ts.isEnumDeclaration(node)) return hasModifier(node, ts.SyntaxKind.ConstKeyword) ? 'erased' : 'value';
  if (ts.isModuleDeclaration(node)) {
    return namespaceKind(node, (statement) => statementKind(declare(statement, ambient), alias, classifyExport));
  }
  if (ts.isImportEqualsDeclaration(node)) {
    if (node.isTypeOnly || !hasModifier(node, ts.SyntaxKind.ExportKeyword)) return 'erased';
    return classifyExport?.(declaration) ?? 'unknown';
  }
  return 'unknown';
}

function assignmentKind(sourceFile: ts.SourceFile, targets: readonly Target[], seen: ReadonlySet<ts.Node>): MemberKind {
  const classifyExport = (declaration: Declaration) => {
    const resolved = followAlias(sourceFile, declaration, seen);
    return assignmentKind(sourceFile, resolved, new Set([...seen, declaration.node]));
  };
  return combine(targets.map((target) =>
    target === 'unknown' ? target : statementKind(target, 'assignment', classifyExport)));
}

export function namespaceMemberKind(
  sourceFile: ts.SourceFile, reference: ts.EntityName, mode: 'declaration' | 'assignment' = 'declaration',
): MemberKind {
  if (!ts.isQualifiedName(reference)) return 'unknown';
  const seen = new Set<ts.Node>();
  const found = resolve(sourceFile, reference, seen);
  if (found.length === 0) return 'unknown';
  if (mode === 'assignment' && !sourceFile.isDeclarationFile) return assignmentKind(sourceFile, found, seen);
  return combine(found.map((target) => target === 'unknown' ? target : statementKind(target, target.alias)));
}
