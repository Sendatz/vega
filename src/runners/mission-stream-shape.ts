export type VegaReport = {
  readonly mode: string;
  readonly status: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type StreamShape =
  | { readonly kind: 'empty' }
  | { readonly kind: 'vega-report'; readonly report: VegaReport }
  | { readonly kind: 'framework-json' }
  | { readonly kind: 'json' }
  | { readonly kind: 'text' };

export function classifyStream(text: string): StreamShape {
  const trimmed = text.trim();
  if (trimmed === '') return { kind: 'empty' };
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return { kind: 'text' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { kind: 'json' };
  const { mode, status, exitCode, stdout, stderr, numTotalTests, testResults } = value as Record<string, unknown>;
  if (
    typeof mode === 'string' &&
    typeof status === 'string' &&
    typeof exitCode === 'number' &&
    Number.isInteger(exitCode) &&
    typeof stdout === 'string' &&
    typeof stderr === 'string'
  ) {
    return { kind: 'vega-report', report: { mode, status, exitCode, stdout, stderr } };
  }
  if (typeof numTotalTests === 'number' && Array.isArray(testResults)) return { kind: 'framework-json' };
  return { kind: 'json' };
}
