import { classifyStream, type VegaReport } from './mission-stream-shape.js';

export function findVegaReports(text: string): readonly VegaReport[] {
  const whole = classifyStream(text);
  if (whole.kind === 'vega-report') return [whole.report];

  const reports: VegaReport[] = [];
  const collect = (candidate: string): void => {
    const shape = classifyStream(candidate);
    if (shape.kind === 'vega-report') reports.push(shape.report);
  };
  const lines = text.split('\n');
  let open: { readonly index: number; readonly indent: string } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    const indent = line.slice(0, line.length - line.trimStart().length);
    if (trimmed === '{') {
      open = { index, indent };
    } else if (trimmed === '}') {
      if (open === undefined || open.indent !== indent) continue;
      const block = lines.slice(open.index, index + 1).join('\n');
      open = undefined;
      collect(block);
    } else if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      collect(trimmed);
    }
  }
  return reports;
}
