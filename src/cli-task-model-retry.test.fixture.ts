import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkItem } from './types.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

export const A = { model: 'vendor-small', harness: 'claude' };
export const B = { model: 'vendor-large', harness: 'codex' };
export const flags = ({ model, harness }: typeof A) => ['--harness', harness, '--model', model];

export const storeText = (fx: RepoFixture) => readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8');

export function task(fx: RepoFixture): WorkItem {
  const [item] = (JSON.parse(storeText(fx)) as { readonly items: readonly WorkItem[] }).items;
  assert.ok(item);
  return item;
}

export const identity = ({ model, harness }: { readonly model?: string; readonly harness?: string }) => ({ model, harness });

export const declared = (pair: typeof A) => ({ kind: 'declared', ...pair });

export const gateEvents = (item: WorkItem) => item.history.filter((event) => event.cause === 'gate');

export function commit(fx: RepoFixture, content: string): void {
  const { worktreeRoot } = task(fx).binding;
  writeFileSync(join(worktreeRoot, 'app.txt'), content);
  fx.git(worktreeRoot, 'add', '.');
  fx.git(worktreeRoot, 'commit', '-m', 'edit');
}

export const appTest = [
  "import assert from 'node:assert/strict';",
  "import { readFileSync, writeFileSync } from 'node:fs';",
  "import test from 'node:test';",
  "test('app.txt holds an accepted value', () => assert.ok(['v1\\n', 'good\\n'].includes(readFileSync('app.txt', 'utf8'))));",
].join('\n');

const appShellProbe = `PATH=/usr/bin:/bin
if grep -Eq '^(v1|good)$' app.txt; then
  printf "TAP version 13\\n# Subtest: app.txt holds an accepted value\\nok 1 - app.txt holds an accepted value\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: app.txt holds an accepted value\\nnot ok 1 - app.txt holds an accepted value\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: 'unexpected app.txt'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;

export async function candidate(t: test.TestContext, probe?: readonly string[]): Promise<RepoFixture> {
  const fx = makeFixture(t);
  const added = await fx.run(['task', 'add', 'Update app', '--owner', 'ana', ...flags(A)]);
  assert.equal(added.code, 0, added.stderr);
  const reproArgs = probe === undefined && process.platform !== 'win32'
    ? ['/bin/sh', '-c', appShellProbe]
    : [process.execPath, '--test-reporter=tap', '--input-type=module', '-e', ...(probe ?? [appTest])];
  const reproduced = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', ...reproArgs]);
  assert.equal(reproduced.code, 0, reproduced.stderr);
  commit(fx, 'bad\n');
  return fx;
}

export const rejected: readonly (readonly [readonly string[], RegExp])[] = [
  [['--model', B.model], /--harness and --model together/],
  [['--harness', B.harness], /--harness and --model together/],
  [['--model=', '--harness', B.harness], /--model/],
  [['--model', 'sonnet', '--harness', B.harness], /--model/],
  [['--model', B.model, '--harness', 'nope'], /Unknown agent harness/],
  [['--model', B.model, '--harness='], /Unknown agent harness/],
  [[...flags(B), '--model', B.model], /--model may be given only once/],
  [[`--model=${A.model}`, ...flags(B)], /--model may be given only once/],
  [[...flags(B), `--harness=${B.harness}`], /--harness may be given only once/],
  [['--model', B.model, '--harness'], /--harness/],
];
