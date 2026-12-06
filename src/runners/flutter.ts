import { execFile } from 'node:child_process';
import { globSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { GateFinding, RawCheckOutput, StaticCheckOptions } from '../types.js';

type Executor = (command: string, args: readonly string[], cwd: string) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}>;

const exec = promisify(execFile);
const execute: Executor = async (command, args, cwd) => {
  try {
    return { exitCode: 0, ...await exec(command, args, { cwd, maxBuffer: 16 * 1024 * 1024 }) };
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'number'
      && 'stdout' in error && typeof error.stdout === 'string'
      && 'stderr' in error && typeof error.stderr === 'string') {
      return { exitCode: error.code, stdout: error.stdout, stderr: error.stderr };
    }
    throw error;
  }
};

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function isDynamicType(code: readonly RegExpExecArray[], index: number): boolean {
  const before = code[index - 1]?.[0];
  const after = code[index + 1]?.[0];
  if (before === '.' || before === '?.') return false;
  if (before === 'as' || before === 'is' || (before === '!' && code[index - 2]?.[0] === 'is')) return true;
  const next = after === '?' ? code[index + 2]?.[0] : after;
  if (next !== undefined && /^[$\p{ID_Start}]/u.test(next) && !/^(?:as|is|in|when)$/.test(next)) return true;
  if (before === '=' && code[index - 3]?.[0] === 'typedef') return true;
  if (next !== ',' && next !== '>') return false;
  let depth = 0;
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const token = code[cursor]?.[0];
    if (token === '>') depth++;
    if (token === '<') {
      if (depth === 0) return true;
      depth--;
    }
    if (depth === 0 && (token === '(' || token === '{' || token === ';' || token === '=')) break;
  }
  return false;
}

function auditDart(file: string, text: string): GateFinding[] {
  const tokens = /\/\/[^\r\n]*|#![^\r\n]*|\/\*|r?("""|'''|"|')|[$\p{ID_Start}][$\p{ID_Continue}]*|\?\.|[^\s]/gu;
  const code: RegExpExecArray[] = [];
  let token: RegExpExecArray | null;
  while ((token = tokens.exec(text)) !== null) {
    if (token[0] === '/*') {
      const comments = /\/\*|\*\//g;
      comments.lastIndex = tokens.lastIndex;
      let depth = 1;
      let delimiter: RegExpExecArray | null;
      while (depth > 0 && (delimiter = comments.exec(text)) !== null) depth += delimiter[0] === '/*' ? 1 : -1;
      tokens.lastIndex = depth === 0 ? comments.lastIndex : text.length;
    } else if (!token[0].startsWith('//') && !token[0].startsWith('#!')) {
      if (token[1] !== undefined) {
        const raw = token[0].startsWith('r');
        const quote = token[1];
        let end = tokens.lastIndex;
        while (end < text.length) {
          if (text.startsWith(quote, end)) {
            end += quote.length;
            break;
          }
          if (quote.length === 1 && (text[end] === '\n' || text[end] === '\r')) break;
          end += !raw && text[end] === '\\' ? 2 : 1;
        }
        tokens.lastIndex = end;
      }
      code.push(token);
    }
  }
  const findings: GateFinding[] = [];
  for (const [index, token] of code.entries()) {
    if (token[0] !== 'dynamic' || !isDynamicType(code, index)) continue;
    const lines = text.slice(0, token.index).split('\n');
    findings.push({
      tool: 'policy', ruleId: 'flutter/no-explicit-dynamic', file, line: lines.length,
      column: (lines.at(-1)?.length ?? 0) + 1, severity: 'error', message: 'Use a specific Dart type or Object?.',
    });
  }
  return findings;
}

async function dartPolicy({ profile, policy, targetFiles }: StaticCheckOptions): Promise<RawCheckOutput> {
  const start = Date.now();
  const mode = targetFiles === undefined ? 'baseline-fingerprint' : 'diff-lines';
  const command = 'svega Dart policy audit';
  const findings: GateFinding[] = [];
  const result = { tool: 'policy', command, mode, findings } as const;
  if ((policy?.policyPreset ?? profile.policyPreset) === 'off') return { ...result, durationMs: 0 };
  const root = resolve(profile.worktreeRoot);
  try {
    const canonicalRoot = await realpath(root);
    const candidates = targetFiles ?? globSync('**/*.dart', {
      cwd: root, exclude: (path) => ['.git', '.dart_tool', 'build', 'node_modules'].includes(path.split(sep).at(-1) ?? ''),
    });
    const paths = new Set(candidates.map((file) => resolve(root, file)));
    for (const path of [...paths].sort()) {
      if (!path.endsWith('.dart') || !isInside(root, path)) continue;
      try {
        if (!(await lstat(path)).isFile() || !isInside(canonicalRoot, await realpath(path))) continue;
        findings.push(...auditDart(relative(root, path).split(sep).join('/'), await readFile(path, 'utf8')));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return { ...result, durationMs: Date.now() - start };
  } catch (error) {
    return { ...result, durationMs: Date.now() - start, error: error instanceof Error ? error.message : String(error) };
  }
}

function parseDiagnostics(text: string, cwd: string): GateFinding[] {
  const findings: GateFinding[] = [];
  for (const row of text.split(/\r?\n/)) {
    const match = /^(ERROR|WARNING|INFO)\|[^|]*\|([^|]+)\|((?:\\.|[^|\\])+)\|(\d+)\|(\d+)\|\d+\|(.*)$/.exec(row);
    if (!match) continue;
    const [, severity, ruleId, path, line, column, message] = match;
    if (!ruleId || !path || !line || !column || message === undefined) continue;
    const unescape = (value: string) => value.replace(/\\([\\|])/g, '$1');
    findings.push({
      tool: 'flutter',
      ruleId: ruleId.toLowerCase(),
      file: relative(cwd, resolve(cwd, unescape(path))).split(sep).join('/'),
      line: Number(line),
      column: Number(column),
      severity: severity === 'ERROR' ? 'error' : 'warn',
      message: unescape(message),
    });
  }
  return findings;
}

export async function runFlutterStaticChecks(
  options: StaticCheckOptions,
  { executor = execute }: { readonly executor?: Executor } = {},
): Promise<readonly RawCheckOutput[]> {
  const { profile } = options;
  const policy = await dartPolicy(options);
  const start = Date.now();
  const analyzers = [
    ['dart', 'analyze', '--format=machine'],
    ['flutter', 'analyze', '--no-pub', '--machine'],
  ] satisfies [string, ...string[]][];
  const result = (command: string, findings: readonly GateFinding[], error?: string): RawCheckOutput =>
    ({ tool: 'flutter', mode: 'diff-lines', command, durationMs: Date.now() - start, findings,
      ...(error === undefined ? {} : { error }) });
  for (const [binary, ...args] of analyzers) {
    const command = [binary, ...args].join(' ');
    try {
      const { exitCode, stdout, stderr } = await executor(binary, args, profile.worktreeRoot);
      const findings = parseDiagnostics(stdout + '\n' + stderr, profile.worktreeRoot);
      const error = exitCode !== 0 && findings.length === 0
        ? (stderr.trim() || stdout.trim() || 'Analyzer exited with code ' + exitCode)
        : undefined;
      return [result(command, findings, error), policy];
    } catch (error) {
      if (isMissing(error)) continue;
      return [result(command, [], error instanceof Error ? error.message : String(error)), policy];
    }
  }
  return [policy];
}
