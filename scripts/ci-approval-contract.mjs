import { createHash } from 'node:crypto';

export const approvalSchema = 'svega/executable-config-approval/v1';
export const approvalVariable = 'SVEGA_APPROVED_CONFIG_SHA256';
export const approvalWorkflowPath = '.github/workflows/ci-approval.yml';
export const executableInputNames = Object.freeze([
  '.svega.json',
  '.dependency-cruiser.cjs',
  '.dependency-cruiser.js',
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
]);

export function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function canonicalDigest(value) {
  return sha256Text(canonicalJson(value));
}

export function executableConfigDigest({ overlayText, inputs }) {
  const configs = inputs.map((input) => [input.path, input.sha256]);
  if (configs.length === 0) return sha256Text(overlayText ?? '');
  return canonicalDigest([overlayText ?? null, configs]);
}

export function isSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function isCommitSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

export function approvalArtifactName({ pullRequestNumber, headSha, runId, runAttempt }) {
  return `svega-executable-config-approval-pr-${pullRequestNumber}-head-${headSha}-run-${runId}-attempt-${runAttempt}`;
}
