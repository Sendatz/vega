import type { TestExecutionFormat } from '../types.js';
import { integer } from './report-counts.js';
import type { ExecutionReport, ParsedReports } from './report-decision.js';

function countValues(body: string, label: string): readonly number[] | undefined {
  const values: number[] = [];
  const expression = new RegExp(`(?:^|[\\s,|])(\\d+)\\s+${label}\\b`, 'g');
  for (const match of body.matchAll(expression)) {
    const value = integer(match[1]);
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values;
}

function optionalSingle(values: readonly number[]): number | undefined {
  const [first] = values;
  if (values.length === 0) return 0;
  return values.length === 1 ? first : undefined;
}

function requiredSingle(values: readonly number[]): number | undefined {
  const [first] = values;
  return values.length === 1 ? first : undefined;
}

type FrameworkLineParse =
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'report'; readonly report: ExecutionReport };

function hasOnlySupportedSegments(format: TestExecutionFormat, body: string): boolean {
  const withoutVitestTotal = format === 'vitest' ? body.replace(/\s*\(\d+\)\s*$/, '') : body;
  const labels = format === 'jest' ? 'passed|failed|skipped|todo|cancelled|total' : 'passed|failed|skipped|todo|cancelled';
  const segment = new RegExp(`^\\s*\\d+\\s+(?:${labels})\\s*$`);
  return withoutVitestTotal.trim().length > 0
    && withoutVitestTotal.split(/[,|]/).every((entry) => segment.test(entry));
}

// A digit-free body is incomplete only when an outcome opens it and ends at a real boundary, which keeps
// filenames and paths neutral. Any following word continues a result verb, but not the nouns total and todo.
const resultVerb = '(?:passed|failed|skipped|cancelled)';
const resultNoun = '(?:todo|total)';
const punctuationBoundary = '$|[.!?:]+(?:\\s|$)|\\s*[,|;]';
const incompleteStatus = new RegExp(
  `^(?:(?:\\(${resultVerb}\\)|${resultVerb})(?=${punctuationBoundary}|\\s)`
  + `|(?:\\(${resultNoun}\\)|${resultNoun})(?=${punctuationBoundary}|\\s+(?:[-–—](?:\\s|$)|\\()))`,
);

function malformedOrReport(format: TestExecutionFormat, body: string): FrameworkLineParse {
  if (!hasOnlySupportedSegments(format, body)) {
    return /\d/.test(body) || incompleteStatus.test(body) ? { kind: 'malformed' } : { kind: 'none' };
  }
  const passedValues = countValues(body, 'passed');
  const failedValues = countValues(body, 'failed');
  const skippedValues = countValues(body, 'skipped');
  const todoValues = countValues(body, 'todo');
  const cancelledValues = countValues(body, 'cancelled');
  if (passedValues === undefined || failedValues === undefined || skippedValues === undefined
    || todoValues === undefined || cancelledValues === undefined) return { kind: 'malformed' };

  const totalValues = format === 'jest' ? countValues(body, 'total') : (() => {
    const match = /\((\d+)\)\s*$/.exec(body);
    const value = integer(match?.[1]);
    return value === undefined ? [] : [value];
  })();
  if (totalValues === undefined) return { kind: 'malformed' };
  const categoryCount = [passedValues, failedValues, skippedValues, todoValues, cancelledValues]
    .filter((values) => values.length > 0).length;
  if (totalValues.length === 0 && categoryCount === 0) return { kind: 'none' };

  const total = requiredSingle(totalValues);
  const passed = optionalSingle(passedValues);
  const failed = optionalSingle(failedValues);
  const skipped = optionalSingle(skippedValues);
  const todo = optionalSingle(todoValues);
  const cancelled = optionalSingle(cancelledValues);
  if (total === undefined || passed === undefined || failed === undefined || skipped === undefined
    || todo === undefined || cancelled === undefined) return { kind: 'malformed' };
  if (total !== passed + failed + skipped + todo + cancelled) return { kind: 'malformed' };
  return {
    kind: 'report',
    report: {
      format,
      counts: { total, passed, failed, skipped: skipped + todo, cancelled },
      positiveProof: true,
    },
  };
}

function parseFrameworkLine(line: string): FrameworkLineParse {
  const jest = /^\s*Tests:\s*(.*?)\s*$/.exec(line);
  if (jest !== null && jest[1] !== undefined) return malformedOrReport('jest', jest[1]);
  const vitest = /^\s*Tests\s+(.*?)\s*$/.exec(line);
  if (vitest !== null && vitest[1] !== undefined) return malformedOrReport('vitest', vitest[1]);
  return { kind: 'none' };
}

export function parseFrameworkReports(output: string): ParsedReports {
  const reports: ExecutionReport[] = [];
  let malformed = false;
  for (const line of output.split('\n')) {
    const parsed = parseFrameworkLine(line);
    if (parsed.kind === 'report') reports.push(parsed.report);
    else if (parsed.kind === 'malformed') malformed = true;
  }
  return { reports, malformed };
}
