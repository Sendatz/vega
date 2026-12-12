import { createHash } from 'node:crypto';
import ts from 'typescript';
import { createSnapshotResolver } from './snapshot-resolver.js';

export interface ArchitectureModule {
  readonly id: string;
  readonly root: string;
  readonly allow: readonly string[];
}

export interface RetiredExport {
  readonly module: string;
  readonly export: string;
  readonly replacement: string;
}

export interface ArchitecturePolicy {
  readonly modules: readonly ArchitectureModule[];
  readonly retired: readonly RetiredExport[];
}

export type ArchitectureRuleId = 'architecture/forbidden-edge' | 'architecture/retired-import';
export type ArchitectureProposalKind = 'unreferenced-export' | 'duplicate-function' | 'invalid-state-candidate';

export interface ArchitectureFinding {
  readonly ruleId: ArchitectureRuleId;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly fixHint: string;
  readonly introduced: boolean;
}

export interface ArchitectureProposal {
  readonly kind: ArchitectureProposalKind;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly suggestion: string;
  readonly relatedLocations?: readonly string[];
}

export interface MigrationEdit {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly start: number;
  readonly end: number;
  readonly oldText: string;
  readonly newText: string;
}

export interface ArchitectureModuleSummary {
  readonly id: string;
  readonly root: string;
  readonly files: number;
  readonly exports: number;
  readonly dependsOn: readonly string[];
}

export interface ArchitectureSnapshotReport {
  readonly findings: readonly ArchitectureFinding[];
  readonly proposals: readonly ArchitectureProposal[];
  readonly modules: readonly ArchitectureModuleSummary[];
  readonly migrationPreview: readonly MigrationEdit[];
  readonly sourceFiles: number;
}

export class ArchitecturePolicyError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid architecture policy: ${issues.join('; ')}`);
    this.name = 'ArchitecturePolicyError';
    this.issues = issues;
  }
}

const identifierPattern = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const moduleIdPattern = /^[A-Za-z0-9_.@:-]+$/;
const scriptExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;
const testFilePattern = /(?:\.(?:test|spec)\.[^/]+$|(?:^|\/)__tests__\/)/;
const minimumFunctionNodes = 40;
const stateVocabulary = new Set([
  'loading', 'loaded', 'pending', 'success', 'succeeded', 'error', 'failed', 'failure', 'done', 'complete', 'completed',
  'idle', 'ready', 'open', 'closed', 'enabled', 'disabled', 'active', 'inactive', 'visible', 'hidden', 'valid', 'invalid',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unknownKeys(record: Record<string, unknown>, allowed: readonly string[], where: string, issues: string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) issues.push(`${where} has unknown key "${key}"`);
  }
}

function invalidRoot(root: string): string | undefined {
  if (root.includes('\\')) return 'must use "/" separators';
  if (root.startsWith('/')) return 'must be relative to the repository root';
  if (root.endsWith('/')) return 'must not end with "/"';
  if (root.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return 'must not contain empty, "." or ".." segments';
  }
  return undefined;
}

function readString(record: Record<string, unknown>, key: string, where: string, issues: string[]): string | undefined {
  const value = record[key];
  if (typeof value !== 'string' || value === '' || value !== value.trim()) {
    issues.push(`${where}.${key} must be a non-empty string without surrounding whitespace`);
    return undefined;
  }
  return value;
}

function parseModule(raw: unknown, index: number, issues: string[]): ArchitectureModule | undefined {
  const where = `modules[${index}]`;
  if (!isRecord(raw)) {
    issues.push(`${where} must be an object`);
    return undefined;
  }
  unknownKeys(raw, ['id', 'root', 'allow'], where, issues);
  const id = readString(raw, 'id', where, issues);
  const root = readString(raw, 'root', where, issues);
  if (id !== undefined && !moduleIdPattern.test(id)) issues.push(`${where}.id contains unsupported characters`);
  if (root !== undefined) {
    const problem = invalidRoot(root);
    if (problem !== undefined) issues.push(`${where}.root ${problem}`);
  }
  const allow = raw.allow;
  if (!Array.isArray(allow) || !allow.every((entry): entry is string => typeof entry === 'string' && entry !== '')) {
    issues.push(`${where}.allow must be an array of non-empty strings`);
    return undefined;
  }
  return id === undefined || root === undefined ? undefined : { id, root, allow };
}

function parseRetired(raw: unknown, index: number, issues: string[]): RetiredExport | undefined {
  const where = `retired[${index}]`;
  if (!isRecord(raw)) {
    issues.push(`${where} must be an object`);
    return undefined;
  }
  unknownKeys(raw, ['module', 'export', 'replacement'], where, issues);
  const module = readString(raw, 'module', where, issues);
  const exported = readString(raw, 'export', where, issues);
  const replacement = readString(raw, 'replacement', where, issues);
  if (module === undefined || exported === undefined || replacement === undefined) return undefined;
  if (exported === replacement) issues.push(`${where}.replacement must differ from export`);
  return { module, export: exported, replacement };
}

function duplicates(values: readonly string[]): string[] {
  return [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];
}

export function parseArchitecturePolicy(input: unknown): ArchitecturePolicy {
  const issues: string[] = [];
  if (!isRecord(input)) throw new ArchitecturePolicyError(['policy must be an object']);
  unknownKeys(input, ['modules', 'retired'], 'policy', issues);
  const rawModules = input.modules;
  const rawRetired = input.retired;
  if (!Array.isArray(rawModules)) issues.push('policy.modules must be an array');
  if (!Array.isArray(rawRetired)) issues.push('policy.retired must be an array');
  const modules = (Array.isArray(rawModules) ? rawModules as unknown[] : [])
    .map((entry, index) => parseModule(entry, index, issues))
    .filter((entry): entry is ArchitectureModule => entry !== undefined);
  const retired = (Array.isArray(rawRetired) ? rawRetired as unknown[] : [])
    .map((entry, index) => parseRetired(entry, index, issues))
    .filter((entry): entry is RetiredExport => entry !== undefined);

  for (const id of duplicates(modules.map((entry) => entry.id))) issues.push(`duplicate module id "${id}"`);
  for (const root of duplicates(modules.map((entry) => entry.root))) issues.push(`duplicate module root "${root}"`);
  const ids = new Set(modules.map((entry) => entry.id));
  for (const entry of modules) {
    for (const id of duplicates(entry.allow)) issues.push(`module "${entry.id}" lists "${id}" twice in allow`);
    for (const target of entry.allow) {
      if (target === entry.id) issues.push(`module "${entry.id}" must not allow itself`);
      else if (!ids.has(target)) issues.push(`module "${entry.id}" allows unknown module "${target}"`);
    }
  }
  for (const entry of retired) {
    if (!ids.has(entry.module)) issues.push(`retired export "${entry.export}" names unknown module "${entry.module}"`);
  }
  for (const key of duplicates(retired.map((entry) => `${entry.module}#${entry.export}`))) {
    issues.push(`duplicate retired entry "${key}"`);
  }
  if (issues.length > 0) throw new ArchitecturePolicyError(issues);
  return { modules, retired };
}

interface ImportSource {
  readonly target: string;
  readonly imported: string;
}

interface ExportEntry {
  readonly name: string;
  readonly line: number;
  readonly column: number;
  readonly kind: 'local' | 'namespace';
  readonly from?: ImportSource;
  readonly local?: string;
  readonly typeOnlyName?: string;
}

interface UnresolvedSource {
  readonly specifier: string;
  readonly imported: string;
}

type ExplicitBinding = ImportSource | UnresolvedSource | string;

interface ImportBinding {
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

interface Dependency {
  readonly file: string;
  readonly specifier: string;
  readonly target: string;
  readonly line: number;
  readonly column: number;
  readonly bindings: readonly ImportBinding[];
  readonly wholeFile: boolean;
}

interface FunctionShape {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly column: number;
  readonly hash: string;
}

interface FileFacts {
  readonly exports: Map<string, ExportEntry>;
  readonly bindings: Map<string, ExplicitBinding[]>;
  readonly stars: string[];
  readonly imports: Map<string, ImportSource>;
  readonly dependencies: Dependency[];
  readonly functions: FunctionShape[];
  readonly stateCandidates: ArchitectureProposal[];
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function moduleOf(policy: ArchitecturePolicy, file: string): ArchitectureModule | undefined {
  let best: ArchitectureModule | undefined;
  for (const entry of policy.modules) {
    if (file !== entry.root && !file.startsWith(`${entry.root}/`)) continue;
    if (best === undefined || entry.root.length > best.root.length) best = entry;
  }
  return best;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

function bindingNames(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));
}

function serializeShape(node: ts.Node, parameters: ReadonlyMap<string, number>): string {
  if (ts.isIdentifier(node)) {
    const position = parameters.get(node.text);
    return position === undefined ? `I:${node.text}` : `P${position}`;
  }
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return `L:${node.text}`;
  const children: string[] = [];
  ts.forEachChild(node, (child) => { children.push(serializeShape(child, parameters)); });
  return `${node.kind}(${children.join(',')})`;
}

function countNodes(node: ts.Node): number {
  let count = 1;
  ts.forEachChild(node, (child) => { count += countNodes(child); });
  return count;
}

function normalizedStateName(name: string): string {
  return name.replace(/^(?:is|has|was|should|can)(?=[A-Z_])/, '').replace(/[_-]/g, '').toLowerCase();
}

function isBooleanType(type: ts.TypeNode | undefined): boolean {
  if (type === undefined) return false;
  if (type.kind === ts.SyntaxKind.BooleanKeyword) return true;
  return ts.isLiteralTypeNode(type)
    && (type.literal.kind === ts.SyntaxKind.TrueKeyword || type.literal.kind === ts.SyntaxKind.FalseKeyword);
}

function memberName(member: ts.TypeElement | ts.ClassElement): string | undefined {
  const name = member.name;
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : undefined;
}

function stateProposal(
  file: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  label: string,
  members: readonly (ts.TypeElement | ts.ClassElement)[],
): ArchitectureProposal | undefined {
  const flags = members.flatMap((member) => {
    const name = memberName(member);
    const type = ts.isPropertySignature(member) || ts.isPropertyDeclaration(member) ? member.type : undefined;
    return name !== undefined && isBooleanType(type) && stateVocabulary.has(normalizedStateName(name)) ? [name] : [];
  });
  if (new Set(flags.map(normalizedStateName)).size < 2) return undefined;
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return {
    kind: 'invalid-state-candidate',
    file,
    line: line + 1,
    column: character + 1,
    message: `${label} declares lifecycle booleans (${flags.join(', ')}) whose combinations can be contradictory.`,
    suggestion: `Replace the booleans with one discriminated union, for example a "status" field with one literal per state.`,
  };
}

function importBindings(sourceFile: ts.SourceFile, clause: ts.ImportClause | undefined, statementTypeOnly: boolean): {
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

function binding(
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

function collectFacts(file: string, text: string, resolve: ReturnType<typeof createSnapshotResolver>): FileFacts {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const facts: FileFacts = { exports: new Map(), bindings: new Map(), stars: [], imports: new Map(), dependencies: [], functions: [], stateCandidates: [] };
  const position = (node: ts.Node): { line: number; column: number } => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return { line: line + 1, column: character + 1 };
  };
  const addExport = (
    name: string, node: ts.Node, from?: ImportSource, local?: string, kind: ExportEntry['kind'] = 'local', typeOnlyName?: string,
  ): void => {
    const declared = name === 'default' && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
      || ts.isInterfaceDeclaration(node)) ? node.name?.text : undefined;
    const site = kind === 'namespace' || ts.isExportAssignment(node) ? `${node.pos}` : undefined;
    bindExport(facts, name, from ?? local ?? declared ?? site ?? name);
    facts.exports.set(name, {
      name, kind, ...position(node), ...(from === undefined ? {} : { from }), ...(local === undefined ? {} : { local }),
      ...(typeOnlyName === undefined ? {} : { typeOnlyName }),
    });
  };
  const addDependency = (specifier: string, node: ts.Node, bindings: ImportBinding[], wholeFile: boolean): string | undefined => {
    const target = resolve(file, specifier);
    if (target !== undefined) facts.dependencies.push({ file, specifier, target, ...position(node), bindings, wholeFile });
    return target;
  };

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const { bindings, wholeFile } = importBindings(sourceFile, statement.importClause, statement.importClause?.isTypeOnly === true);
      const target = addDependency(statement.moduleSpecifier.text, statement, bindings, wholeFile);
      if (target !== undefined) {
        for (const bound of bindings) facts.imports.set(bound.local, { target, imported: bound.imported });
      }
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)
      && ts.isStringLiteral(statement.moduleReference.expression)) {
      addDependency(statement.moduleReference.expression.text, statement, [], true);
    } else if (ts.isExportDeclaration(statement)) {
      collectExportDeclaration(sourceFile, statement, facts, addExport, addDependency);
    } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      addExport('default', statement, undefined, undefined, 'local', localTypeName(sourceFile, statement.expression));
    } else if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      collectDeclaredExports(statement, addExport);
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const [argument] = node.arguments;
      const dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword
        ? node.arguments.length <= 2
        : ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length === 1;
      if (dynamic && argument !== undefined && ts.isStringLiteralLike(argument)) addDependency(argument.text, node, [], true);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      addDependency(node.argument.literal.text, node, [], true);
    }
    collectFunction(file, sourceFile, node, facts);
    collectStateCandidate(file, sourceFile, node, facts);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return facts;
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

function sharesNameWithValue(declaration: ts.InterfaceDeclaration | ts.TypeAliasDeclaration): boolean {
  const name = declaration.name.text;
  return hoistsVar(declaration.getSourceFile(), name) || declaration.getSourceFile().statements.some((statement) => ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.some((variable) => bindingNames(variable.name).some((bound) => bound.text === name))
    : ts.isImportDeclaration(statement)
      ? importsName(statement.importClause, name)
      : (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)
        || ts.isModuleDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) && statement.name?.text === name);
}

function isDefaultExport(statement: ts.Statement): boolean {
  if (ts.isExportAssignment(statement)) return true;
  if (!ts.isExportDeclaration(statement)) return hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
  const clause = statement.exportClause;
  if (clause === undefined) return false;
  return ts.isNamespaceExport(clause) ? clause.name.text === 'default' : clause.elements.some((element) => element.name.text === 'default');
}

function localTypeName(sourceFile: ts.SourceFile, expression: ts.Expression): string | undefined {
  if (!ts.isIdentifier(expression) || sourceFile.statements.filter(isDefaultExport).length > 1) return undefined;
  const [declaration, ...others] = sourceFile.statements.filter((statement): statement is ts.InterfaceDeclaration | ts.TypeAliasDeclaration =>
    (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name.text === expression.text);
  return declaration === undefined || others.length > 0 || sharesNameWithValue(declaration) ? undefined : expression.text;
}

function collectDeclaredExports(
  statement: ts.Statement,
  addExport: (name: string, node: ts.Node, from?: ImportSource, local?: string) => void,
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

function bindExport(facts: FileFacts, name: string, bound: ExplicitBinding): void {
  facts.bindings.set(name, [...facts.bindings.get(name) ?? [], bound]);
}

function hasCompetingBindings(facts: FileFacts, name: string): boolean {
  const identities = (facts.bindings.get(name) ?? []).map((bound) => {
    const source = typeof bound === 'string' ? facts.imports.get(bound) ?? bound : bound;
    if (typeof source === 'string') return JSON.stringify(['local', source]);
    return JSON.stringify('target' in source
      ? ['resolved', source.target, source.imported]
      : ['unresolved', source.specifier, source.imported]);
  });
  return new Set(identities).size > 1;
}

function collectExportDeclaration(
  sourceFile: ts.SourceFile,
  statement: ts.ExportDeclaration,
  facts: FileFacts,
  addExport: (name: string, node: ts.Node, from?: ImportSource, local?: string, kind?: ExportEntry['kind']) => void,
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
    if (target !== undefined) facts.stars.push(target);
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

function collectFunction(file: string, sourceFile: ts.SourceFile, node: ts.Node, facts: FileFacts): void {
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
  if (name === undefined || fn?.body === undefined || countNodes(fn.body) < minimumFunctionNodes) return;
  const parameters = new Map<string, number>();
  fn.parameters.forEach((parameter, index) => {
    if (ts.isIdentifier(parameter.name)) parameters.set(parameter.name.text, index);
  });
  const hash = createHash('sha256').update(serializeShape(fn.body, parameters)).digest('hex').slice(0, 16);
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  facts.functions.push({ file, name, line: line + 1, column: character + 1, hash });
}

function collectStateCandidate(file: string, sourceFile: ts.SourceFile, node: ts.Node, facts: FileFacts): void {
  let proposal: ArchitectureProposal | undefined;
  if (ts.isInterfaceDeclaration(node)) {
    proposal = stateProposal(file, sourceFile, node, `Interface ${node.name.text}`, node.members);
  } else if (ts.isTypeAliasDeclaration(node) && ts.isTypeLiteralNode(node.type)) {
    proposal = stateProposal(file, sourceFile, node, `Type ${node.name.text}`, node.type.members);
  } else if (ts.isClassDeclaration(node)) {
    proposal = stateProposal(file, sourceFile, node, `Class ${node.name?.text ?? '(anonymous)'}`, node.members);
  }
  if (proposal !== undefined) facts.stateCandidates.push(proposal);
}

interface Definition {
  readonly file: string;
  readonly name: string;
}

function resolveExportChain(
  facts: ReadonlyMap<string, FileFacts>,
  file: string,
  name: string,
  seen = new Set<string>(),
): readonly [...Definition[], Definition] | undefined {
  const key = `${file}\0${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const fileFacts = facts.get(file);
  const entry = fileFacts?.exports.get(name);
  if (entry?.from !== undefined) {
    const rest = resolveExportChain(facts, entry.from.target, entry.from.imported, seen);
    return rest === undefined ? undefined : [{ file, name }, ...rest];
  }
  if (entry !== undefined) return [{ file, name }];
  if (name === 'default') return undefined;
  for (const star of fileFacts?.stars ?? []) {
    const found = resolveExportChain(facts, star, name, seen);
    if (found !== undefined) return [{ file, name }, ...found];
  }
  return undefined;
}

const competingOrigin = 'competing';

function exportOrigins(
  facts: ReadonlyMap<string, FileFacts>,
  file: string,
  name: string,
  typeOnly: boolean,
  seen = new Set<string>(),
): ReadonlySet<string> {
  const key = `${file}\0${name}`;
  if (seen.has(key)) return new Set();
  seen.add(key);
  const fileFacts = facts.get(file);
  if (fileFacts !== undefined && hasCompetingBindings(fileFacts, name)) return new Set([competingOrigin]);
  const entry = fileFacts?.exports.get(name);
  if (entry !== undefined) {
    const source = entry.from ?? (entry.local === undefined ? undefined : fileFacts?.imports.get(entry.local));
    return source === undefined
      ? new Set([`${file}\0${entry.kind}\0${entry.local ?? (typeOnly ? entry.typeOnlyName : undefined) ?? name}`])
      : exportOrigins(facts, source.target, source.imported, typeOnly, seen);
  }
  if (name === 'default') return new Set();
  return new Set((fileFacts?.stars ?? []).flatMap((star) => [...exportOrigins(facts, star, name, typeOnly, seen)]));
}

function replacementText(old: ImportBinding, replacement: string): string {
  const [from, to] = old.importedSpan;
  const head = `${old.oldText.slice(0, from)}${replacement}`;
  if (old.local === replacement) return head;
  return `${head}${old.oldText.slice(to) || ` as ${old.local}`}`;
}

function detectViolations(
  policy: ArchitecturePolicy,
  facts: ReadonlyMap<string, FileFacts>,
): { findings: Omit<ArchitectureFinding, 'introduced'>[]; edits: MigrationEdit[] } {
  const findings: Omit<ArchitectureFinding, 'introduced'>[] = [];
  const edits: MigrationEdit[] = [];
  const retired = new Map(policy.retired.map((entry) => [`${entry.module}\0${entry.export}`, entry]));
  for (const [file, fileFacts] of facts) {
    const owner = moduleOf(policy, file);
    for (const dependency of fileFacts.dependencies) {
      const target = moduleOf(policy, dependency.target);
      if (owner !== undefined && target !== undefined && owner.id !== target.id && !owner.allow.includes(target.id)) {
        findings.push({
          ruleId: 'architecture/forbidden-edge',
          file,
          line: dependency.line,
          column: dependency.column,
          message: `Module "${owner.id}" must not depend on module "${target.id}" (imports "${dependency.specifier}").`,
          fixHint: `Route the dependency through an allowed module or add "${target.id}" to "${owner.id}".allow in the policy.`,
        });
      }
      for (const bound of dependency.bindings) {
        const chain = resolveExportChain(facts, dependency.target, bound.imported) ?? [{ file: dependency.target, name: bound.imported }];
        const entry = chain.map((site) => {
          const module = moduleOf(policy, site.file);
          return module === undefined || module.id === owner?.id ? undefined : retired.get(`${module.id}\0${site.name}`);
        }).find((match) => match !== undefined);
        if (entry === undefined) continue;
        const origins = exportOrigins(facts, dependency.target, entry.replacement, bound.typeOnly);
        const supplied = identifierPattern.test(entry.replacement) && origins.size === 1 && !origins.has(competingOrigin);
        findings.push({
          ruleId: 'architecture/retired-import',
          file,
          line: bound.line,
          column: bound.column,
          message: `"${bound.imported}" from module "${entry.module}" is retired; use "${entry.replacement}".`,
          fixHint: supplied && bound.editable
            ? `Import "${entry.replacement}" and keep the local name "${bound.local}" (see migration preview).`
            : `Switch to "${entry.replacement}"; it does not name exactly one export of "${dependency.specifier}" so no automatic edit is offered.`,
        });
        if (supplied && bound.editable) {
          edits.push({
            file, line: bound.line, column: bound.column, start: bound.start, end: bound.end,
            oldText: bound.oldText, newText: replacementText(bound, entry.replacement),
          });
        }
      }
    }
  }
  return { findings, edits };
}

function referencedExports(facts: ReadonlyMap<string, FileFacts>): { names: Set<string>; files: Set<string> } {
  const names = new Set<string>();
  const files = new Set<string>();
  for (const fileFacts of facts.values()) {
    for (const dependency of fileFacts.dependencies) {
      if (dependency.wholeFile) files.add(dependency.target);
      for (const bound of dependency.bindings) {
        const definition = resolveExportChain(facts, dependency.target, bound.imported)?.at(-1);
        if (definition !== undefined) names.add(`${definition.file}\0${definition.name}`);
      }
    }
    for (const star of fileFacts.stars) files.add(star);
  }
  return { names, files };
}

function unreferencedExportProposals(facts: ReadonlyMap<string, FileFacts>): ArchitectureProposal[] {
  const referenced = referencedExports(facts);
  const proposals: ArchitectureProposal[] = [];
  for (const [file, fileFacts] of facts) {
    if (testFilePattern.test(file) || referenced.files.has(file)) continue;
    for (const entry of fileFacts.exports.values()) {
      if (entry.from !== undefined || referenced.names.has(`${file}\0${entry.name}`)) continue;
      proposals.push({
        kind: 'unreferenced-export',
        file,
        line: entry.line,
        column: entry.column,
        message: `Export "${entry.name}" is not imported anywhere in this snapshot.`,
        suggestion: 'Drop the export keyword, or delete the declaration if it has no other use. Keep it if it is public package API.',
      });
    }
  }
  return proposals;
}

function duplicateFunctionProposals(facts: ReadonlyMap<string, FileFacts>): ArchitectureProposal[] {
  const groups = new Map<string, FunctionShape[]>();
  for (const [file, fileFacts] of facts) {
    if (testFilePattern.test(file)) continue;
    for (const shape of fileFacts.functions) groups.set(shape.hash, [...groups.get(shape.hash) ?? [], shape]);
  }
  const proposals: ArchitectureProposal[] = [];
  for (const group of groups.values()) {
    const [first, ...rest] = group;
    if (first === undefined || rest.length === 0) continue;
    const places = group.map((shape) => `${shape.file}:${shape.line} ${shape.name}`);
    proposals.push({
      kind: 'duplicate-function',
      file: first.file,
      line: first.line,
      column: first.column,
      message: `Function "${first.name}" has the same body shape as ${rest.length} other function(s).`,
      suggestion: 'Extract one shared function in the module that owns the behavior and call it from each location.',
      relatedLocations: places,
    });
  }
  return proposals;
}

function summarizeModules(policy: ArchitecturePolicy, facts: ReadonlyMap<string, FileFacts>): ArchitectureModuleSummary[] {
  return policy.modules.map((entry) => {
    const files = [...facts.keys()].filter((file) => moduleOf(policy, file)?.id === entry.id);
    const dependsOn = new Set<string>();
    let exports = 0;
    for (const file of files) {
      const fileFacts = facts.get(file);
      exports += fileFacts?.exports.size ?? 0;
      for (const dependency of fileFacts?.dependencies ?? []) {
        const target = moduleOf(policy, dependency.target);
        if (target !== undefined && target.id !== entry.id) dependsOn.add(target.id);
      }
    }
    return { id: entry.id, root: entry.root, files: files.length, exports, dependsOn: [...dependsOn].sort() };
  });
}

function compareLocations(a: { file: string; line: number; column: number }, b: { file: string; line: number; column: number }): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  return a.line - b.line || a.column - b.column;
}

export function isArchitectureSourcePath(path: string): boolean {
  return scriptExtensions.some((extension) => path.endsWith(extension));
}

export function analyzeArchitectureSnapshot(
  sources: ReadonlyMap<string, string>,
  policy: ArchitecturePolicy,
): ArchitectureSnapshotReport {
  const paths = [...sources.keys()].filter(isArchitectureSourcePath).sort();
  const resolve = createSnapshotResolver(new Set(paths));
  const facts = new Map<string, FileFacts>();
  for (const path of paths) facts.set(path, collectFacts(path, sources.get(path) ?? '', resolve));
  const violations = detectViolations(policy, facts);
  const proposals = [
    ...unreferencedExportProposals(facts),
    ...duplicateFunctionProposals(facts),
    ...[...facts.values()].flatMap((fileFacts) => fileFacts.stateCandidates),
  ].sort(compareLocations);
  return {
    findings: violations.findings.sort(compareLocations).map((finding) => ({ ...finding, introduced: true })),
    proposals,
    modules: summarizeModules(policy, facts),
    migrationPreview: violations.edits.sort(compareLocations),
    sourceFiles: paths.length,
  };
}

function ratchetKey(finding: ArchitectureFinding): string {
  return `${finding.ruleId}\0${finding.file}\0${finding.message}`;
}

export function ratchetFindings(
  head: readonly ArchitectureFinding[],
  base: readonly ArchitectureFinding[],
): ArchitectureFinding[] {
  const remaining = new Map<string, number>();
  for (const finding of base) remaining.set(ratchetKey(finding), (remaining.get(ratchetKey(finding)) ?? 0) + 1);
  return head.map((finding) => {
    const key = ratchetKey(finding);
    const left = remaining.get(key) ?? 0;
    if (left > 0) remaining.set(key, left - 1);
    return { ...finding, introduced: left === 0 };
  });
}
