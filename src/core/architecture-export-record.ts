import ts from 'typescript';
import { bindExport, type ImportSource } from './architecture-export-identity.js';
import { localTypeOnlyNames } from './architecture-local-type.js';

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
  const isLocalTypeSpecifier = (node: ts.Node, local: string | undefined): boolean =>
    local !== undefined && ts.isExportSpecifier(node)
      && (typeNames ??= new Set([...localTypeOnlyNames(sourceFile), ...typeOnlyNamespaceImportNames(sourceFile)])).has(local);
  const addExport = (
    name: string, node: ts.Node, from?: ImportSource, local?: string, kind: ExportEntry['kind'] = 'local', typeOnlyName?: string,
  ): void => {
    const declared = name === 'default' && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
      || ts.isInterfaceDeclaration(node)) ? node.name?.text : undefined;
    const site = kind === 'namespace' || ts.isExportAssignment(node) ? `${node.pos}` : undefined;
    const reference = ts.isExportSpecifier(node) && local !== undefined ? { reference: local } : undefined;
    bindExport(facts, name, from ?? reference ?? local ?? declared ?? site ?? name);
    const previous = facts.exports.get(name);
    const typeOnly = (isTypeDeclarationName(node) || ts.isInterfaceDeclaration(node) || typeOnlyName !== undefined
      || isTypeOnlySpecifier(node) || isTypeOnlyNamespaceExport(node) || (from === undefined && isLocalTypeSpecifier(node, local)))
      && (previous === undefined || previous.typeOnly === true);
    facts.exports.set(name, {
      name, kind, ...position(node), ...(from === undefined ? {} : { from }), ...(local === undefined ? {} : { local }),
      ...(typeOnlyName === undefined ? {} : { typeOnlyName }), ...(typeOnly ? { typeOnly } : {}),
    });
  };
  return addExport;
}
