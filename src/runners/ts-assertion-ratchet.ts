import { existsSync, readFileSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readCommittedSources } from '../core/committed-sources.js';
import { computeSmallExactDiffHunks, computeUniqueAnchorDiffHunks, execGit } from '../core/git.js';
import { applyRatchet } from '../core/ratchet.js';
import type { ChangedScope, GateFinding, RatchetedCheckResult, RawCheckOutput } from '../types.js';
import { isInside } from './generic.js';

function readSimpleCrlfFilterState(root: string, file: string): { readonly ok: boolean; readonly cleanCrlf: boolean } {
  if (existsSync(join(root, '.gitattributes'))) {
    let raw = '';
    try { raw = readFileSync(join(root, '.gitattributes'), 'utf8'); } catch { return { ok: false, cleanCrlf: false }; }
    if (raw.trim() !== '*.ts binary') return { ok: false, cleanCrlf: false };
  }
  let infoEolCrlf = false;
  const infoAttrPath = join(root, '.git', 'info', 'attributes');
  if (existsSync(infoAttrPath)) {
    let raw = '';
    try { raw = readFileSync(infoAttrPath, 'utf8'); } catch { return { ok: false, cleanCrlf: false }; }
    if (raw.trim() !== '*.ts text eol=crlf') return { ok: false, cleanCrlf: false };
    infoEolCrlf = file.endsWith('.ts');
  }
  let autocrlf = false;
  const cfgPath = join(root, '.git', 'config');
  if (existsSync(cfgPath)) {
    let cfg = '';
    try { cfg = readFileSync(cfgPath, 'utf8'); } catch { return { ok: false, cleanCrlf: false }; }
    if (/\[(?:include|includeIf|filter)\b|^\s*(?:eol|attributesfile)\s*=/im.test(cfg)) return { ok: false, cleanCrlf: false };
    const m = /^\s*autocrlf\s*=\s*(\S+)\s*$/im.exec(cfg);
    if (m?.[1] !== undefined) {
      const v = m[1].toLowerCase();
      if (v === 'true') autocrlf = true;
      else if (v !== 'false') return { ok: false, cleanCrlf: false };
    }
  }
  return { ok: true, cleanCrlf: autocrlf || infoEolCrlf };
}

function trySynthesizeSingleHunkDiff(
  root: string,
  file: string,
  base: string,
  current: Buffer,
): string | undefined {
  if (current.length > 65_536 || base.length > 65_536 || current.includes(0)) {
    return undefined;
  }
  if (file.includes('"') || file.includes('\\') || /[\x00-\x1f\x7f]/.test(file)) return undefined;
  const filterState = readSimpleCrlfFilterState(root, file);
  if (!filterState.ok) return undefined;
  const rawCurText = current.toString('utf8');
  if (rawCurText.includes('\ufffd')) return undefined;
  const curText = filterState.cleanCrlf && !base.includes('\r')
    ? rawCurText.replaceAll('\r\n', '\n')
    : rawCurText;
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
