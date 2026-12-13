import ts from 'typescript';

export function dynamicDependency(node: ts.Node): string | undefined {
  if (ts.isCallExpression(node)) {
    const [argument] = node.arguments;
    const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword
      ? node.arguments.length <= 2
      : ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1;
    return dynamic && argument !== undefined && ts.isStringLiteralLike(argument) ? argument.text : undefined;
  }
  return ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)
    ? node.argument.literal.text
    : undefined;
}
