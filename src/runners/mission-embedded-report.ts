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
  let open: number | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim();
    if (trimmed === '{') {
      open = index;
    } else if (trimmed === '}') {
      if (open === undefined) continue;
      const block = lines.slice(open, index + 1).join('\n');
      open = undefined;
      collect(block);
    } else if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      collect(trimmed);
    }
  }
  return reports;
}
