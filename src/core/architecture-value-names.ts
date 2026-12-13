import ts from 'typescript';

export function bindingNames(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));
}

function importsName(clause: ts.ImportClause | undefined, name: string): boolean {
  const named = clause?.namedBindings;
  if (clause?.name?.text === name) return true;
  if (named === undefined) return false;
  return ts.isNamespaceImport(named) ? named.name.text === name : named.elements.some((element) => element.name.text === name);
}

function hoistsVar(node: ts.Node, name: string): boolean {
  if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isModuleDeclaration(node)) return false;
  if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0
    && node.declarations.some((variable) => bindingNames(variable.name).some((bound) => bound.text === name))) return true;
  return ts.forEachChild(node, (child) => hoistsVar(child, name) || undefined) ?? false;
}

export function sharesNameWithValue(declaration: ts.InterfaceDeclaration | ts.TypeAliasDeclaration): boolean {
  const name = declaration.name.text;
  return hoistsVar(declaration.getSourceFile(), name) || declaration.getSourceFile().statements.some((statement) => ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.some((variable) => bindingNames(variable.name).some((bound) => bound.text === name))
    : ts.isImportDeclaration(statement)
      ? importsName(statement.importClause, name)
      : (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)
        || ts.isModuleDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) && statement.name?.text === name);
}
