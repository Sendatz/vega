import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { ChangedScope, GateFinding, LineRange, RawCheckOutput } from '../types.js';

const commentOrString = /\/\/([^\n]*)|\/\*([\s\S]*?)(?:\*\/|$)|<!--([\s\S]*?)(?:-->|$)|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const directive = /^\s*[*/]?\s*(eslint-disable(?:-next-line|-line)?|@ts-(?:ignore|expect-error|nocheck))(?![\w-])/;

function scanSuppressions(file: string, source: string, ranges: readonly LineRange[]): GateFinding[] {
  const findings: GateFinding[] = [];
  let offset = 0;
  let line = 1;
  for (const token of source.matchAll(commentOrString)) {
    if (token.index === undefined) continue;
    line += source.slice(offset, token.index).split('\n').length - 1;
    offset = token.index;
    const comment = token[1] ?? token[2] ?? token[3];
    if (comment === undefined) continue;
    const lines = comment.split('\n');
    for (const [index, content] of lines.entries()) {
      const lineNumber = line + index;
      if (!ranges.some(({ start, end }) => lineNumber >= start && lineNumber <= end)) continue;
      const ruleId = directive.exec(content)?.[1];
      if (ruleId === undefined) continue;
      findings.push({
        tool: 'suppression',
        ruleId,
        file,
        line: lineNumber,
        severity: 'error',
        message: `Added a ${ruleId} directive`,
        fixHint: 'Fix the underlying issue or narrow the rule for this project.',
      });
    }
  }
  return findings;
}

const missingPathCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

function isStrictlyInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function runSuppressionAudit(
  { worktreeRoot, scope }: { readonly worktreeRoot: string; readonly scope: ChangedScope },
): Promise<RawCheckOutput> {
  const start = performance.now();
  const findings: GateFinding[] = [];
  let error: string | undefined;
  let canonicalRoot: string | undefined;
  for (const [file, ranges] of scope.changedLines) {
    if (ranges.length === 0) continue;
    const path = resolve(worktreeRoot, file);
    if (!isStrictlyInside(worktreeRoot, path)) continue;
    try {
      if (!lstatSync(path).isFile()) continue;
      canonicalRoot ??= realpathSync.native(worktreeRoot);
      const canonicalPath = realpathSync.native(path);
      if (!isStrictlyInside(canonicalRoot, canonicalPath)) continue;
      const source = readFileSync(canonicalPath);
      if (!source.includes(0)) {
        for (const finding of scanSuppressions(file, source.toString('utf8'), ranges)) findings.push(finding);
      }
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && missingPathCodes.has(cause.code)) continue;
      error = `Unable to read ${file}: ${cause instanceof Error ? cause.message : String(cause)}`;
      break;
    }
  }
  return {
    tool: 'suppression',
    mode: 'diff-lines',
    command: 'svega suppression audit',
    durationMs: performance.now() - start,
    findings,
    ...(error === undefined ? {} : { error }),
  };
}
