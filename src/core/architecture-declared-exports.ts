import ts from 'typescript';
import { hasModifier } from './architecture-local-type.js';
import { bindingNames, sharesNameWithValue } from './architecture-value-names.js';

export function collectDeclaredExports(
  statement: ts.Statement,
  addExport: (name: string, node: ts.Node, from?: undefined, local?: string) => void,
): void {
  if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) {
    const local = ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
      || (ts.isInterfaceDeclaration(statement) && !sharesNameWithValue(statement))
      ? statement.name?.text : undefined;
    addExport('default', statement, undefined, local);
  } else if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      for (const identifier of bindingNames(declaration.name)) addExport(identifier.text, identifier);
    }
  } else if (
    (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)
      || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement))
    && statement.name !== undefined && ts.isIdentifier(statement.name)
  ) {
    addExport(statement.name.text, statement.name);
  }
}
