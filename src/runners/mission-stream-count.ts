import { findVegaReports } from './mission-embedded-report.js';
import { classifyStream, type VegaReport } from './mission-stream-shape.js';

export type StreamRejection = 'json' | 'multiple' | 'embedded' | 'cut';

export type StreamReportCount =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly report: VegaReport }
  | { readonly kind: 'rejected'; readonly reason: StreamRejection };

const rejected = (reason: StreamRejection): StreamReportCount => ({ kind: 'rejected', reason });

function hasReportAfterPrefix(lines: readonly string[]): boolean {
  return lines.some((raw) => {
    const trimmed = raw.trim();
    const brace = trimmed.indexOf('{');
    return brace > 0 && classifyStream(trimmed.slice(brace)).kind === 'vega-report';
  });
}

function hasUnclosedBrace(lines: readonly string[]): boolean {
  const open = lines.map((raw) => raw.trim()).lastIndexOf('{');
  if (open < 0) return false;
  const opener = lines[open] ?? '';
  const close = `${opener.slice(0, opener.length - opener.trimStart().length)}}`;
  return !lines.slice(open + 1).some((raw) => raw.trimEnd() === close);
}

export function countStreamReports(text: string): StreamReportCount {
  const whole = classifyStream(text);
  if (whole.kind === 'vega-report') return { kind: 'one', report: whole.report };
  if (whole.kind === 'json') return rejected('json');
  const found = findVegaReports(text).length;
  if (found > 1) return rejected('multiple');
  if (found === 1) return rejected('embedded');
  const lines = text.split('\n');
  if (hasReportAfterPrefix(lines)) return rejected('embedded');
  const head = text.trim();
  if (whole.kind === 'text' && (head.startsWith('{') || head.startsWith('['))) return rejected('cut');
  if (hasUnclosedBrace(lines)) return rejected('cut');
  return { kind: 'none' };
}
