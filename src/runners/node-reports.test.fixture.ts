import { parseNodeReports } from './node-reports.js';

import type { ParsedReports } from './report-decision.js';

import type { NamesFile } from './report-files.js';

import { splitReportLines } from './report-lines.js';

export type Reporter = 'tap' | 'spec';

export const REPORTERS: readonly Reporter[] = ['tap', 'spec'];

export const IMPORTS = "import { describe, test } from 'node:test';\n";

export const ANSI_NAME = 'label\x1b[31mred';

export function parse(raw: string, namesFile: NamesFile = () => false): ParsedReports {
  const output = raw.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r\n?/g, '\n');
  return parseNodeReports(output, splitReportLines(raw), namesFile);
}

export function single(format: 'tap' | 'node-spec', total: number, passed: number, skipped: number, positiveProof: boolean): ParsedReports {
  return {
    reports: [{ format, counts: { total, passed, failed: 0, skipped, cancelled: 0 }, positiveProof }],
    malformed: false,
  };
}

export function formatOf(reporter: Reporter): 'tap' | 'node-spec' {
  return reporter === 'tap' ? 'tap' : 'node-spec';
}

export function summary(marker: '#' | 'ℹ', counts: Readonly<Record<string, number>> = {}): readonly string[] {
  const values = { tests: 1, suites: 0, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0, ...counts };
  return Object.entries(values).map(([key, value]) => `${marker} ${key} ${value}`);
}

export function tapReport(points: readonly string[], counts: Readonly<Record<string, number>> = {}): string {
  return ['TAP version 13', ...points, '1..1', ...summary('#', counts), ''].join('\n');
}
