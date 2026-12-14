import ts from 'typescript';
import { bindExport, type ImportSource } from './architecture-export-identity.js';
import { localTypeOnlyNames } from './architecture-local-type.js';
import { erasedNamespaceNames, namespaceHasValue } from './architecture-namespace-value.js';

export interface ExportEntry {
  readonly name: string;
  readonly line: number;
  readonly column: number;
  readonly kind: 'local' | 'namespace';
  readonly from?: ImportSource;
  readonly local?: string;
  readonly typeOnlyName?: string;
  readonly typeOnly?: true;
}

function isTypeDeclarationName(node: ts.Node): boolean {
  const parent: ts.Node | undefined = node.parent;
  return parent !== undefined && (ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent)) && parent.name === node;
}

function isErasedNamespaceName(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  const parent: ts.Node | undefined = node.parent;
  return parent !== undefined && ts.isModuleDeclaration(parent) && parent.name === node && !namespaceHasValue(parent, sourceFile);
}

function isTypeOnlyNamespaceExport(node: ts.Node): boolean {
  const declaration: ts.Node | undefined = node.parent;
  return ts.isNamespaceExport(node) && declaration !== undefined && ts.isExportDeclaration(declaration) && declaration.isTypeOnly;
}

function typeOnlyNamespaceImportNames(sourceFile: ts.SourceFile): string[] {
  return sourceFile.statements.flatMap((statement) => {
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
    const bindings = clause?.isTypeOnly ? clause.namedBindings : undefined;
    return bindings !== undefined && ts.isNamespaceImport(bindings) ? [bindings.name.text] : [];
  });
}

function isTypeOnlySpecifier(node: ts.Node): boolean {
  if (!ts.isExportSpecifier(node)) return false;
  const clause: ts.Node | undefined = node.parent;
  const declaration: ts.Node | undefined = clause?.parent;
  return node.isTypeOnly || (declaration !== undefined && ts.isExportDeclaration(declaration) && declaration.isTypeOnly);
}

export function createExportRecorder(
  sourceFile: ts.SourceFile,
  facts: Parameters<typeof bindExport>[0] & { readonly exports: Map<string, ExportEntry> },
) {
  const position = (node: ts.Node): { line: number; column: number } => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return { line: line + 1, column: character + 1 };
  };
  let typeNames: ReadonlySet<string> | undefined;
  let erasedNames: ReadonlySet<string> | undefined;
  const erasedNamespaces = (): ReadonlySet<string> => erasedNames ??= erasedNamespaceNames(sourceFile);
  const isLocalTypeSpecifier = (node: ts.Node, local: string | undefined): boolean =>
    local !== undefined && ts.isExportSpecifier(node)
      && (typeNames ??= new Set([...localTypeOnlyNames(sourceFile), ...typeOnlyNamespaceImportNames(sourceFile)])).has(local);
  const bindsErasedNamespace = (name: string, node: ts.Node, local: string | undefined): boolean =>
    erasedNamespaces().has(ts.isExportAssignment(node) && ts.isIdentifier(node.expression) ? node.expression.text : local ?? name);
  const addExport = (
    name: string, node: ts.Node, from?: ImportSource, local?: string, kind: ExportEntry['kind'] = 'local', typeOnlyName?: string,
  ): void => {
    const declared = name === 'default' && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
      || ts.isInterfaceDeclaration(node)) ? node.name?.text : undefined;
    const site = kind === 'namespace' || ts.isExportAssignment(node) ? `${node.pos}` : undefined;
    const reference = ts.isExportSpecifier(node) && local !== undefined ? { reference: local } : undefined;
    bindExport(facts, name, from ?? reference ?? local ?? declared ?? site ?? name);
    const previous = facts.exports.get(name);
    const typeOnly = (from === undefined && kind === 'local' && bindsErasedNamespace(name, node, local)
      || isTypeDeclarationName(node) || ts.isInterfaceDeclaration(node) || typeOnlyName !== undefined
      || isTypeOnlySpecifier(node) || isTypeOnlyNamespaceExport(node) || (from === undefined && isLocalTypeSpecifier(node, local))
      || isErasedNamespaceName(node, sourceFile))
      && (previous === undefined || previous.typeOnly === true);
    facts.exports.set(name, {
      name, kind, ...position(node), ...(from === undefined ? {} : { from }), ...(local === undefined ? {} : { local }),
      ...(typeOnlyName === undefined ? {} : { typeOnlyName }), ...(typeOnly ? { typeOnly } : {}),
    });
  };
  return addExport;
}
