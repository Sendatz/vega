const FAILED_LINE = /^ *not ok \d+ - (.*)$/;
const SUITE_FAILED_LINE = /^FAIL [^:]+\.test\.[cm]?[jt]sx?:\d+ — (.+)$/;
const NOT_A_FAILURE = / # (?:todo|skip)/i;
const MAX_NAMES = 20;
const MAX_NAME_CODE_POINTS = 200;

export function failedTestNames(tap: string, suiteStderr = ''): readonly string[] {
  return [...matchedNames(tap, FAILED_LINE), ...matchedNames(suiteStderr, SUITE_FAILED_LINE)].slice(0, MAX_NAMES);
}

function matchedNames(output: string, pattern: RegExp): string[] {
  const names: string[] = [];
  for (const rawLine of output.split('\n')) {
    if (names.length >= MAX_NAMES) break;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const name = pattern.exec(line)?.[1];
    if (name === undefined || NOT_A_FAILURE.test(name)) continue;
    names.push(Array.from(name).slice(0, MAX_NAME_CODE_POINTS).join(''));
  }
  return names;
}
