import { countStreamReports, type StreamRejection } from './mission-stream-count.js';
import type { VegaReport } from './mission-stream-shape.js';

export type OuterStream = 'stdout' | 'stderr';

export type OuterReportCount =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly stream: OuterStream; readonly report: VegaReport }
  | { readonly kind: 'rejected'; readonly stream: OuterStream | 'both'; readonly reason: StreamRejection };

export function countOuterReports(stdout: string, stderr: string): OuterReportCount {
  const out = countStreamReports(stdout);
  if (out.kind === 'rejected') return { kind: 'rejected', stream: 'stdout', reason: out.reason };
  const err = countStreamReports(stderr);
  if (err.kind === 'rejected') return { kind: 'rejected', stream: 'stderr', reason: err.reason };
  if (out.kind === 'one' && err.kind === 'one') return { kind: 'rejected', stream: 'both', reason: 'multiple' };
  if (out.kind === 'one') return { kind: 'one', stream: 'stdout', report: out.report };
  if (err.kind === 'one') return { kind: 'one', stream: 'stderr', report: err.report };
  return { kind: 'none' };
}
