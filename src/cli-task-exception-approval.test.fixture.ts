import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { tryExecFixtureGitSync } from './core/git-reset.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { exceptionTargetId } from './core/task-exception-target.js';
import { applyGate, defaultWorkStorePath, loadWorkStore, updateWorkStore } from './core/work.js';
import type { ExceptionTarget, WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

export const ROOT_KEY = 'synthetic-root-key';
const EXPIRES = '2099-01-01T00:00:00Z';

export async function seed(t: TestContext) {
  const fx = makeFixture(t, { 'app.js': 'export const v = 1;\n' }, tryExecFixtureGitSync);
  const env = { ...fx.env, SVEGA_ROOT_SIGNING_KEY: ROOT_KEY, SVEGA_AUTHORIZED_ROOTS: 'root-r,root-s,ana' };
  const baseSha = tryResolveLooseHeadSync(fx.repo) ?? fx.git(fx.repo, 'rev-parse', 'HEAD');
  const add = await fx.run(['task', 'add', 'Add flag', '--change', '--owner', 'ana'], { env });
  assert.equal(add.code, 0, add.stderr);
  const shellProbe = `PATH=/usr/bin:/bin
if grep -Eq '^export const v = 1;$' app.js; then
  printf "TAP version 13\\n# Subtest: app.js exports the expected v\\nok 1 - app.js exports the expected v\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 0
else
  printf "TAP version 13\\n# Subtest: app.js exports the expected v\\nnot ok 1 - app.js exports the expected v\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  failureType: 'testCodeFailure'\\n  error: 'unexpected v'\\n  code: 'ERR_ASSERTION'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"
  exit 1
fi`;
  const probe = `
    import assert from 'node:assert/strict';
    import test from 'node:test';
    test('app.js exports the expected v', async () => {
      const { v } = await import('./app.js');
      assert.equal(v, 1);
    });
  `;
  const reproduced = await fx.run([
    'task', 'reproduce', 'task-1', '--accept-passing-base', '--',
    ...(process.platform !== 'win32'
      ? ['/bin/sh', '-c', shellProbe]
      : [process.execPath, '--test-reporter=tap', '--input-type=module', '-e', probe]),
  ], { env });
  assert.equal(reproduced.code, 0, reproduced.stderr + reproduced.stdout);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const stored = async (): Promise<WorkItem> => {
    const [item] = (await loadWorkStore(storePath)).items;
    assert.ok(item);
    return item;
  };
  const worktree = (await stored()).binding.worktreeRoot;
  const commit = (name: string): string => {
    writeFileSync(join(worktree, name), 'export const added = true;\n');
    const fast = tryCommitAllLooseSync(worktree, { message: name });
    if (fast !== undefined) return fast;
    fx.git(worktree, 'add', name);
    fx.git(worktree, 'commit', '-m', name);
    return fx.git(worktree, 'rev-parse', 'HEAD');
  };
  const middleSha = commit('first.js');
  const headSha = commit('second.js');
  const checked = await fx.run(['task', 'run-checks', 'task-1'], { env });
  assert.equal(checked.code, 0, checked.stderr + checked.stdout);
  const passed = await stored();
  assert.ok(passed.stage === 'checks-passed');
  const target: ExceptionTarget = {
    taskId: 'task-1', ownerId: 'ana', baseSha, headSha, treeSha: passed.gate.treeSha, policyHash: passed.gate.policyHash,
    ruleId: 'ts/no-non-null-assertion', file: 'src/a dir ü/index.ts', line: 3, column: 7,
  };
  const fail = async (seeded: ExceptionTarget) => {
    const at = new Date().toISOString();
    const failure = { headSha, failing: ['policy: 1 blocking finding'], exceptionTarget: seeded, ranAt: at };
    const item = applyGate(await stored(), { passed: false, failure }, at);
    await updateWorkStore(storePath, (store) => ({ store: { ...store, items: [item] }, result: undefined }));
  };
  const flags = (overrides: Readonly<Record<string, string>> = {}): string[] => Object.entries({
    finding: exceptionTargetId(target), by: 'root-r', reason: 'Narrowed upstream.', proof: 'synthetic proof',
    'expires-at': EXPIRES, ...overrides,
  }).flatMap(([name, value]) => [`--${name}`, value]);
  const approve = (args: readonly string[] = flags(), childEnv: NodeJS.ProcessEnv = env) =>
    fx.run(['task', 'approve-exception', 'task-1', ...args], { env: childEnv });
  const refuses = async (label: string, message: RegExp, args?: readonly string[], childEnv?: NodeJS.ProcessEnv) => {
    const before = readFileSync(storePath, 'utf8');
    const result = await approve(args, childEnv);
    assert.equal(result.code, 1, `${label}: ${result.stdout}`);
    assert.match(result.stderr, message, label);
    assert.equal(result.stderr.includes(ROOT_KEY), false, label);
    assert.equal(readFileSync(storePath, 'utf8'), before, label);
  };
  return { fx, env, baseSha, middleSha, headSha, worktree, target, storePath, stored, commit, fail, flags, approve, refuses };
}
