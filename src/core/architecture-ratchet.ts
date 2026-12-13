export type ArchitectureRuleId = 'architecture/forbidden-edge' | 'architecture/retired-import';

export interface ArchitectureFinding {
  readonly ruleId: ArchitectureRuleId;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly fixHint: string;
  readonly introduced: boolean;
}

function ratchetKey(finding: ArchitectureFinding): string {
  return `${finding.ruleId}\0${finding.file}\0${finding.message}`;
}

export function ratchetFindings(
  head: readonly ArchitectureFinding[],
  base: readonly ArchitectureFinding[],
): ArchitectureFinding[] {
  const remaining = new Map<string, number>();
  for (const finding of base) remaining.set(ratchetKey(finding), (remaining.get(ratchetKey(finding)) ?? 0) + 1);
  return head.map((finding) => {
    const key = ratchetKey(finding);
    const left = remaining.get(key) ?? 0;
    if (left > 0) remaining.set(key, left - 1);
    return { ...finding, introduced: left === 0 };
  });
}
