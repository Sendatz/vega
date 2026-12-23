import type { CustomCheckEvidence, GateTool, RatchetedCheckResult } from '../types.js';

export type CheckEvidenceClassification = 'static' | 'exercise' | 'unclassified';

export const TOOL_EVIDENCE = {
  tsc: 'static',
  'vue-tsc': 'static',
  'js-syntax': 'static',
  eslint: 'static',
  policy: 'static',
  suppression: 'static',
  pattern: 'static',
  depcruise: 'static',
  flutter: 'static',
  terraform: 'static',
  custom: 'unclassified',
  jest: 'exercise',
  vitest: 'exercise',
  'node-test': 'exercise',
  'generic-test': 'exercise',
  'test-budget': 'static',
  architecture: 'static',
} as const satisfies Record<GateTool, CheckEvidenceClassification>;

export function isStaticCheckTool(tool: GateTool): boolean {
  return TOOL_EVIDENCE[tool] === 'static';
}

export function isExercisingCheckEvidence(tool: GateTool, evidence?: CustomCheckEvidence): boolean {
  const toolEvidence = TOOL_EVIDENCE[tool];
  if (toolEvidence === 'static') return false;
  if (evidence !== undefined) return evidence === 'exercise';
  return toolEvidence === 'exercise';
}

export function hasExercisingCheck(
  checks: readonly Pick<RatchetedCheckResult, 'tool' | 'status' | 'evidence' | 'execution'>[],
  documentationOnly: boolean,
): boolean {
  return checks.some(({ tool, status, evidence, execution }) =>
    status === 'pass' && execution === 'success'
    && (isExercisingCheckEvidence(tool, evidence)
      || (documentationOnly && tool === 'custom' && evidence === 'static')));
}
