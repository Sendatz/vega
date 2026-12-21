import { exec } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { readJsonIfExists } from '../core/cache.js';
import type { CachePaths, ContractPackConfig, TrustStatus } from '../types.js';

interface ClientCall {
  readonly file: string;
  readonly line: number;
  readonly method: string;
  readonly path: string;
}

type HttpRoute = Pick<ClientCall, 'method' | 'path'>;

export type ContractFinding = ClientCall & (
  | { readonly kind: 'path-not-found' }
  | { readonly kind: 'method-not-found'; readonly allowedMethods: readonly string[] }
);

export type ContractSpecDrift = HttpRoute & { readonly kind: 'missing-from-backend' | 'missing-from-spec' };

export type ContractReport = {
  readonly checkedCalls: number;
  readonly findings: readonly ContractFinding[];
  readonly specDrift?: readonly ContractSpecDrift[];
} & (
  | { readonly status: 'pass' | 'fail' }
  | { readonly status: 'error'; readonly error: string }
);

const methods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace', 'query'];
const sourceExtensions = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);
const skippedDirs = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage']);
const execShell = promisify(exec);

async function sourceFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && !skippedDirs.has(entry.name)) files.push(...await sourceFiles(path));
    if (entry.isFile()) files.push(path);
  }
  return files;
}

function isUnder(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

async function readClientFile(root: string, path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path);
    if (isUnder(root, real) && (await stat(real)).isFile()) return await readFile(real, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  return undefined;
}

function objectProperty(node: ts.Expression | undefined, name: string): ts.Expression | undefined {
  if (node === undefined || !ts.isObjectLiteralExpression(node)) return undefined;
  for (const property of node.properties) {
    if (ts.isPropertyAssignment(property)
      && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === name) {
      return property.initializer;
    }
  }
  return undefined;
}

function staticText(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text;
    for (const [index, span] of node.templateSpans.entries()) {
      const leadingBase = index === 0 && value === '' && span.literal.text.startsWith('/');
      value += (leadingBase ? '' : '{}') + span.literal.text;
    }
    return value;
  }
  return undefined;
}

function pathOnly(value: string): string {
  const withoutOrigin = value.replace(/^(?:https?:)?\/\/[^/?#]+/i, '');
  const path = withoutOrigin.split(/[?#]/, 1)[0] ?? '';
  return '/' + path.replace(/^\/+/, '');
}

function readCall(node: ts.CallExpression): Pick<ClientCall, 'method' | 'path'> | undefined {
  const [first, second] = node.arguments;
  const callee = node.expression;
  let path: string | undefined;
  let method: string | undefined;
  if ((ts.isIdentifier(callee) && callee.text === 'fetch')
    || (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
      && ['window', 'globalThis', 'self'].includes(callee.expression.text) && callee.name.text === 'fetch')) {
    path = staticText(first);
    const option = objectProperty(second, 'method');
    method = option === undefined ? 'GET' : staticText(option);
  } else if ((ts.isIdentifier(callee) && callee.text === 'axios')
    || (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'axios')) {
    const operation = ts.isPropertyAccessExpression(callee) ? callee.name.text : 'request';
    if (operation === 'request') {
      const config = first !== undefined && ts.isObjectLiteralExpression(first) ? first : second;
      path = staticText(first) ?? staticText(objectProperty(config, 'url'));
      const option = objectProperty(config, 'method');
      method = option === undefined ? 'GET' : staticText(option);
    } else if (methods.includes(operation)) {
      path = staticText(first);
      method = operation;
    }
  }
  if (!path || !method) return undefined;
  return { path: pathOnly(path), method: methods.includes(method.toLowerCase()) ? method.toUpperCase() : method };
}

function extractCalls(file: string, text: string): ClientCall[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const calls: ClientCall[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const call = readCall(node);
      if (call) calls.push({ ...call, file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return calls;
}

function literalText(node: ts.Expression | undefined): string | undefined {
  return node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function routePath(...parts: readonly string[]): string {
  const path = parts.join('/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
  return '/' + path.replace(/:([A-Za-z_]\w*)/g, '{$1}');
}

function namedCall(node: ts.CallExpression): string | undefined {
  const expression = node.expression;
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function decoratorCalls(node: ts.ClassDeclaration | ts.MethodDeclaration): readonly ts.CallExpression[] {
  return (ts.getDecorators(node) ?? []).map(({ expression }) => expression).filter(ts.isCallExpression);
}

async function scanBackend(root: string): Promise<HttpRoute[]> {
  const controllers: HttpRoute[] = [];
  const directRoutes: { receiver: string; route: HttpRoute }[] = [];
  const globalPrefixes = new Set<string>();
  const mounts = new Map<string, string[]>();
  for (const file of (await sourceFiles(root)).sort()) {
    if (!sourceExtensions.has(extname(file))) continue;
    const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest);
    function visit(node: ts.Node, plugin?: { readonly receiver: string; readonly prefix: string }): void {
      if (ts.isClassDeclaration(node)) {
        const controller = decoratorCalls(node).find((call) => namedCall(call) === 'Controller');
        const base = controller?.arguments[0] === undefined ? '' : literalText(controller.arguments[0]);
        if (controller !== undefined && base !== undefined) {
          for (const member of node.members.filter(ts.isMethodDeclaration)) {
            for (const call of decoratorCalls(member)) {
              const method = namedCall(call)?.toLowerCase();
              const path = call.arguments[0] === undefined ? '' : literalText(call.arguments[0]);
              if (method !== undefined && methods.includes(method) && path !== undefined) {
                controllers.push({ method: method.toUpperCase(), path: routePath(base, path) });
              }
            }
          }
        }
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)) {
        const receiver = node.expression.expression.text;
        const name = node.expression.name.text;
        const [first, second] = node.arguments;
        const path = literalText(first);
        const prefix = receiver === plugin?.receiver ? plugin.prefix : '';
        if (name === 'setGlobalPrefix' && path !== undefined) globalPrefixes.add(path);
        if (receiver === plugin?.receiver || /^(?:app|router|fastify|server|[A-Za-z_]\w*Router)$/.test(receiver)) {
          if (name === 'register' && first !== undefined && (ts.isArrowFunction(first) || ts.isFunctionExpression(first))) {
            const parameter = first.parameters[0]?.name;
            const configuredPrefix = objectProperty(second, 'prefix');
            const suffix = configuredPrefix === undefined ? '' : literalText(configuredPrefix);
            if (parameter !== undefined && ts.isIdentifier(parameter) && suffix !== undefined) {
              visit(first.body, { receiver: parameter.text, prefix: routePath(prefix, suffix) });
            }
            return;
          }
          if (name === 'use' && path?.startsWith('/') && second !== undefined && ts.isIdentifier(second)) {
            mounts.set(second.text, [...mounts.get(second.text) ?? [], path]);
          }
          if (methods.includes(name) && path?.startsWith('/')) {
            directRoutes.push({ receiver, route: { method: name.toUpperCase(), path: routePath(prefix, path) } });
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, plugin));
    }
    visit(source);
  }
  const prefixes = globalPrefixes.size === 0 ? [''] : [...globalPrefixes];
  return [
    ...controllers.flatMap(({ method, path }) => prefixes.map((prefix) => ({ method, path: routePath(prefix, path) }))),
    ...directRoutes.flatMap(({ receiver, route }) => (mounts.get(receiver) ?? [''])
      .map((prefix) => ({ ...route, path: routePath(prefix, route.path) }))),
  ];
}

function isRecord(data: unknown): data is Record<string, unknown> {
  return typeof data === 'object' && data !== null && !Array.isArray(data);
}

async function extractBackend(
  command: string,
  cwd: string,
  executor?: (command: string, cwd: string) => Promise<string>,
): Promise<HttpRoute[]> {
  const stdout = executor !== undefined
    ? await executor(command, cwd)
    : (await execShell(command, { cwd, maxBuffer: 16 * 1024 * 1024 })).stdout;
  const data: unknown = JSON.parse(stdout);
  if (!Array.isArray(data)) throw new Error('Expected the route extractor to print a JSON array.');
  const entries: unknown[] = data;
  return entries.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.method !== 'string' || !/^[A-Za-z][\w!#$%&'*+.^|~-]*$/.test(entry.method)
      || typeof entry.path !== 'string' || !entry.path.startsWith('/') || /[?#\s]/.test(entry.path)) {
      throw new Error('Invalid method or path in route extractor entry ' + (index + 1) + '.');
    }
    return { method: entry.method.toUpperCase(), path: routePath(entry.path) };
  });
}

function jsonPointer(data: unknown, pointer: string): unknown {
  if (pointer === '') return data;
  if (!pointer.startsWith('/')) return undefined;
  let current = data;
  for (const part of pointer.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(current) && /^(0|[1-9]\d*)$/.test(key)) {
      const items: unknown[] = current;
      current = items[Number(key)];
    } else if (isRecord(current) && Object.hasOwn(current, key)) current = current[key];
    else return undefined;
  }
  return current;
}

async function resolvePathItem(
  item: Record<string, unknown>,
  documentPath: string,
  documents: Map<string, unknown>,
  visited = new Set<string>(),
): Promise<Record<string, unknown>> {
  if (typeof item.$ref !== 'string') return item;
  const target = new URL(item.$ref, pathToFileURL(documentPath));
  if (target.protocol !== 'file:') throw new Error('OpenAPI path reference must be a local JSON file: ' + item.$ref);
  if (visited.has(target.href)) throw new Error('Cyclic OpenAPI path reference: ' + item.$ref);
  visited.add(target.href);
  const file = fileURLToPath(target);
  if (!documents.has(file)) documents.set(file, await readJsonIfExists(file));
  const reference = jsonPointer(documents.get(file), decodeURIComponent(target.hash.slice(1)));
  if (!isRecord(reference)) throw new Error('Cannot resolve OpenAPI path reference: ' + item.$ref);
  return { ...await resolvePathItem(reference, file, documents, visited), ...item };
}

function serverPrefixes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const servers: unknown[] = value;
  const prefixes: string[] = [];
  for (const server of servers) {
    if (!isRecord(server) || typeof server.url !== 'string') continue;
    const variables = server.variables;
    const url = server.url.replace(/\{([^}]+)\}/g, (token: string, name: string) => {
      const variable = isRecord(variables) ? variables[name] : undefined;
      return isRecord(variable) && typeof variable.default === 'string' ? variable.default : token;
    });
    prefixes.push(pathOnly(url).replace(/\/$/, ''));
  }
  return prefixes;
}

async function readPaths(specPath: string, options: { readonly required: boolean; readonly allowUnprefixed: boolean }) {
  const data = await readJsonIfExists(specPath);
  if (data === undefined) {
    if (options.required) throw new Error('OpenAPI spec was not found: ' + specPath);
    return undefined;
  }
  if (!isRecord(data) || (data.swagger !== '2.0' && (typeof data.openapi !== 'string' || !/^3\.\d+\.\d+(?:[-+].*)?$/.test(data.openapi)))
    || (data.paths !== undefined && !isRecord(data.paths))) {
    throw new Error('Expected an OpenAPI 3.x or Swagger 2.0 JSON document.');
  }
  const globalPrefixes = data.swagger === '2.0' && typeof data.basePath === 'string'
    ? [data.basePath.replace(/\/$/, '')] : serverPrefixes(data.servers);
  const documents = new Map<string, unknown>([[specPath, data]]);
  const byRoute = new Map<string, Set<string>>();
  for (const [path, value] of Object.entries(data.paths ?? {})) {
    if (!path.startsWith('/') || !isRecord(value)) continue;
    const item = await resolvePathItem(value, specPath, documents);
    const pathPrefixes = Array.isArray(item.servers) ? serverPrefixes(item.servers) : globalPrefixes;
    const operations = [
      ...methods.map((method): [string, unknown] => [method.toUpperCase(), item[method]]),
      ...Object.entries(isRecord(item.additionalOperations) ? item.additionalOperations : {}),
    ];
    if (options.allowUnprefixed && !byRoute.has(path)) byRoute.set(path, new Set());
    for (const [method, operation] of operations) {
      if (!isRecord(operation)) continue;
      const prefixes = Array.isArray(operation.servers) ? serverPrefixes(operation.servers) : pathPrefixes;
      const routePrefixes = options.allowUnprefixed ? ['', ...prefixes] : prefixes.length ? prefixes : [''];
      for (const prefix of routePrefixes) {
        const route = prefix + path;
        const allowed = byRoute.get(route) ?? new Set<string>();
        allowed.add(method);
        byRoute.set(route, allowed);
      }
    }
  }
  return byRoute;
}

function routeIndex(byRoute: ReadonlyMap<string, ReadonlySet<string>>) {
  return [...byRoute].map(([route, allowed]) => {
    const pattern = route.split(/(\{[^{}]+\})/).map((part, index) => index % 2 === 1 ? '[^/]+' :
      part.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&')).join('');
    const specificity = route.replace(/\{[^{}]+\}/g, '').length;
    return { route, allowedMethods: [...allowed], pattern: new RegExp('^' + pattern + '$'), specificity };
  }).sort((left, right) => right.specificity - left.specificity);
}

function indexBackend(routes: readonly HttpRoute[]) {
  const methodsByPath = new Map<string, Set<string>>();
  for (const { path, method } of routes) {
    const shape = routeShape(path);
    const methods = methodsByPath.get(shape) ?? new Set<string>();
    methods.add(method);
    methodsByPath.set(shape, methods);
  }
  return routeIndex(methodsByPath);
}

function routeShape(path: string): string {
  return routePath(path).replace(/\{[^{}]+\}/g, '{param}');
}

function compareRoutes(spec: ReadonlyMap<string, ReadonlySet<string>>, live: readonly HttpRoute[]): ContractSpecDrift[] {
  const key = ({ method, path }: HttpRoute) => method + ' ' + routeShape(path);
  const documented = new Map<string, HttpRoute>();
  for (const [path, methods] of spec) {
    for (const method of methods) documented.set(key({ method, path }), { method, path });
  }
  const backend = new Map(live.map((route) => [key(route), route]));
  const drift: ContractSpecDrift[] = [];
  for (const [id, route] of documented) {
    if (!backend.has(id)) drift.push({ kind: 'missing-from-backend', ...route });
  }
  for (const [id, route] of backend) {
    if (!documented.has(id)) drift.push({ kind: 'missing-from-spec', ...route });
  }
  return drift;
}

export async function runContractCheck(options: {
  readonly clientRoot: string;
  readonly openApiSpecPath?: string;
  readonly apiRoot?: string;
  readonly contract?: ContractPackConfig;
  readonly trustStatus?: TrustStatus;
  readonly trustFix?: string;
  readonly changedFiles?: readonly string[];
  readonly cachePaths: CachePaths;
  readonly executor?: (command: string, cwd: string) => Promise<string>;
}): Promise<ContractReport> {
  const root = resolve(options.clientRoot);
  const findings: ContractFinding[] = [];
  let checkedCalls = 0;
  try {
    const command = options.contract?.routeExtractor;
    if (command !== undefined && (!command.trim() || options.trustStatus !== 'trusted')) {
      const suffix = options.trustStatus !== 'trusted' && options.trustFix ? ` Run: ${options.trustFix}` : '';
      throw new Error(`Pack route extractors require trust approval and a non-empty command.${suffix}`);
    }
    const apiRoot = options.apiRoot === undefined ? undefined : resolve(root, options.apiRoot);
    const specPath = options.openApiSpecPath ?? options.contract?.openApiSpec;
    const [scanned, extracted] = await Promise.all([
      apiRoot === undefined ? [] : scanBackend(apiRoot),
      command === undefined ? [] : extractBackend(command, apiRoot ?? root, options.executor),
    ]);
    const hasBackend = apiRoot !== undefined || command !== undefined;
    const backend = [...scanned, ...extracted];
    const spec = await readPaths(resolve(root, specPath ?? 'swagger.json'), {
      required: specPath !== undefined, allowUnprefixed: !hasBackend,
    });
    const paths = hasBackend ? indexBackend(backend) : spec === undefined ? undefined : routeIndex(spec);
    if (paths === undefined) throw new Error('Provide an OpenAPI spec or an API source directory.');
    const specDrift = hasBackend && spec !== undefined ? compareRoutes(spec, backend) : undefined;
    const realRoot = await realpath(root);
    const files = options.changedFiles?.map((file) => resolve(root, file)) ?? await sourceFiles(root);
    for (const path of [...new Set(files)].sort()) {
      if (!sourceExtensions.has(extname(path)) || !isUnder(root, path)) continue;
      const contents = await readClientFile(realRoot, path);
      if (contents === undefined) continue;
      const file = relative(root, path).split(sep).join('/');
      for (const call of extractCalls(file, contents)) {
        checkedCalls++;
        const match = paths.find((candidate) => candidate.route === call.path)
          ?? paths.find((candidate) => candidate.pattern.test(call.path));
        if (!match) findings.push({ ...call, kind: 'path-not-found' });
        else if (!match.allowedMethods.includes(call.method)) {
          findings.push({ ...call, kind: 'method-not-found', allowedMethods: match.allowedMethods });
        }
      }
    }
    return { status: findings.length || specDrift?.length ? 'fail' : 'pass', checkedCalls, findings,
      ...(specDrift === undefined ? {} : { specDrift }) };
  } catch (error) {
    return { status: 'error', checkedCalls, findings, error: error instanceof Error ? error.message : String(error) };
  }
}

export function formatContractReportText(report: ContractReport): string {
  const lines = ['OpenAPI contract ' + report.status + ' (' + report.checkedCalls + ' calls checked)'];
  if (report.status === 'error') lines.push(report.error);
  for (const finding of report.findings) {
    const detail = finding.kind === 'path-not-found' ? 'path is absent from the contract'
      : 'allowed methods: ' + (finding.allowedMethods.join(', ') || 'none');
    lines.push(finding.file + ':' + finding.line + ' ' + finding.method + ' ' + finding.path + ' — ' + detail);
  }
  for (const { kind, method, path } of report.specDrift ?? []) {
    lines.push('Spec drift ' + method + ' ' + path + ' — ' +
      (kind === 'missing-from-spec' ? 'absent from the spec' : 'absent from the backend'));
  }
  return lines.join('\n');
}
