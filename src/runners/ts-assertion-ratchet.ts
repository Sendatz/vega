import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readCommittedSources } from '../core/committed-sources.js';
import { computeSmallExactDiffHunks, computeUniqueAnchorDiffHunks, execGit } from '../core/git.js';
import { applyRatchet } from '../core/ratchet.js';
import type { ChangedScope, GateFinding, RatchetedCheckResult, RawCheckOutput } from '../types.js';
import { isInside } from './generic.js';

function trySynthesizeSingleHunkDiff(
  root: string,
  file: string,
  base: string,
  current: Buffer,
): string | undefined {
  if (current.length > 65_536 || base.length > 65_536 || current.includes(0) || current.includes(0x0d) || base.includes('\r')) {
    return undefined;
  }
  if (file.includes('"') || file.includes('\\') || /[\x00-\x1f\x7f]/.test(file)) return undefined;
  if (existsSync(join(root, '.gitattributes')) || existsSync(join(root, '.git', 'info', 'attributes'))) {
    return undefined;
  }
  const curText = current.toString('utf8');
  if (curText.includes('\ufffd')) return undefined;
  const oldLines = base.length === 0 ? [] : (base.match(/[^\n]*\n|[^\n]+/g) ?? []);
  const newLines = curText.length === 0 ? [] : (curText.match(/[^\n]*\n|[^\n]+/g) ?? []);
  const hunks = computeUniqueAnchorDiffHunks(oldLines, newLines) ?? computeSmallExactDiffHunks(oldLines, newLines);
  if (hunks === undefined) return undefined;
  if (hunks.length === 0) return '';
  const oldPath = oldLines.length === 0 ? '/dev/null' : `a/${file}`;
  const newPath = newLines.length === 0 ? '/dev/null' : `b/${file}`;
  const out = [
    `diff --git a/${file} b/${file}\n`,
    `--- ${oldPath}\n`,
    `+++ ${newPath}\n`,
  ];
  for (const h of hunks) {
    const oldStart = h.oldCount === 0 ? h.oldIndex : h.oldIndex + 1;
    const newStart = h.newCount === 0 ? h.newIndex : h.newIndex + 1;
    const oldSpan = h.oldCount === 1 ? `${oldStart}` : `${oldStart},${h.oldCount}`;
    const newSpan = h.newCount === 1 ? `${newStart}` : `${newStart},${h.newCount}`;
    out.push(`@@ -${oldSpan} +${newSpan} @@\n`);
    for (let i = 0; i < h.oldCount; i++) {
      const line = oldLines[h.oldIndex + i] ?? '';
      out.push(line.endsWith('\n') ? `-${line}` : `-${line}\n\\ No newline at end of file\n`);
    }
    for (let j = 0; j < h.newCount; j++) {
      const line = newLines[h.newIndex + j] ?? '';
      out.push(line.endsWith('\n') ? `+${line}` : `+${line}\n\\ No newline at end of file\n`);
    }
  }
  return out.join('');
}

function fileDiff(root: string, baseSha: string, file: string): Promise<string> {
  return execGit(root, [
    '--literal-pathspecs', '-c', 'diff.autoRefreshIndex=false',
    'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--text',
    '--unified=0', '--inter-hunk-context=0', '--src-prefix=a/', '--dst-prefix=b/', baseSha, '--', file,
  ]);
}

function withoutCheckoutCrlf(base: string, current: string, diff: string): string {
  if (base.includes('\r') || diff.includes('\r')) return current;
  const lf = current.replaceAll('\r\n', '\n');
  return !lf.includes('\r') && lf.replaceAll('\n', '\r\n') === current ? lf : current;
}

async function unmatchedFindings(
  root: string, { baseSha, changedLines }: ChangedScope, findings: readonly GateFinding[],
): Promise<readonly GateFinding[]> {
  if (findings.length === 0) return [];
  const { matchingAssertionLocations } = await import('./ts-assertion-sites.js');
  const files = [...new Set(findings.map(({ file }) => file))];
  const baseSources = await readCommittedSources(root, baseSha, files);
  const canonicalRoot = await realpath(root);
  const matches = new Map<string, ReadonlySet<string>>();
  for (const [file, base] of baseSources) {
    const path = resolve(root, file);
    if (!isInside(resolve(root), path) || !(await lstat(path)).isFile()
      || !isInside(canonicalRoot, await realpath(path))) continue;
    const current = await readFile(path);
    const diff = current.equals(Buffer.from(base))
      ? ''
      : (trySynthesizeSingleHunkDiff(root, file, base, current) ?? await fileDiff(root, baseSha, file));
    const source = withoutCheckoutCrlf(base, current.toString('utf8'), diff);
    matches.set(file, matchingAssertionLocations(file, base, source, changedLines.get(file) ?? [], diff));
  }
  return findings.filter(({ file, line, column }) => !matches.get(file)?.has(`${line}:${column}`));
}

export async function ratchetAssertionSites(
  output: RawCheckOutput, root: string, scope: ChangedScope,
): Promise<RatchetedCheckResult> {
  try {
    const findings = await unmatchedFindings(root, scope, output.findings);
    return {
      ...applyRatchet({ ...output, findings }, scope),
      suppressedBaselineCount: output.findings.length - findings.length,
    };
  } catch (cause) {
    return applyRatchet({ ...output, error: cause instanceof Error ? cause.message : String(cause) }, scope);
  }
}

export async function ratchetStrictAssertionSites(
  output: RawCheckOutput, root: string, selected: ChangedScope, readActualScope: () => Promise<ChangedScope>,
): Promise<RatchetedCheckResult> {
  const normal = applyRatchet(output, selected);
  const blocked = new Set(normal.blocking);
  const residual = output.findings.filter((finding) =>
    finding.ruleId === 'ts/no-non-null-assertion' && !blocked.has(finding));
  if (residual.length === 0) return normal;
  try {
    const active = new Set(await unmatchedFindings(root, await readActualScope(), residual));
    const blocking = output.findings.filter((finding) => blocked.has(finding) || active.has(finding));
    return {
      ...normal,
      blocking,
      status: blocking.length > 0 ? 'fail' : 'pass',
      suppressedBaselineCount: output.findings.length - blocking.length,
    };
  } catch (cause) {
    return { ...normal, status: 'error', error: cause instanceof Error ? cause.message : String(cause) };
  }
}
