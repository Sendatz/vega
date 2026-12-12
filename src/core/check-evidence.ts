import type { CustomCheckEvidence, GateTool } from '../types.js';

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
