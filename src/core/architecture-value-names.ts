import ts from 'typescript';

export function bindingNames(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));
}

function importedNames(clause: ts.ImportClause | undefined): ts.Identifier[] {
  const named = clause?.namedBindings;
  const defaultName = clause?.name === undefined ? [] : [clause.name];
  if (named === undefined) return defaultName;
  return [...defaultName, ...(ts.isNamespaceImport(named) ? [named.name] : named.elements.map((element) => element.name))];
}

function topLevelNames(statement: ts.Statement): (ts.Identifier | ts.StringLiteral)[] {
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.flatMap((variable) => bindingNames(variable.name));
  if (ts.isImportDeclaration(statement)) return importedNames(statement.importClause);
  const declares = ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)
    || ts.isModuleDeclaration(statement) || ts.isImportEqualsDeclaration(statement);
  return declares && statement.name !== undefined ? [statement.name] : [];
}

function addHoistedVarNames(node: ts.Node, names: Set<string>): void {
  if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isModuleDeclaration(node)) return;
  if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) {
    for (const variable of node.declarations) {
      for (const bound of bindingNames(variable.name)) names.add(bound.text);
    }
  }
  ts.forEachChild(node, (child) => addHoistedVarNames(child, names));
}

export function namesCompetingWithTypes(sourceFile: ts.SourceFile): ReadonlySet<string> {
  const names = new Set(sourceFile.statements.flatMap(topLevelNames).map((name) => name.text));
  addHoistedVarNames(sourceFile, names);
  return names;
}

export function sharesNameWithValue(declaration: ts.InterfaceDeclaration | ts.TypeAliasDeclaration): boolean {
  return namesCompetingWithTypes(declaration.getSourceFile()).has(declaration.name.text);
}
