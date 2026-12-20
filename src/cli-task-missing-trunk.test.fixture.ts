import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkItem } from './types.js';
import type { RepoFixture } from './work-cli.test.fixture.js';

export const files = { 'calc.cjs': 'module.exports=()=>0;\n' };
const probe = 'import assert from "node:assert/strict";import test from "node:test";import calc from "./calc.cjs";test("calc returns one",()=>assert.equal(calc(),1));';

export function item(f: RepoFixture): WorkItem {
  const store = JSON.parse(readFileSync(defaultWorkStorePath(f.stateDir()), 'utf8')) as { readonly items: readonly WorkItem[] };
  const found = store.items[0];
  assert.ok(found);
  return found;
}

export async function task(f: RepoFixture, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await f.run(['task', ...args], env === undefined ? {} : { env });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return result.stdout;
}

const shellTapProbe = `PATH=/usr/bin:/bin
if grep -q '()=>1' calc.cjs; then
  printf "TAP version 13\\n# Subtest: calc returns one\\nok 1 - calc returns one\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: calc returns one\\nnot ok 1 - calc returns one\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: '0 !== 1'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;

export async function reproduce(f: RepoFixture, id: string): Promise<void> {
  if (process.platform !== 'win32') {
    await task(f, ['reproduce', id, '--', '/bin/sh', '-c', shellTapProbe]);
    return;
  }
  await task(f, ['reproduce', id, '--', process.execPath, '--test-reporter=tap', '--input-type=module', '-e', probe]);
}

export async function reviewed(f: RepoFixture, addArgs: readonly string[]): Promise<{ readonly root: string; readonly head: string }> {
  await task(f, ['add', 'Return one', '--bug', '--owner', 'worker', ...addArgs]);
  await reproduce(f, 'task-1');
  const root = item(f).binding.worktreeRoot;
  writeFileSync(join(root, 'calc.cjs'), 'module.exports=()=>1;\n');
  f.git(root, 'add', 'calc.cjs');
  f.git(root, 'commit', '-m', 'Return one');
  const head = f.git(root, 'rev-parse', 'HEAD');
  await task(f, ['run-checks', 'task-1']);
  await task(f, ['record-review', 'task-1', '--by', 'other', '--pass', '--evidence', 'Verified the changed behavior']);
  assert.equal(item(f).stage, 'review-passed');
  return { root, head };
}

export function assertUnmerged(f: RepoFixture, output: string): void {
  assert.equal(item(f).stage, 'review-passed');
  assert.equal('landing' in item(f), false);
  assert.doesNotMatch(output, /rebase (?:onto )?(?:HEAD|task)\b/);
}
