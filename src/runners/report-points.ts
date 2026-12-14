import { namesReportedFile, type NamesFile } from './report-files.js';
import { printedSpecName } from './spec-shape.js';

type PassingPoint = 'test' | 'file-load';

function isFileFallbackName(name: string): boolean {
  return /\.(?:cjs|mjs|js|cts|mts|ts|jsx|tsx)$/i.test(name.trim());
}

function passingPoint(name: string | undefined, namesFile: NamesFile): PassingPoint | undefined {
  if (name === undefined || /\s+#\s*(?:SKIP|TODO)\b/i.test(name)) return undefined;
  return isFileFallbackName(name) || namesFile(name) ? 'file-load' : 'test';
}

function isTapSuitePoint(lines: readonly string[], index: number, indent: string): boolean {
  for (const line of lines.slice(index + 1)) {
    if (line === `${indent}  type: 'suite'`) return true;
    if (!line.startsWith(`${indent}  `) || line === `${indent}  ...`) return false;
  }
  return false;
}

export function tapPassingPoint(lines: readonly string[], index: number, namesFile: NamesFile): PassingPoint | undefined {
  const match = /^(\s*)ok\s+\d+\s+- (.+)$/.exec(lines[index] ?? '');
  if (match === null || isTapSuitePoint(lines, index, match[1] ?? '')) return undefined;
  return passingPoint(match[2], match[1] === ''
    ? (name) => namesReportedFile(namesFile, name.replace(/\\([\\#])/g, '$1'))
    : () => false);
}

export function specPassingPoint(
  lines: readonly string[],
  index: number,
  namesFile: NamesFile,
  rawLine: string,
): PassingPoint | undefined {
  const match = /^(\s*)✔ (.+)$/.exec(lines[index] ?? '');
  if (match === null) return undefined;
  const [, indent, text = ''] = match;
  const record = /^(.*) \(\d+(?:\.\d+)?ms\)( #.*)?$/.exec(text);
  if (record === null) return undefined;
  const [, title = '', directive] = record;
  const name = `${title}${directive ?? ''}`;
  const namesTopLevelFile = indent === '' ? (entry: string) => namesReportedFile(namesFile, entry) : () => false;
  if (directive === undefined
    && (namesTopLevelFile(name) || namesTopLevelFile(printedSpecName(rawLine)))) return 'file-load';
  const point = passingPoint(name, namesTopLevelFile);
  // Node reports a file without tests only as a top-level point.
  return point === 'file-load' && indent !== '' ? undefined : point;
}
