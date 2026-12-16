import { lstat, readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readCommittedSources } from '../core/committed-sources.js';
import { execGit } from '../core/git.js';
import { applyRatchet } from '../core/ratchet.js';
import type { ChangedScope, GateFinding, RatchetedCheckResult, RawCheckOutput } from '../types.js';
import { isInside } from './generic.js';
import { matchingAssertionLocations } from './ts-assertion-sites.js';

function fileDiff(root: string, baseSha: string, file: string): Promise<string> {
  return execGit(root, [
    '--literal-pathspecs', '-c', 'diff.autoRefreshIndex=false',
    'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--text',
    '--unified=0', '--inter-hunk-context=0', '--src-prefix=a/', '--dst-prefix=b/', baseSha, '--', file,
  ]);
}

async function unmatchedFindings(
  root: string, { baseSha, changedLines }: ChangedScope, findings: readonly GateFinding[],
): Promise<readonly GateFinding[]> {
  const files = [...new Set(findings.map(({ file }) => file))];
  const baseSources = await readCommittedSources(root, baseSha, files);
  const canonicalRoot = await realpath(root);
  const matches = new Map<string, ReadonlySet<string>>();
  for (const [file, base] of baseSources) {
    const path = resolve(root, file);
    if (!isInside(resolve(root), path) || !(await lstat(path)).isFile()
      || !isInside(canonicalRoot, await realpath(path))) continue;
    const current = await readFile(path);
    const diff = current.equals(Buffer.from(base)) ? '' : await fileDiff(root, baseSha, file);
    matches.set(file, matchingAssertionLocations(file, base, current.toString('utf8'), changedLines.get(file) ?? [], diff));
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
