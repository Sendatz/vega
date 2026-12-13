import { createHash } from 'node:crypto';
import ts from 'typescript';

export interface FunctionShape {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly column: number;
  readonly hash: string;
}

const minimumFunctionNodes = 40;

function serializeShape(node: ts.Node, parameters: ReadonlyMap<string, number>): string {
  if (ts.isIdentifier(node)) {
    const position = parameters.get(node.text);
    return position === undefined ? `I:${node.text}` : `P${position}`;
  }
  if (ts.isStringLiteralLike(node)) return `L:${node.text}`;
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
    return `${node.kind}:${JSON.stringify(node.rawText ?? node.text)}`;
  }
  if (ts.isNumericLiteral(node)) return `N:${node.text}`;
  if (ts.isBigIntLiteral(node)) return `B:${node.text}`;
  if (ts.isRegularExpressionLiteral(node)) return `R:${node.text}`;
  const children: string[] = [];
  ts.forEachChild(node, (child) => {
    children.push(ts.isTaggedTemplateExpression(node) && child === node.template && ts.isNoSubstitutionTemplateLiteral(child)
      ? `${child.kind}:${JSON.stringify(child.rawText ?? child.text)}`
      : serializeShape(child, parameters));
  });
  const operator = ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node) ? `:${node.operator}` : '';
  return `${node.kind}${operator}(${children.join(',')})`;
}

function countNodes(node: ts.Node): number {
  let count = 1;
  ts.forEachChild(node, (child) => { count += countNodes(child); });
  return count;
}

export function functionShape(file: string, sourceFile: ts.SourceFile, node: ts.Node): FunctionShape | undefined {
  let name: string | undefined;
  let fn: ts.FunctionLikeDeclaration | undefined;
  if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
    name = node.name.text;
    fn = node;
  } else if (ts.isMethodDeclaration(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name))) {
    name = node.name.text;
    fn = node;
  } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined
    && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
    name = node.name.text;
    fn = node.initializer;
  }
  if (name === undefined || fn?.body === undefined || countNodes(fn.body) < minimumFunctionNodes) return undefined;
  const parameters = new Map<string, number>();
  fn.parameters.forEach((parameter, index) => {
    if (ts.isIdentifier(parameter.name)) parameters.set(parameter.name.text, index);
  });
  const hash = createHash('sha256').update(serializeShape(fn.body, parameters)).digest('hex').slice(0, 16);
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { file, name, line: line + 1, column: character + 1, hash };
}
