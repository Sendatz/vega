import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { fastGitKind } from './git.js';

type Wrappers = Readonly<Record<string, number | 'spread'>>;

export interface ReviewedFile {
  readonly wrappers?: Wrappers;
  readonly routed?: readonly string[];
  readonly direct?: readonly string[];
}

const sourceRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const singleFlags: ReadonlySet<string> = new Set(['--no-replace-objects', '--no-optional-locks', '--literal-pathspecs']);
const reads: ReadonlySet<string> = new Set([
  'cat-file', 'check-ref-format', 'diff', 'diff-tree', 'for-each-ref', 'ls-files', 'ls-tree', 'merge-base', 'patch-id', 'rev-parse', 'status',
]);
const internal: ReadonlySet<string> = new Set([
  'tryExecGitInProcess', 'tryExecGitSyncInProcess', 'tryExecGitWriteInProcess', 'execFixtureGit',
]);

function constantArray(name: ts.Identifier): ts.Expression | undefined {
  for (let scope: ts.Node | undefined = name.parent; scope !== undefined; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((parameter) => parameter.name.getText() === name.text)) return undefined;
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const { declarations, flags } = statement.declarationList;
      const found = declarations.find((declaration) => declaration.name.getText() === name.text);
      if (found !== undefined) return (flags & ts.NodeFlags.Const) !== 0 ? found.initializer : undefined;
    }
  }
  return undefined;
}

function listed(node: ts.Expression | undefined): string[] | undefined {
  const array = node !== undefined && ts.isIdentifier(node) ? constantArray(node) : node;
  return array !== undefined && ts.isArrayLiteralExpression(array) ? words(array.elements) : undefined;
}

function words(nodes: readonly ts.Expression[]): string[] {
  return nodes.flatMap((node): string[] => {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isTemplateExpression(node)) return [`${node.head.text}?`];
    return ts.isSpreadElement(node) ? listed(node.expression) ?? ['...'] : ['?'];
  });
}

function describe(args: readonly string[] = []): string {
  let index = 0;
  for (;;) {
    const word = args[index];
    if (word === undefined || word === '?' || word === '...') return '?';
    if (word === '-c' || word === '-C') {
      if (args[index + 1] === '...') return '?';
      index += 2;
    } else if (singleFlags.has(word) || word.startsWith('--attr-source=')) index += 1;
    else return reads.has(word) ? word : args.slice(index).join(' ');
  }
}

function routedLabel(args: readonly string[] | undefined): string | undefined {
  const label = describe(args);
  if (label === '?') return label;
  const kind = fastGitKind(args ?? []);
  if (kind === undefined) return `native ${label}`;
  return kind === 'write' || label.includes('...') ? label : undefined;
}

function isAlias(node: ts.Identifier, file: string): boolean {
  if (internal.has(node.text)) return file !== 'src/core/git.ts';
  const { parent } = node;
  return node.text === 'execGit'
    && !(ts.isCallExpression(parent) && parent.expression === node)
    && !(ts.isImportSpecifier(parent) && parent.propertyName === undefined)
    && !(ts.isFunctionDeclaration(parent) && file === 'src/core/git.ts');
}

export function scanGitCalls(file: string, text: string, wrappers: Wrappers = {}): { readonly routed: string[]; readonly direct: string[] } {
  const routed: string[] = [];
  const direct: string[] = [];
  const isGit = (node: ts.Node | undefined) => node !== undefined && ts.isStringLiteralLike(node) && node.text === 'git';
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression) ? node.expression.text : '';
      const label = callee === 'execGit' ? routedLabel(listed(node.arguments[1])) : undefined;
      if (label !== undefined) routed.push(label);
      const position = wrappers[callee];
      if (position !== undefined) direct.push(describe(position === 'spread' ? words(node.arguments) : listed(node.arguments[position])));
      node.arguments.forEach((argument, index) => {
        const next = node.arguments[index + 1];
        if (isGit(argument) && next !== undefined && !ts.isStringLiteralLike(next)) direct.push(describe(listed(next)));
      });
    }
    if (ts.isVariableDeclaration(node) && isGit(node.initializer)) direct.push('?');
    if (ts.isPropertyAssignment(node) && isGit(node.initializer) && /^(?:command|file|executable)$/.test(node.name.getText())) direct.push('?');
    if (ts.isStringLiteralLike(node) && node.text.endsWith('.test.fixture.js')) routed.push('fixture');
    if (ts.isIdentifier(node) && isAlias(node, file)) routed.push('alias');
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return { routed: routed.sort(), direct: direct.sort() };
}

export function assertReviewedGitCalls(inCore: boolean, reviewed: Readonly<Record<string, ReviewedFile>>): void {
  const unseen = new Set(Object.keys(reviewed));
  for (const name of readdirSync(sourceRoot, { recursive: true, encoding: 'utf8' })) {
    const file = `src/${name.replaceAll('\\', '/')}`;
    if (!file.endsWith('.ts') || file.includes('.test.') || file.startsWith('src/core/') !== inCore) continue;
    const text = readFileSync(join(sourceRoot, name), 'utf8');
    if (!/git/i.test(text)) continue;
    const { wrappers = {}, routed = [], direct = [] }: ReviewedFile = reviewed[file] ?? {};
    assert.deepEqual({ file, ...scanGitCalls(file, text, wrappers) }, { file, routed, direct });
    unseen.delete(file);
  }
  assert.deepEqual([...unseen], []);
}
