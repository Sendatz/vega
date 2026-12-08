import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type {
  ChangedScope, GateFinding, LineRange, PatternCheckDefinition, RatchetMode, RawCheckOutput,
} from '../types.js';
import { matchesPatternLine, matchesPolicyPattern, validatePatternCheck } from './policy-pack.js';

const MAX_PATTERN_FILE_BYTES = 1024 * 1024;
const MAX_PATTERN_LINE_CHARS = 16_384;
const MODE_ORDER: readonly RatchetMode[] = ['diff-lines', 'diff-files', 'baseline-fingerprint'];

export function matchesPatternFiles(filesSpec: string | undefined, filePath: string): boolean {
  if (filesSpec === undefined) return true;
  const patterns = filesSpec.split(',').map((part) => part.trim()).filter(Boolean);
  if (patterns.length === 0) return true;
  const normalized = filePath.replaceAll('\\', '/');
  return patterns.some((pattern) =>
    matchesPolicyPattern(pattern, normalized)
    || (!pattern.includes('/') && matchesPolicyPattern(`**/${pattern}`, normalized)),
  );
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function lineInRanges(lineNumber: number, ranges: readonly LineRange[]): boolean {
  return ranges.some(({ start, end }) => lineNumber >= start && lineNumber <= end);
}

async function readSafeFileLines(rootReal: string, file: string): Promise<readonly string[] | undefined> {
  const path = resolve(rootReal, file);
  if (!isWithinRoot(rootReal, path)) return undefined;
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return undefined;
    }
    throw error;
  }
  let targetPath = path;
  if (info.isSymbolicLink()) {
    try {
      targetPath = await realpath(path);
    } catch {
      return undefined;
    }
    if (!isWithinRoot(rootReal, targetPath)) return undefined;
    info = await lstat(targetPath);
  }
  if (!info.isFile() || info.size > MAX_PATTERN_FILE_BYTES) return undefined;
  const bytes = await readFile(targetPath);
  if (bytes.length === 0 || bytes.includes(0)) return undefined;
  return bytes.toString('utf8').split(/\r?\n/);
}

export async function runPatternAudit(options: {
  readonly worktreeRoot: string;
  readonly scope: ChangedScope;
  readonly rules: readonly PatternCheckDefinition[];
}): Promise<readonly RawCheckOutput[]> {
  const active = options.rules.filter((rule) => !rule.disabled);
  if (active.length === 0) return [];
  const start = performance.now();
  for (const rule of active) validatePatternCheck(rule);

  const byMode = new Map<RatchetMode, PatternCheckDefinition[]>();
  for (const rule of active) {
    const mode = rule.ratchetMode ?? 'diff-lines';
    const list = byMode.get(mode);
    if (list === undefined) byMode.set(mode, [rule]);
    else list.push(rule);
  }

  const rootReal = await realpath(options.worktreeRoot);
  const candidateFiles = [...new Set([...options.scope.changedFiles, ...options.scope.changedLines.keys()])].sort();
  const linesCache = new Map<string, readonly string[] | undefined>();

  const loadLines = async (file: string): Promise<readonly string[] | undefined> => {
    if (linesCache.has(file)) return linesCache.get(file);
    const lines = await readSafeFileLines(rootReal, file);
    linesCache.set(file, lines);
    return lines;
  };

  const outputs: RawCheckOutput[] = [];
  for (const mode of MODE_ORDER) {
    const modeRules = byMode.get(mode);
    if (modeRules === undefined || modeRules.length === 0) continue;
    const findings: GateFinding[] = [];
    let error: string | undefined;

    for (const file of candidateFiles) {
      const matchingRules = modeRules.filter((rule) => matchesPatternFiles(rule.files, file));
      if (matchingRules.length === 0) continue;
      const ranges = mode === 'diff-lines' ? options.scope.changedLines.get(file) : undefined;
      if (mode === 'diff-lines' && (ranges === undefined || ranges.length === 0)) continue;

      let lines: readonly string[] | undefined;
      try {
        lines = await loadLines(file);
      } catch (cause) {
        error = `Unable to read ${file}: ${cause instanceof Error ? cause.message : String(cause)}`;
        break;
      }
      if (lines === undefined) continue;

      for (let index = 0; index < lines.length; index++) {
        const lineNumber = index + 1;
        if (ranges !== undefined && !lineInRanges(lineNumber, ranges)) continue;
        const text = lines[index];
        if (text === undefined || text.length > MAX_PATTERN_LINE_CHARS) continue;
        for (const rule of matchingRules) {
          if (!matchesPatternLine(rule, text)) continue;
          findings.push({
            tool: 'pattern',
            ruleId: rule.id,
            file,
            line: lineNumber,
            severity: rule.severity ?? 'error',
            message: rule.reason,
            ...(rule.suggestedFix === undefined ? {} : { fixHint: rule.suggestedFix }),
          });
        }
      }
    }

    outputs.push({
      tool: 'pattern',
      mode,
      command: 'svega pattern audit',
      durationMs: performance.now() - start,
      findings,
      ...(error === undefined ? {} : { error }),
    });
  }
  return outputs;
}
