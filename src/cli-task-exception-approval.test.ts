import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { exceptionTargetId } from './core/task-exception-target.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { exceptionSummary } from './core/task-exception-text.js';
import { applyGate, defaultWorkStorePath, loadWorkStore, updateWorkStore } from './core/work.js';
import type { ExceptionTarget, WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

const ROOT_KEY = 'synthetic-root-key';
const EXPIRES = '2099-01-01T00:00:00Z';

async function seed(t: TestContext) {
  const fx = makeFixture(t, { 'app.js': 'export const v = 1;\n' });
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

test('records one approval, stays in progress and asks for a recheck', async (t) => {
  const s = await seed(t);
  await s.fail(s.target);
  const before = await s.stored();

  const first = await s.approve();
  assert.equal(first.code, 0, first.stderr);
  const after = await s.stored();
  const receipt = after.history.at(-1)?.exception;
  assert.ok(receipt);
  assert.equal(after.stage, 'in-progress');
  assert.deepEqual(after.history.slice(0, -1), before.history);
  assert.deepEqual({ ...after, history: before.history, updatedAt: before.updatedAt }, before);
  assert.ok(first.stdout.includes(exceptionSummary(receipt)), first.stdout);
  assert.match(first.stdout, /Recheck required\. The check has not passed\./);
  assert.match(first.stdout, /next: svega task run-checks task-1/);
  assert.equal(first.stdout.includes(ROOT_KEY), false);

  const bytes = readFileSync(s.storePath, 'utf8');
  const again = await s.approve([...s.flags(), '--json']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(readFileSync(s.storePath, 'utf8'), bytes);
  assert.deepEqual(JSON.parse(again.stdout), {
    id: 'task-1', stage: 'in-progress', recheckRequired: true, targetId: exceptionTargetId(s.target),
    exception: exceptionSummary(receipt), next: 'svega task run-checks task-1',
  });
  assert.equal(again.stdout.includes(ROOT_KEY), false);

  await s.refuses('different approval', /different active exception/, s.flags({ by: 'root-s' }));
});

test('refuses bad arguments, actors, times and stored targets without a write', async (t) => {
  const s = await seed(t);
  await s.refuses('passed task', /no failed check/);
  await s.fail(s.target);

  for (const name of ['finding', 'by', 'reason', 'proof', 'expires-at']) {
    const flags = s.flags();
    const index = flags.indexOf(`--${name}`);
    await s.refuses(`missing ${name}`, new RegExp(`--${name}`), flags.toSpliced(index, 2));
    await s.refuses(`empty ${name}`, new RegExp(`--${name}`), s.flags({ [name]: ' ' }));
    await s.refuses(`repeated ${name}`, new RegExp(`--${name}`), [...flags, `--${name}=${flags[index + 1]}`]);
  }
  await s.refuses('bare yes', /yes/, ['--yes']);
  await s.refuses('yes added', /yes/, [...s.flags(), '--yes']);
  await s.refuses('supplied target data', /--base/, [...s.flags(), '--base', s.baseSha]);
  await s.refuses('extra operand', /exactly one task ID/, ['task-2', ...s.flags()]);
  await s.refuses('command', /does not take a command/, [...s.flags(), '--', 'true']);
  await s.refuses('wrong finding', /does not match/, s.flags({ finding: 'f'.repeat(64) }));
  await s.refuses('owner', /other than the task owner/, s.flags({ by: 'ana' }));
  await s.refuses('unlisted actor', /authorizedRoots/, s.flags({ by: 'nobody' }));
  await s.refuses('expired', /expiresAt/, s.flags({ 'expires-at': '2001-01-01T00:00:00Z' }));
  await s.refuses('local time', /expiresAt/, s.flags({ 'expires-at': '2099-01-01T00:00:00' }));
  await s.refuses('no root key', /rootSigningKey/, s.flags(), s.fx.env);

  const store: unknown = JSON.parse(readFileSync(s.storePath, 'utf8'));
  const original = JSON.stringify(store);
  for (const mixed of [{ headSha: s.baseSha }, { baseSha: s.headSha }, { taskId: 'task-2' }, { ownerId: 'bo' }]) {
    const exceptionTarget = { ...s.target, ...mixed };
    writeFileSync(s.storePath, original.replace(JSON.stringify(s.target), JSON.stringify(exceptionTarget)));
    assert.notEqual(readFileSync(s.storePath, 'utf8'), original);
    await s.refuses(`mixed ${Object.keys(mixed).join()}`, /Invalid work store/, s.flags({ finding: exceptionTargetId(exceptionTarget) }));
  }
  writeFileSync(s.storePath, original);

  await updateWorkStore(s.storePath, (current) => ({
    store: {
      ...current,
      items: current.items.map((item) => ({
        ...item, activeRun: { kind: 'gate' as const, pid: 1, token: 'run', startedAt: new Date().toISOString() },
      })),
    },
    result: undefined,
  }));
  await s.refuses('active run', /active gate run/);
});

test('refuses a changed worktree, base or policy without a write', async (t) => {
  const s = await seed(t);
  await s.fail(s.target);
  const git = (...args: string[]) => s.fx.git(s.worktree, ...args);
  const branch = git('symbolic-ref', '--short', 'HEAD');

  writeFileSync(join(s.worktree, 'untracked.js'), 'x\n');
  await s.refuses('untracked', /uncommitted or untracked/);
  rmSync(join(s.worktree, 'untracked.js'));

  writeFileSync(join(s.worktree, 'app.js'), 'export const v = 2;\n');
  await s.refuses('dirty', /uncommitted or untracked/);
  git('add', 'app.js');
  await s.refuses('staged', /uncommitted or untracked/);
  git('reset', '--hard', 'HEAD');

  git('switch', '-c', 'other');
  await s.refuses('wrong branch', /is not on branch/);
  git('switch', '--detach');
  await s.refuses('detached', /is not on branch/);
  git('switch', branch);

  git('update-ref', 'refs/heads/main', s.middleSha);
  await s.refuses('advanced base', /effective base/);
  const orphan = git('commit-tree', `${s.baseSha}^{tree}`, '-m', 'orphan');
  git('update-ref', 'refs/heads/main', orphan);
  await s.refuses('unprovable base', /effective base/);
  git('update-ref', '-d', 'refs/heads/main');
  await s.refuses('missing base', /effective base/);
  git('update-ref', 'refs/heads/main', s.baseSha);

  const config = await s.fx.run(['config', 'set', 'policy-preset', 'off'], { env: s.env });
  assert.equal(config.code, 0, config.stderr);
  await s.refuses('stale policy', /policy changed/);
  const restored = await s.fx.run(['config', 'set', 'policy-preset', 'strict'], { env: s.env });
  assert.equal(restored.code, 0, restored.stderr);

  git('commit', '--allow-empty', '-m', 'same tree');
  await s.refuses('wrong head', /HEAD changed/);
  git('reset', '--hard', s.headSha);

  await s.fail({ ...s.target, treeSha: 'f'.repeat(40) });
  await s.refuses('wrong tree', /tree changed/, s.flags({ finding: exceptionTargetId({ ...s.target, treeSha: 'f'.repeat(40) }) }));
});

test('accepts a base ref that advanced without changing the effective base', async (t) => {
  const s = await seed(t);
  await s.fail(s.target);
  writeFileSync(join(s.fx.repo, 'trunk.txt'), 'trunk\n');
  s.fx.git(s.fx.repo, 'add', 'trunk.txt');
  s.fx.git(s.fx.repo, 'commit', '-m', 'trunk moves');
  const result = await s.approve();
  assert.equal(result.code, 0, result.stderr);
});

test('keeps a plan-next value or operand on an approval out of plan-next', async (t) => {
  const s = await seed(t);
  await s.fail(s.target);
  await s.refuses('plan-next finding', /does not match/, s.flags({ finding: 'plan-next' }));
  await s.refuses('plan-next operand', /exactly one task ID/, ['plan-next', ...s.flags()]);
  const before = readFileSync(s.storePath, 'utf8');
  const leading = await s.fx.run(['task', '--reason', 'plan-next', 'approve-exception', 'task-1'], { env: s.env });
  assert.equal(leading.code, 1, leading.stdout);
  assert.match(leading.stderr, /Provide --finding exactly once/);
  assert.equal(readFileSync(s.storePath, 'utf8'), before);
});
