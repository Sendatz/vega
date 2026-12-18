import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readCommittedSources } from '../core/committed-sources.js';
import { execGit } from '../core/git.js';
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
  if ((base.length > 0 && !base.endsWith('\n')) || (current.length > 0 && current[current.length - 1] !== 0x0a)) {
    return undefined;
  }
  if (existsSync(join(root, '.gitattributes')) || existsSync(join(root, '.git', 'info', 'attributes'))) {
    return undefined;
  }
  const curText = current.toString('utf8');
  if (curText.includes('\ufffd')) return undefined;
  const oldLines = base.match(/[^\n]*\n/g) ?? [];
  const newLines = curText.match(/[^\n]*\n/g) ?? [];
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= prefix && endNew >= prefix && oldLines[endOld] === newLines[endNew]) {
    endOld -= 1;
    endNew -= 1;
  }
  const oldMid = oldLines.slice(prefix, endOld + 1);
  const newMid = newLines.slice(prefix, endNew + 1);
  if (oldMid.length === 0 && newMid.length === 0) return '';
  if (oldMid.length === 0) {
    if ((prefix > 0 && newMid[newMid.length - 1] === newLines[prefix - 1])
      || (endNew + 1 < newLines.length && newMid[0] === newLines[endNew + 1])) return undefined;
  } else if (newMid.length === 0) {
    if ((prefix > 0 && oldMid[oldMid.length - 1] === oldLines[prefix - 1])
      || (endOld + 1 < oldLines.length && oldMid[0] === oldLines[endOld + 1])) return undefined;
  } else {
    const newSet = new Set(newMid);
    if (oldMid.some((line) => newSet.has(line))) return undefined;
  }
  const oldStart = oldMid.length === 0 ? prefix : prefix + 1;
  const newStart = newMid.length === 0 ? prefix : prefix + 1;
  const oldSpan = oldMid.length === 1 ? `${oldStart}` : `${oldStart},${oldMid.length}`;
  const newSpan = newMid.length === 1 ? `${newStart}` : `${newStart},${newMid.length}`;
  const oldPath = oldLines.length === 0 ? '/dev/null' : `a/${file}`;
  const newPath = newLines.length === 0 ? '/dev/null' : `b/${file}`;
  return [
    `diff --git a/${file} b/${file}\n`,
    `--- ${oldPath}\n`,
    `+++ ${newPath}\n`,
    `@@ -${oldSpan} +${newSpan} @@\n`,
    ...oldMid.map((line) => `-${line}`),
    ...newMid.map((line) => `+${line}`),
  ].join('');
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
