export const banner = '\n> fixture@1.0.0 test\n> node --test\n\n';
export const jest = (failed: number) => `Tests:       ${failed} failed, ${1 - failed} passed, 1 total\n`;

export interface Entry { readonly name: string; readonly status?: 'pass' | 'fail' | 'cancel' | 'skip' | 'todo'; readonly suite?: boolean; readonly own?: boolean; readonly children?: readonly Entry[] }

export const suite = (name: string, ...children: Entry[]): Entry =>
  ({ name, suite: true, children, status: children.some(({ status }) => status === 'fail' || status === 'cancel') ? 'fail' : 'pass' });
const isRed = ({ status }: Entry) => status === 'fail' || status === 'cancel';
const isOwn = (entry: Entry) => isRed(entry) && (entry.children === undefined || entry.own === true);

function treeCounts(entries: readonly Entry[], mark: string): string {
  const all = entries.flatMap(function flat(entry): readonly Entry[] { return [entry, ...(entry.children ?? []).flatMap(flat)]; });
  const tests = all.filter((entry) => entry.suite !== true);
  const count = (wanted: string) => tests.filter(({ status = 'pass' }) => status === wanted).length;
  return [`tests ${tests.length}`, `suites ${all.length - tests.length}`, `pass ${count('pass')}`, `fail ${count('fail')}`, `cancelled ${count('cancel')}`,
    `skipped ${count('skip')}`, `todo ${count('todo')}`, 'duration_ms 1.5'].map((line) => `${mark} ${line}\n`).join('');
}

export function treeTap(entries: readonly Entry[], log = ''): string {
  const points = (level: readonly Entry[], indent: string): string => level.map((entry, index) => `${indent}# Subtest: ${entry.name}\n${entry.children === undefined || entry.children.length === 0 ? '' : points(entry.children, `${indent}    `)}${indent}${isRed(entry) ? 'not ' : ''}ok ${index + 1} - ${entry.name}${entry.status === 'skip' ? ' # SKIP later' : entry.status === 'todo' ? ' # TODO' : ''}
${indent}  ---\n${indent}  duration_ms: 0.5\n${indent}  type: '${entry.suite === true ? 'suite' : 'test'}'\n${isRed(entry) ? `${indent}  failureType: '${isOwn(entry) ? 'testCodeFailure' : 'subtestsFailed'}'\n${indent}  error: |-\n${indent}    bad\n${indent}    not ok 1 - quoted\n${indent}  name: 'TypeError'\n` : ''}${indent}  ...\n`).join('') + `${indent}1..${level.length}\n`;
  return `TAP version 13\n${log && `# ${log}\n`}${points(entries, '')}${treeCounts(entries, '#')}`;
}

export function treeSpec(entries: readonly Entry[], log = ''): string {
  const row = ({ name, status = 'pass' }: Entry) => status === 'cancel' ? `✖ ${name}` : `${{ pass: '✔', fail: '✖', skip: '﹣', todo: '✔' }[status]} ${name} (0.5ms)${status === 'skip' ? ' # later' : status === 'todo' ? ' # TODO' : ''}`;
  const own: string[] = [];
  const rows = (level: readonly Entry[], indent: string): string => level.map((entry) => {
    const children = entry.children === undefined || entry.children.length === 0 ? '' : `${indent}▶ ${entry.name}\n${rows(entry.children, `${indent}  `)}`;
    if (isOwn(entry)) own.push(`test at bug.test.mjs:3:1\n${row(entry)}\n  TypeError [Error]: bad\n  \n      at TestContext.<anonymous> (file:///bug.test.mjs:3:9)\n`);
    return `${children}${indent}${row(entry)}\n`;
  }).join('');
  const body = rows(entries, '');
  return `${log && `${log}\n`}${body}${treeCounts(entries, 'ℹ')}${own.length === 0 ? '' : `\n✖ failing tests:\n\n${own.join('\n')}`}`;
}

export const bug = (status: Entry['status']): Entry => ({ name: 'bug', ...(status === undefined ? {} : { status }) });
export const stable: Entry = { name: 'stable' };
export const posttest = '\n> fixture@1.0.0 posttest\n> node -e 0\n\n';
