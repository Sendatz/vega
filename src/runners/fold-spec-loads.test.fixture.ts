import type { NamesFile } from './report-files.js';

import { foldSplitFileLoads } from './fold-spec-loads.js';

import { splitReportLines } from './report-lines.js';

export function summary(tests: number, suites = 0): readonly string[] {
  return [
    `ℹ tests ${tests}`,
    `ℹ suites ${suites}`,
    `ℹ pass ${tests}`,
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
  ];
}

export function knownFiles(...names: readonly string[]): NamesFile {
  const known = new Set(names);
  return (name) => known.has(name);
}

export function fold(printed: readonly string[], namesFile: NamesFile) {
  const output = printed.join('\n');
  const lines = Object.freeze(output.replace(/\x1b\[[0-9;]*m/g, '').split('\n'));
  const folded = foldSplitFileLoads(lines, splitReportLines(output), namesFile);
  const end = folded.lines.length - 1;
  return { ...folded, input: lines, limitAtEnd: folded.loadLimits[end] };
}

export function blanked(lines: readonly string[], ...spans: readonly (readonly [number, number])[]): readonly string[] {
  return lines.map((line, index) => (spans.some(([from, to]) => index >= from && index <= to) ? '' : line));
}

export function splitLoads(count: number) {
  const names = Array.from({ length: count }, (_, index) => `load${index} (1ms)\n✔ end${index}`);
  return { names, printed: names.flatMap((name) => `✔ ${name} (9ms)`.split('\n')) };
}

export const probesSpent = [
  '✔ printed (1ms)',
  '✔ /health (2ms)',
  ...Array.from({ length: 31 }, () => 'request finished (3ms)'),
  '✔ first (3ms)',
  '✔ second (4ms)',
  ...summary(1),
];

export const noisyBudgetOutput = ['✔ start', ...Array.from({ length: 4 }, (_, index) => `✔ p${index} (1ms)`), 'end (2ms)', '✔ real (1ms)', ...summary(2)];

export const noisyLines = () => {
  const output = noisyBudgetOutput.join('\n');
  return { lines: Object.freeze(output.split('\n')), source: splitReportLines(output) };
};
