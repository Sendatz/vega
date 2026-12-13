const SPEC_POINT_LINE = /^\s*[▶✔✖﹣] /;
const SPEC_LABEL_START = /^✔ /;
const SPEC_LABEL_END = /^(.*) \(\d+(?:\.\d+)?ms\)$/;

export function possibleSplitLoads(
  lines: readonly string[],
  fileLoads: ReadonlySet<number>,
  ruledOut: ReadonlySet<string>,
): readonly number[] {
  let starts: number[] = [];
  let lastPoint = -1;
  let loads = 0;
  return lines.map((line, end) => {
    if (fileLoads.has(end)) starts = [];
    if (SPEC_POINT_LINE.test(line)) lastPoint = end;
    if (SPEC_LABEL_END.test(line) && starts.some((start) => start < lastPoint && !ruledOut.has(`${start}:${end}`))) {
      loads += 1;
      starts = [];
    } else if (SPEC_LABEL_START.test(line)) starts.push(end);
    return loads;
  });
}

export function unresolvedLoadLimits(
  surpluses: readonly number[],
  possible: readonly number[],
  foldedPoints: ReadonlySet<number>,
  skippedFrom: number,
): readonly number[] {
  let foldedSurplus = 0;
  return surpluses.map((extra, index) => {
    if (foldedPoints.has(index)) foldedSurplus += 1;
    return index < skippedFrom ? 0 : Math.max(0, Math.min(extra - foldedSurplus, possible[index] ?? 0));
  });
}
