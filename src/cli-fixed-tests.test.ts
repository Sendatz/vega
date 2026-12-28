import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inProcessCliWorkExecutor } from './cli-test-runner.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import { cases, reply, sources } from './runners/fixed-tests.test.fixture.js';
import type { WorkExecutor } from './runners/work.js';
import type { FixedTestPair, WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

interface Reply {
  readonly item: WorkItem;
  readonly run?: { readonly isolated: boolean; readonly fixedTests?: FixedTestPair };
  readonly outcome?: object;
  readonly failedFixedTests?: FixedTestPair;
}

test('task reproduce registers two fixed tests once and run-checks repeats them on the candidate', async (t) => {
  const fx = makeFixture(t);
  const held = join(realpathSync.native(fx.root), 'held');
  mkdirSync(held);
  const existing = join(held, 'existing.cjs');
  const requirement = join(held, 'requirement.cjs');
  writeFileSync(existing, sources.existing);
  writeFileSync(requirement, sources.requirement);

  let failed: readonly string[] = ['adds label'];
  const launches: { readonly path: string; readonly cwd: string }[] = [];
  const workExecutor: WorkExecutor = (command, args, options) => {
    const path = args.at(-1);
    if (path !== existing && path !== requirement) return inProcessCliWorkExecutor(command, args, options);
    launches.push({ path, cwd: options.cwd });
    return Promise.resolve(path === existing ? reply(cases.existing) : reply(cases.requirement, failed));
  };
  const run = (...args: string[]) => fx.run(args, { workExecutor });
  const parse = (stdout: string): Reply => JSON.parse(stdout);

  const added = await run('task', 'add', 'Update app', '--change', '--owner', 'ana');
  assert.equal(added.code, 0, added.stderr);
  const base = ['task', 'reproduce', 'task-1', '--accept-passing-base', '--json'];
  const registration = [...base, '--existing-test', existing, '--requirement-test', requirement];
  const registered = await run(...registration);
  assert.equal(registered.code, 0, registered.stderr);
  const { item, run: baseRun } = parse(registered.stdout);
  const { worktreeRoot } = item.binding;
  assert.equal(baseRun?.isolated, true);
  assert.deepEqual(baseRun.fixedTests?.requirement.failed, failed);
  assert.ok('repro' in item);
  assert.deepEqual(item.repro?.fixedTests, baseRun.fixedTests);
  assert.deepEqual(launches.map(({ path }) => path), [existing, requirement]);
  assert.ok(launches.every(({ cwd }) => cwd !== worktreeRoot));

  const storePath = defaultWorkStorePath(fx.stateDir());
  const stored = readFileSync(storePath, 'utf8');
  for (const args of [registration, [...base, '--', process.execPath, existing]]) {
    const refused = await run(...args);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /already registered for task-1 and cannot be replaced/);
  }
  assert.equal(launches.length, 2);
  assert.equal(readFileSync(storePath, 'utf8'), stored);

  writeFileSync(join(worktreeRoot, 'app.txt'), 'v2\n');
  fx.git(worktreeRoot, 'add', '.');
  fx.git(worktreeRoot, 'commit', '-m', 'edit');
  const red = await run('task', 'run-checks', 'task-1', '--json');
  assert.equal(red.code, 1, red.stderr);
  const diagnostic = parse(red.stdout);
  assert.deepEqual(diagnostic.failedFixedTests?.requirement.failed, failed);
  assert.equal('proof' in (diagnostic.outcome ?? {}), false);
  assert.ok(diagnostic.item.stage === 'in-progress');
  assert.match(diagnostic.item.lastGate?.failing.join('\n') ?? '', /requirement test failed on the head: adds label/);

  failed = [];
  const green = await run('task', 'run-checks', 'task-1', '--json');
  assert.equal(green.code, 0, `${green.stdout}\n${green.stderr}`);
  const passed = parse(green.stdout);
  assert.equal(passed.failedFixedTests, undefined);
  assert.ok(passed.item.stage === 'checks-passed');
  assert.deepEqual(passed.item.gate.fixedTests?.requirement.names, cases.requirement);
  assert.deepEqual(passed.item.gate.fixedTests.requirement.failed, []);
  assert.equal(launches.length, 6);
});
