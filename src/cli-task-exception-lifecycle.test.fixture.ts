import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { tryCommitAllLooseSync } from './core/git.js';
import { loadVerdictLedger } from './core/verdict-ledger.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

export const ROOT_KEY = 'synthetic-root-key';
const EXPIRES = '2099-01-01T00:00:00Z';
export const PASSED_WITH_EXCEPTION = /Checks passed with an exception/;
const ASSERTION_SH = 'PATH=/usr/bin:/bin; v=0; grep -q "() => 1" calc.cjs && v=1; b=${BREAK:-0}; [ "$((v + b))" -eq 1 ] || { echo "AssertionError [ERR_ASSERTION]: $((v + b)) !== 1" >&2; exit 1; }';

export async function scenario(t: TestContext) {
  const fx = makeFixture(t, {
    'package.json': `${JSON.stringify({ name: 'nest-app', private: true, dependencies: { '@nestjs/core': '11.0.0' } })}\n`,
    'calc.cjs': 'module.exports = () => 0;\n',
  });
  const env: NodeJS.ProcessEnv = { ...fx.env, SVEGA_ROOT_SIGNING_KEY: ROOT_KEY, SVEGA_AUTHORIZED_ROOTS: 'reviewer-root' };
  const storePath = () => defaultWorkStorePath(fx.stateDir());
  const stored = async (id = 'task-1'): Promise<WorkItem> => {
    const item = (await loadWorkStore(storePath())).items.find((entry) => entry.id === id);
    assert.ok(item);
    return item;
  };
  const task = (args: readonly string[], childEnv: NodeJS.ProcessEnv = env) => fx.run(['task', ...args], { env: childEnv });
  const commit = (worktree: string, name: string, content: string): void => {
    writeFileSync(join(worktree, name), content);
    if (tryCommitAllLooseSync(worktree, { message: name }) !== undefined) return;
    fx.git(worktree, 'add', name);
    fx.git(worktree, 'commit', '-m', name);
  };
  const start = async (id: string, source = 'export const read = (x?: number): number => x!;\n'): Promise<string> => {
    const added = await task(['add', `Fix calc ${id}`, '--bug', '--expected-result', 'calc returns 1', '--owner', 'ana']);
    assert.equal(added.code, 0, added.stderr);
    const worktree = (await stored(id)).binding.worktreeRoot;
    const red = await task(['reproduce', id, '--', '/bin/sh', '-c', ASSERTION_SH]);
    assert.equal(red.code, 0, red.stderr + red.stdout);
    writeFileSync(join(worktree, 'calc.cjs'), 'module.exports = () => 1;\n');
    writeFileSync(join(worktree, 'read.ts'), source);
    if (tryCommitAllLooseSync(worktree, { message: 'read.ts' }) === undefined) {
      fx.git(worktree, 'add', 'calc.cjs', 'read.ts');
      fx.git(worktree, 'commit', '-m', 'read.ts');
    }
    return worktree;
  };
  const failCheck = async (id = 'task-1'): Promise<string> => {
    const result = await task(['run-checks', id, '--json']);
    assert.equal(result.code, 1, result.stderr + result.stdout);
    const output = JSON.parse(result.stdout) as { exceptionTargetId?: string; next: string };
    assert.match(output.exceptionTargetId ?? '', /^[0-9a-f]{64}$/u, result.stdout);
    assert.match(output.next, /^fix /u);
    return output.exceptionTargetId ?? '';
  };
  const approve = (id: string, targetId: string) => task([
    'approve-exception', id, '--finding', targetId, '--by', 'reviewer-root', '--reason', 'Narrowed upstream.',
    '--proof', 'synthetic proof', '--expires-at', EXPIRES,
  ]);
  const review = (decision: string, by: string, childEnv: NodeJS.ProcessEnv = env, extra: readonly string[] = []) =>
    task(['record-review', 'task-1', decision, '--by', by, '--evidence', 'ran the assertion', ...extra], childEnv);
  const ledger = () => loadVerdictLedger(join(fx.stateDir(), 'verdicts.json'));
  return { fx, env, storePath, stored, task, commit, start, failCheck, approve, review, ledger };
}
