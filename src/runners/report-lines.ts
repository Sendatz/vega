const LINE_DELIMITER = /\r(?:\x1b\[[0-9;]*m)*\n|\r|\n/g;

export function splitReportLines(output: string): {
  readonly lines: readonly string[];
  readonly rawSpan: (start: number, endInclusive: number) => string;
} {
  const offsets: { readonly from: number; readonly to: number }[] = [];
  let from = 0;
  for (const delimiter of output.matchAll(LINE_DELIMITER)) {
    offsets.push({ from, to: delimiter.index });
    from = delimiter.index + delimiter[0].length;
  }
  offsets.push({ from, to: output.length });
  return {
    lines: offsets.map((line) => output.slice(line.from, line.to)),
    rawSpan: (start, endInclusive) => {
      const first = offsets[start];
      const last = offsets[endInclusive];
      if (first === undefined || last === undefined || start > endInclusive) {
        throw new RangeError(`Invalid line span ${start}..${endInclusive}`);
      }
      return output.slice(first.from, last.to);
    },
  };
}
