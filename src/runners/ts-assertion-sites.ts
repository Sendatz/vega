import ts from 'typescript';
import type { LineRange } from '../types.js';

interface AssertionSite {
  readonly key: string;
  readonly location: string;
  readonly firstLine: number;
  readonly lastLine: number;
}

function lineIndex(lineStarts: readonly number[], position: number): number {
  return lineStarts.findLastIndex((start) => start <= position);
}

function assertionSites(file: string, text: string): readonly AssertionSite[] | undefined {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const parsed = 'parseDiagnostics' in source && Array.isArray(source.parseDiagnostics)
    && source.parseDiagnostics.length === 0;
  if (!parsed) return undefined;
  const lineStarts = [0, ...Array.from(text.matchAll(/\n/g), (match) => match.index + 1)];
  const sites: AssertionSite[] = [];
  function visit(node: ts.Node): void {
    const bang = node.getEnd() - 1;
    if (ts.isNonNullExpression(node) && text[bang] === '!') {
      const start = node.getStart(source);
      const first = lineIndex(lineStarts, start);
      const last = lineIndex(lineStarts, bang);
      const { line, character } = source.getLineAndCharacterOfPosition(bang);
      sites.push({
        key: JSON.stringify([
          node.getText(source),
          text.slice(lineStarts[first], lineStarts[last + 1]),
          start - (lineStarts[first] ?? 0),
          bang - (lineStarts[last] ?? 0),
        ]),
        location: `${line + 1}:${character + 1}`,
        firstLine: first + 1,
        lastLine: last + 1,
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return sites;
}

export function matchingAssertionLocations(
  file: string, base: string, current: string, changedLines: readonly LineRange[],
): ReadonlySet<string> {
  const matches = new Set<string>();
  const baseSites = assertionSites(file, base);
  const currentSites = assertionSites(file, current);
  if (baseSites === undefined || currentSites === undefined) return matches;
  const available = new Map<string, number>();
  for (const { key } of baseSites) available.set(key, (available.get(key) ?? 0) + 1);
  for (const { key, location, firstLine, lastLine } of currentSites) {
    if (changedLines.some(({ start, end }) => start <= lastLine && end >= firstLine)) continue;
    const count = available.get(key) ?? 0;
    if (count === 0) continue;
    available.set(key, count - 1);
    matches.add(location);
  }
  return matches;
}
