import { matchesSpecLocation } from './spec-location.js';

const ASSERTION_HEADING = /^  AssertionError \[ERR_ASSERTION\]:/;
const LOCATION = /^test at (.+):\d+:\d+$/;
const TEST_CONTEXT_FRAME = /^      at (?:async )?TestContext\.(?:<anonymous>|[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*) \((.+):\d+:\d+\)$/u;
const ASSERTION_CODE = "    code: 'ERR_ASSERTION',";

function isFailedPoint(line: string): boolean {
  return /^✖ .+ \(\d+(?:\.\d+)?ms\)(?: #.*)?$/.test(line);
}

function readAssertionBlock(lines: readonly string[], start: number, location: string, workspaceDigest: string): number | undefined {
  if (!ASSERTION_HEADING.test(lines[start] ?? '')) return undefined;
  let hasMatchingTestContextFrame = false;
  let hasAssertionCode = false;
  let cursor = start + 1;
  while (cursor < lines.length) {
    const line = lines[cursor] ?? '';
    if (line === '  }' && hasMatchingTestContextFrame && hasAssertionCode) return cursor + 1;
    if (line !== '' && !line.startsWith('  ')) return undefined;
    const frame = TEST_CONTEXT_FRAME.exec(line);
    if (frame !== null) {
      if (!matchesSpecLocation(location, frame[1] ?? '', workspaceDigest)) return undefined;
      hasMatchingTestContextFrame = true;
    }
    if (line === ASSERTION_CODE && hasMatchingTestContextFrame) hasAssertionCode = true;
    cursor += 1;
  }
  return undefined;
}

export function hasSpecAssertionFailures(
  lines: readonly string[],
  start: number,
  failedRows: readonly string[],
  workspaceDigest: string,
): boolean {
  if (failedRows.length === 0 || new Set(failedRows).size !== failedRows.length
    || failedRows.some((row) => !isFailedPoint(row))
    || lines[start] !== '✖ failing tests:' || lines[start + 1] !== ''
    || lines.at(-1) !== '' || start < 0 || start >= lines.length - 2) return false;

  let cursor = start + 2;
  for (let index = 0; index < failedRows.length; index += 1) {
    const location = LOCATION.exec(lines[cursor] ?? '');
    const row = failedRows[index];
    if (location === null || row === undefined || lines[cursor + 1] !== row) return false;
    const afterBlock = readAssertionBlock(lines, cursor + 2, location[1] ?? '', workspaceDigest);
    if (afterBlock === undefined) return false;
    cursor = afterBlock;
    if (index < failedRows.length - 1) {
      if (lines[cursor] !== '' || !LOCATION.test(lines[cursor + 1] ?? '')) return false;
      cursor += 1;
    }
  }
  return cursor === lines.length - 1;
}
