import ts from 'typescript';

export interface ImportBinding {
  readonly imported: string;
  readonly local: string;
  readonly typeOnly: boolean;
  readonly start: number;
  readonly end: number;
  readonly oldText: string;
  readonly importedSpan: readonly [number, number];
  readonly line: number;
  readonly column: number;
  readonly editable: boolean;
}

export function importBindings(sourceFile: ts.SourceFile, clause: ts.ImportClause | undefined, statementTypeOnly: boolean): {
  bindings: ImportBinding[];
  wholeFile: boolean;
} {
  const bindings: ImportBinding[] = [];
  let wholeFile = clause === undefined;
  if (clause?.name !== undefined) {
    bindings.push(binding(sourceFile, clause.name, 'default', clause.name.text, statementTypeOnly || clause.isTypeOnly, false));
  }
  const named = clause?.namedBindings;
  if (named !== undefined && ts.isNamespaceImport(named)) wholeFile = true;
  if (named !== undefined && ts.isNamedImports(named)) {
    for (const element of named.elements) {
      bindings.push(binding(
        sourceFile, element, (element.propertyName ?? element.name).text, element.name.text,
        statementTypeOnly || clause?.isTypeOnly === true || element.isTypeOnly, true,
      ));
    }
  }
  return { bindings, wholeFile };
}

export function binding(
  sourceFile: ts.SourceFile,
  node: ts.Node,
  imported: string,
  local: string,
  typeOnly: boolean,
  editable: boolean,
): ImportBinding {
  const start = node.getStart(sourceFile);
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(start);
  const name = ts.isImportSpecifier(node) || ts.isExportSpecifier(node) ? node.propertyName ?? node.name : node;
  const importedSpan = [name.getStart(sourceFile) - start, name.end - start] as const;
  return { imported, local, typeOnly, start, end: node.end, oldText: node.getText(sourceFile), importedSpan, line: line + 1, column: character + 1, editable };
}

export function replacementText(old: ImportBinding, replacement: string): string {
  const [from, to] = old.importedSpan;
  const head = `${old.oldText.slice(0, from)}${replacement}`;
  const suffix = old.oldText.slice(to);
  // A redundant `x as x` collapses to `x`, unless that would delete a comment.
  if (old.local === replacement && !/\/[/*]/.test(suffix)) return head;
  return `${head}${suffix || ` as ${old.oldText.slice(from, to)}`}`;
}
