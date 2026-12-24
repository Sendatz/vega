import { posix, win32 } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { FindingParserId, GateFinding, GateTool } from '../types.js';

function findingPath(file: string, worktreeRoot: string): string {
  const path = file.replaceAll('\\', '/');
  const root = worktreeRoot.replaceAll('\\', '/');
  if (/^(?:[a-z]:\/|\/\/)/i.test(path)) {
    if (win32.parse(root).root.toLowerCase() === win32.parse(path).root.toLowerCase()) {
      return win32.relative(root, path).replaceAll('\\', '/') || '.';
    }
    return posix.relative(posix.join('/', root), posix.join('/', path)) || '.';
  }
  if (posix.isAbsolute(path)) return posix.relative(posix.join('/', root), path) || '.';
  return posix.normalize(path).replace(/\/$/, '');
}

export function parseTscOutput(output: string, worktreeRoot: string, tool: 'tsc' | 'vue-tsc' = 'tsc'): GateFinding[] {
  const findings: GateFinding[] = [];
  const lines = stripVTControlCharacters(output).split(/\r?\n/);
  for (const [index, text] of lines.entries()) {
    const match = /^(?:(.+)\((\d+),\s*(\d+)\): )?(error|warning) (TS\d+): (.*)$/.exec(text)
      ?? /^(.+):(\d+):(\d+) - (error|warning) (TS\d+): (.*)$/.exec(text);
    if (match === null) continue;
    const [, file = 'tsconfig.json', line = '1', column, severity, ruleId = '', message = ''] = match;
    const details = [message];
    for (let i = index + 1; i < lines.length; i += 1) {
      const continuation = lines[i];
      if (continuation === undefined || !/^[ \t]+\S/.test(continuation)) break;
      details.push(continuation);
    }
    findings.push({
      tool, ruleId, file: findingPath(file, worktreeRoot), line: Number(line),
      ...(column === undefined ? {} : { column: Number(column) }),
      severity: severity === 'warning' ? 'warn' : 'error',
      message: details.join('\n'),
    });
  }
  return findings;
}

function readJson(output: string): unknown {
  try {
    return JSON.parse(output.trim());
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

type Reject = () => undefined;

const ignore: Reject = () => undefined;

function collectFindings(
  items: readonly unknown[],
  parse: (item: unknown) => GateFinding[] | undefined,
): GateFinding[] | undefined {
  const findings: GateFinding[] = [];
  let unparsed = false;
  for (const item of items) {
    const parsed = parse(item);
    if (parsed === undefined) {
      unparsed = true;
      continue;
    }
    for (const finding of parsed) findings.push(finding);
  }
  return unparsed && findings.length === 0 ? undefined : findings;
}

function eslintReport(report: unknown, worktreeRoot: string, tool: GateTool, reject: Reject): GateFinding[] | undefined {
  if (!isList(report)) return undefined;
  return collectFindings(report, (entry) => {
    if (!isRecord(entry) || typeof entry.filePath !== 'string' || !isList(entry.messages)) return reject();
    const file = findingPath(entry.filePath, worktreeRoot);
    return collectFindings(entry.messages, (diagnostic) => {
      if (!isRecord(diagnostic) || typeof diagnostic.message !== 'string') return reject();
      const { severity, ruleId, fatal, line, column, message } = diagnostic;
      if (severity === 0) return undefined;
      if (severity !== 1 && severity !== 2) return reject();
      return [{
        tool, file, message,
        ruleId: typeof ruleId === 'string' ? ruleId : fatal === true ? 'parse-error' : 'eslint',
        severity: severity === 2 ? 'error' : 'warn',
        line: isPosition(line) ? line : 1,
        ...(isPosition(column) ? { column } : {}),
      }];
    });
  });
}

export function parseEslintJson(output: string, worktreeRoot: string, tool: GateTool = 'eslint'): GateFinding[] {
  return eslintReport(readJson(output), worktreeRoot, tool, ignore) ?? [];
}

function dependencyRule(
  rule: unknown, from: string, to: string, worktreeRoot: string, reject: Reject,
): GateFinding[] | undefined {
  if (!isRecord(rule) || typeof rule.name !== 'string') return reject();
  const { name, severity } = rule;
  if (severity === 'info' || severity === 'ignore') return undefined;
  if (severity !== 'error' && severity !== 'warn') return reject();
  return [{
    tool: 'depcruise', file: findingPath(from, worktreeRoot), line: 1, ruleId: name, severity,
    message: from === to ? `${from} violates ${name}.` : `${from} -> ${to} violates ${name}.`,
  }];
}

function dependencyRules(
  entry: Record<string, unknown>, from: string, to: string, worktreeRoot: string, reject: Reject,
): GateFinding[] | undefined {
  const rules = entry.rules ?? (entry.rule === undefined ? [] : [entry.rule]);
  if (!isList(rules) || (entry.valid === false && rules.length === 0)) return reject();
  return collectFindings(rules, (rule) => dependencyRule(rule, from, to, worktreeRoot, reject));
}

function depcruiseReport(
  report: unknown, worktreeRoot: string, _tool: GateTool, reject: Reject,
): GateFinding[] | undefined {
  if (!isRecord(report)) return undefined;
  if (isRecord(report.summary) && isList(report.summary.violations)) {
    return collectFindings(report.summary.violations, (entry) => {
      if (!isRecord(entry) || typeof entry.from !== 'string' || typeof entry.to !== 'string') return reject();
      return dependencyRule(entry.rule, entry.from, entry.to, worktreeRoot, reject);
    });
  }
  if (isRecord(report.summary) && report.summary.violations !== undefined) reject();
  if (!isList(report.modules)) return undefined;
  return collectFindings(report.modules, (entry) => {
    if (!isRecord(entry) || typeof entry.source !== 'string') return reject();
    const { source, dependencies = [] } = entry;
    const moduleFindings = dependencyRules(entry, source, source, worktreeRoot, reject);
    const edgeFindings = isList(dependencies) ? collectFindings(dependencies, (dependency) => {
      if (!isRecord(dependency) || typeof dependency.resolved !== 'string') return reject();
      return dependencyRules(dependency, source, dependency.resolved, worktreeRoot, reject);
    }) : reject();
    const findings = [...(moduleFindings ?? []), ...(edgeFindings ?? [])];
    return findings.length === 0 && (moduleFindings === undefined || edgeFindings === undefined) ? undefined : findings;
  });
}

export function parseDepcruiseJson(output: string, worktreeRoot: string): GateFinding[] {
  return depcruiseReport(readJson(output), worktreeRoot, 'depcruise', ignore) ?? [];
}

function sarifUriPath(uri: string): string {
  try {
    if (!/^file:\/\//i.test(uri)) return decodeURIComponent(uri);
    const { hostname, pathname } = new URL(uri);
    const path = decodeURIComponent(pathname);
    return hostname === '' ? path.replace(/^\/(?=[a-z]:\/)/i, '') : `//${hostname}${path}`;
  } catch {
    return '.';
  }
}

function sarifReport(report: unknown, worktreeRoot: string, tool: GateTool, reject: Reject): GateFinding[] | undefined {
  if (!isRecord(report) || report.version !== '2.1.0' || !isList(report.runs)) return undefined;
  return collectFindings(report.runs, (run) => {
    if (!isRecord(run)) return reject();
    if (run.results === undefined) return [];
    if (!isList(run.results)) return reject();
    return collectFindings(run.results, (result) => {
      if (!isRecord(result) || !isRecord(result.message) || typeof result.message.text !== 'string') return reject();
      const { level = 'warning', ruleId, locations } = result;
      if (level === 'none') return undefined;
      if (level !== 'error' && level !== 'warning' && level !== 'note') return reject();
      const location = isList(locations) ? locations[0] : undefined;
      const physical = isRecord(location) && isRecord(location.physicalLocation) ? location.physicalLocation : undefined;
      const uri = isRecord(physical?.artifactLocation) ? physical.artifactLocation.uri : undefined;
      const region = isRecord(physical?.region) ? physical.region : undefined;
      return [{
        tool, ruleId: typeof ruleId === 'string' ? ruleId : 'sarif',
        file: typeof uri === 'string' ? findingPath(sarifUriPath(uri), worktreeRoot) : '.',
        line: isPosition(region?.startLine) ? region.startLine : 1,
        ...(isPosition(region?.startColumn) ? { column: region.startColumn } : {}),
        severity: level === 'error' ? 'error' : 'warn', message: result.message.text,
      }];
    });
  });
}

export function parseSarifJson(output: string, worktreeRoot: string, tool: GateTool = 'custom'): GateFinding[] {
  return sarifReport(readJson(output), worktreeRoot, tool, ignore) ?? [];
}

const gateTools = {
  tsc: true,
  'vue-tsc': true,
  'js-syntax': true,
  eslint: true,
  policy: true,
  suppression: true,
  pattern: true,
  depcruise: true,
  flutter: true,
  terraform: true,
  custom: true,
  jest: true,
  vitest: true,
  'node-test': true,
  'generic-test': true,
  'test-budget': false,
  architecture: false,
} satisfies Record<GateTool, boolean>;

function isGateTool(value: unknown): value is GateTool {
  return typeof value === 'string' && Object.hasOwn(gateTools, value) && gateTools[value as GateTool];
}

function vegaReport(
  report: unknown, worktreeRoot: string, defaultTool: GateTool, reject: Reject,
): GateFinding[] | undefined {
  const entries = isRecord(report) ? report.findings : report;
  if (!isList(entries)) return undefined;
  return collectFindings(entries, (entry) => {
    if (!isRecord(entry)) return reject();
    const { tool = defaultTool, ruleId, file, line, column, severity, message, fixHint } = entry;
    if (
      !isGateTool(tool)
      || typeof ruleId !== 'string' || ruleId.trim() === ''
      || typeof file !== 'string' || file.trim() === '' || file.includes('\0')
      || !isPosition(line) || (column !== undefined && !isPosition(column))
      || (severity !== 'error' && severity !== 'warn')
      || typeof message !== 'string' || (fixHint !== undefined && typeof fixHint !== 'string')
    ) return reject();
    return [{
      tool, ruleId, file: findingPath(file, worktreeRoot), line, severity, message,
      ...(column === undefined ? {} : { column }),
      ...(fixHint === undefined ? {} : { fixHint }),
    }];
  });
}

export function parseVegaJson(output: string, worktreeRoot: string, defaultTool: GateTool = 'custom'): GateFinding[] {
  return vegaReport(readJson(output), worktreeRoot, defaultTool, ignore) ?? [];
}

interface FindingInput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly command: string;
  readonly tool: GateTool;
  readonly worktreeRoot: string;
}

const jsonParsers = {
  'eslint-json': eslintReport,
  'depcruise-json': depcruiseReport,
  sarif: sarifReport,
  'vega-json': vegaReport,
} satisfies Record<Exclude<FindingParserId, 'exit-code' | 'tsc'>,
  (report: unknown, worktreeRoot: string, tool: GateTool, reject: Reject) => GateFinding[] | undefined>;

function structuredFindings(
  parser: Exclude<FindingParserId, 'exit-code'>, { stdout, stderr, tool, worktreeRoot }: FindingInput, reject: Reject,
): GateFinding[] | undefined {
  if (parser === 'tsc') {
    const findings = parseTscOutput([stdout, stderr].join('\n'), worktreeRoot, tool === 'vue-tsc' ? tool : 'tsc');
    return findings.length > 0 ? findings : undefined;
  }
  const parse = jsonParsers[parser];
  return parse(readJson(stdout), worktreeRoot, tool, reject) ?? parse(readJson(stderr), worktreeRoot, tool, reject);
}

export function parseFindings(
  parser: FindingParserId, input: FindingInput,
): { readonly findings: readonly GateFinding[]; readonly error?: string } {
  const { stdout, stderr, exitCode, command, tool } = input;
  const output = stderr.trim() || stdout.trim();
  if (parser === 'exit-code') {
    if (exitCode === 0) return { findings: [] };
    return { findings: [{
      tool, file: '.', line: 1, ruleId: 'exit-code', severity: 'error',
      message: output || `${command} exited with code ${exitCode}.`,
    }] };
  }
  let malformed = false;
  const findings = structuredFindings(parser, input, () => { malformed = true; return undefined; });
  if (findings === undefined && exitCode !== 0) {
    const error = `${command} exited with code ${exitCode} without a ${parser} report`;
    return { findings: [], error: output === '' ? `${error}.` : `${error}: ${output}` };
  }
  if (!malformed) return { findings: findings ?? [] };
  return { findings: findings ?? [], error: `${command} returned malformed entries in its ${parser} report.` };
}
