import { createHash } from 'node:crypto';
import type { ChangedScope, GateFinding, GateReport, RatchetedCheckResult, RawCheckOutput } from '../types.js';
import { readJsonIfExists, writeJsonAtomic } from './cache.js';

export interface BaselineSnapshot {
  readonly version: 1;
  readonly fingerprints: readonly string[];
}

export function findingFingerprint(finding: GateFinding): string {
  const identity = JSON.stringify([finding.tool, finding.ruleId, finding.file, finding.severity, finding.message]);
  return createHash('sha256').update(identity).digest('hex');
}

export function buildBaselineSnapshot(findings: readonly GateFinding[]): BaselineSnapshot {
  return { version: 1, fingerprints: findings.map(findingFingerprint).sort() };
}

export async function loadBaseline(path: string): Promise<BaselineSnapshot | undefined> {
  const data = await readJsonIfExists(path);
  if (data === undefined) return undefined;
  if (
    typeof data !== 'object' || data === null || !('version' in data) || data.version !== 1
    || !('fingerprints' in data) || !Array.isArray(data.fingerprints)
  ) {
    throw new Error(`Invalid baseline: ${path}`);
  }
  const fingerprints: unknown[] = data.fingerprints;
  if (!fingerprints.every((value): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) {
    throw new Error(`Invalid baseline: ${path}`);
  }
  return { version: 1, fingerprints };
}

export async function saveBaseline(path: string, snapshot: BaselineSnapshot): Promise<void> {
  await writeJsonAtomic(path, snapshot);
}

function selectBlockingFindings(
  { mode, findings }: RawCheckOutput, scope: ChangedScope, baseline: BaselineSnapshot | undefined,
): readonly GateFinding[] {
  switch (mode) {
    case 'diff-lines':
      return findings.filter(({ file, line }) =>
        scope.changedLines.get(file)?.some(({ start, end }) => line >= start && line <= end));
    case 'diff-files': {
      const changedFiles = new Set(scope.changedFiles);
      return findings.filter(({ file }) => changedFiles.has(file));
    }
    case 'baseline-fingerprint': {
      if (baseline === undefined) return findings;
      const remaining = new Map<string, number>();
      for (const fingerprint of baseline.fingerprints) {
        remaining.set(fingerprint, (remaining.get(fingerprint) ?? 0) + 1);
      }
      return findings.filter((finding) => {
        const fingerprint = findingFingerprint(finding);
        const count = remaining.get(fingerprint) ?? 0;
        if (count === 0) return true;
        remaining.set(fingerprint, count - 1);
        return false;
      });
    }
  }
}

export function applyRatchet(
  output: RawCheckOutput, scope: ChangedScope, baseline?: BaselineSnapshot,
): RatchetedCheckResult {
  const { tool, mode, durationMs, command, error } = output;
  const blocking = selectBlockingFindings(output, scope, baseline);
  return {
    tool,
    mode,
    durationMs,
    command,
    blocking,
    ...(output.customCheckId === undefined ? {} : { customCheckId: output.customCheckId }),
    ...(output.evidence === undefined ? {} : { evidence: output.evidence }),
    ...(output.execution === undefined ? {} : { execution: output.execution }),
    status: error !== undefined ? 'error' : blocking.length > 0 ? 'fail' : output.skip !== undefined ? 'skip' : 'pass',
    suppressedBaselineCount: output.findings.length - blocking.length,
    ...(error === undefined ? {} : { error }),
    ...(output.skip === undefined ? {} : { skip: output.skip }),
  };
}

export function buildGateReport(
  { stack, worktreeRoot, baseSha }: Pick<GateReport, 'stack' | 'worktreeRoot' | 'baseSha'>,
  checks: readonly RatchetedCheckResult[],
): GateReport {
  const status = checks.some((check) => check.status === 'error') ? 'error'
    : checks.some((check) => check.status === 'fail') ? 'fail' : 'pass';
  return {
    stack,
    worktreeRoot,
    baseSha,
    status,
    checks,
    totalDurationMs: checks.reduce((total, check) => total + check.durationMs, 0),
  };
}
