import ts from 'typescript';
import { binding, type ImportBinding } from './architecture-bindings.js';
import { bindExport, type ImportSource } from './architecture-export-identity.js';

export function collectExportDeclaration(
  sourceFile: ts.SourceFile,
  statement: ts.ExportDeclaration,
  facts: Parameters<typeof bindExport>[0] & { readonly stars: string[]; typeOnlyStarIndices?: Set<number> },
  addExport: (name: string, node: ts.Node, from?: ImportSource, local?: string, kind?: 'local' | 'namespace') => void,
  addDependency: (specifier: string, node: ts.Node, bindings: ImportBinding[], wholeFile: boolean) => string | undefined,
): void {
  const specifier = statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)
    ? statement.moduleSpecifier.text : undefined;
  const clause = statement.exportClause;
  if (specifier === undefined) {
    if (clause !== undefined && ts.isNamedExports(clause)) {
      for (const element of clause.elements) addExport(element.name.text, element, undefined, (element.propertyName ?? element.name).text);
    }
    return;
  }
  if (clause === undefined) {
    const target = addDependency(specifier, statement, [], true);
    if (target !== undefined) {
      if (statement.isTypeOnly) (facts.typeOnlyStarIndices ??= new Set()).add(facts.stars.length);
      facts.stars.push(target);
    }
  } else if (ts.isNamespaceExport(clause)) {
    addDependency(specifier, statement, [], true);
    addExport(clause.name.text, clause, undefined, undefined, 'namespace');
  } else {
    const bindings = clause.elements.map((element) => binding(
      sourceFile, element, (element.propertyName ?? element.name).text, element.name.text, statement.isTypeOnly || element.isTypeOnly, true,
    ));
    const target = addDependency(specifier, statement, bindings, false);
    if (target === undefined) {
      for (const element of bindings) bindExport(facts, element.local, { specifier, imported: element.imported });
      return;
    }
    for (const element of bindings) {
      const exportedName = clause.elements.find((candidate) => candidate.name.text === element.local);
      if (exportedName !== undefined) addExport(element.local, exportedName, { target, imported: element.imported });
    }
  }
}
