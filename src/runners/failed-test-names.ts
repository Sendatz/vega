const FAILED_LINE = /^ *not ok \d+ - (.*)$/s;
const NOT_A_FAILURE = / # (?:todo|skip)/i;
const MAX_NAMES = 20;
const MAX_NAME_CODE_POINTS = 200;

export function failedTestNames(tap: string): readonly string[] {
  const names: string[] = [];
  for (const rawLine of tap.split('\n')) {
    if (names.length >= MAX_NAMES) break;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const name = FAILED_LINE.exec(line)?.[1];
    if (name === undefined || NOT_A_FAILURE.test(name)) continue;
    names.push(Array.from(name).slice(0, MAX_NAME_CODE_POINTS).join(''));
  }
  return names;
}
