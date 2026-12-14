import { computeConfigHash } from './core/trust.js';

function validateNames(names: readonly string[], name: string): void {
  if (!Array.isArray(names) || names.length === 0) throw new Error(`${name} is required.`);
  for (const entry of names) {
    const trimmed = typeof entry === 'string' ? entry.trim() : '';
    if (trimmed === '') throw new Error(`${name} must not contain a blank entry.`);
    if (trimmed !== entry) throw new Error(`${name} entries must be trimmed.`);
  }
  if (new Set(names).size !== names.length) throw new Error(`${name} must not contain a duplicate entry.`);
}

export function parseNameList(raw: string | undefined, name: string): readonly string[] {
  if (raw === undefined) throw new Error(`${name} is required.`);
  const names = raw.split(',').map((entry) => entry.trim());
  validateNames(names, name);
  return names;
}

export interface UnattendedDeployment {
  readonly features: readonly string[];
  readonly auditPercent: number;
  readonly roster: readonly string[];
}

export function unattendedDeployment(env: NodeJS.ProcessEnv, roster: readonly string[]): UnattendedDeployment {
  const features = parseNameList(env.SVEGA_UNATTENDED_FEATURES, 'SVEGA_UNATTENDED_FEATURES');
  const percent = env.SVEGA_AUDIT_PERCENT;
  if (percent === undefined || !/^[0-9]{1,3}$/.test(percent) || Number(percent) > 100) {
    throw new Error('SVEGA_AUDIT_PERCENT must be an integer from 0 to 100.');
  }
  validateNames(roster, 'SVEGA_AUTHORIZED_VERIFIERS');
  return { features: features.toSorted(), auditPercent: Number(percent), roster: roster.toSorted() };
}

export function unattendedDigest({ features, auditPercent, roster }: UnattendedDeployment, policyHash: string): string {
  return computeConfigHash({ features, auditPercent, roster, policyHash });
}
