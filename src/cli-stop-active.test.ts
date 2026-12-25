import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inProcessCliWorkExecutor } from './cli-test-runner.test.fixture.js';
import {
  clearActiveRun, defaultWorkStorePath, loadWorkStore, stopWork, updateWorkStore, workArtifactsDir,
} from './core/work.js';
import type { WorkExecutor } from './runners/work.js';
import type { WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

interface StopReply {
  readonly item: WorkItem;
  readonly keptWorktree?: string;
}

interface LateReply {
  readonly item: WorkItem;
  readonly error: string;
}

const NOTE = 'end tracking';
const PROBE = "process.exit(require('node:fs').readFileSync('search.js', 'utf8').includes('[]') ? 0 : 1);";

function duringProbe(act: (cwd: string) => Promise<void>): WorkExecutor {
  return async (command, args, options) => {
    if (args.includes(PROBE)) await act(options.cwd);
    return inProcessCliWorkExecutor(command, args, options);
  };
}

function project(t: test.TestContext) {
  const fx = makeFixture(t, { 'search.js': 'export const empty = null;\n' });
  const storePath = defaultWorkStorePath(fx.stateDir());
  const stored = async (id = 'task-1'): Promise<WorkItem> => {
    const item = (await loadWorkStore(storePath)).items.find((entry) => entry.id === id);
    assert.ok(item, id);
    return item;
  };
  const succeed = async (...args: string[]) => {
    const result = await fx.run(args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  const add = async (id: string, ...extra: string[]) => {
    await succeed('task', 'add', `Fix ${id}`, '--bug', '--owner', 'implementer', ...extra);
    return stored(id);
  };
  const stop = async (group: string, id: string): Promise<StopReply> => JSON.parse(
    await succeed(group, 'stop', id, '--reason', 'user-requested-stop', '--note', NOTE, '--json'),
  );
  return { fx, storePath, stored, succeed, add, stop };
}

for (const [group, reproduce] of [['task', 'reproduce'], ['work', 'repro']] as const) {
  test(`${group} stop during a reproduction ends the claim and keeps the checkout in use`, async (t) => {
    const { fx, stored, add, stop } = project(t);
    const { worktreeRoot } = (await add('task-1')).binding;
    const observed: {
      readonly claimed: WorkItem; readonly reply: StopReply; readonly stopped: WorkItem;
      readonly cwd: string; readonly usable: boolean;
    }[] = [];
    const late = await fx.run([group, reproduce, 'task-1', '--json', '--', process.execPath, '-e', PROBE], {
      workExecutor: duringProbe(async (cwd) => {
        const claimed = await stored();
        const reply = await stop(group, 'task-1');
        observed.push({ claimed, reply, stopped: await stored(), cwd, usable: existsSync(join(cwd, 'search.js')) });
      }),
    });

    const [during] = observed;
    assert.ok(during, `${late.stdout}${late.stderr}`);
    assert.equal(observed.length, 1);
    assert.equal(during.claimed.activeRun?.kind, 'repro');
    assert.equal(during.cwd, worktreeRoot);
    assert.equal(during.usable, true);
    assert.equal(during.reply.keptWorktree, worktreeRoot);

    const { stopped } = during;
    assert.ok(stopped.stage === 'stopped', stopped.stage);
    assert.equal('activeRun' in stopped, false);
    assert.equal(stopped.stoppedFrom, 'created');
    assert.deepEqual(stopped.stop, { reason: 'user-requested-stop', note: NOTE, at: stopped.updatedAt });
    assert.deepEqual(stopped.history, [...during.claimed.history, {
      at: stopped.updatedAt, from: 'created', to: 'stopped', cause: 'stop', note: `user-requested-stop: ${NOTE}`,
    }]);
    assert.deepEqual(during.reply.item, stopped);

    assert.equal(late.code, 1);
    const refused: LateReply = JSON.parse(late.stdout);
    assert.match(refused.error, /Cannot reproduce task-1 in stage stopped/);
    assert.deepEqual(refused.item, stopped);
    assert.deepEqual(await stored(), stopped);
    assert.equal(existsSync(join(worktreeRoot, 'search.js')), true);
  });
}

for (const { name, command, legacy } of [
  { name: 'work stop during full checks', command: ['work', 'gate'], legacy: false },
  { name: 'a legacy stopped entry that still names its live check run', command: ['task', 'run-checks'], legacy: true },
] as const) {
  test(`${name} publishes no late proof`, async (t) => {
    const { fx, storePath, stored, succeed, add, stop } = project(t);
    const { worktreeRoot } = (await add('task-1')).binding;
    await succeed('task', 'reproduce', 'task-1', '--', process.execPath, '-e', PROBE);
    writeFileSync(join(worktreeRoot, 'search.js'), 'export const empty = [];\n');
    fx.git(worktreeRoot, 'add', '.');
    fx.git(worktreeRoot, 'commit', '-m', 'fix search');

    const observed: { readonly claimed: WorkItem; readonly stopped: WorkItem; readonly kept: string | undefined }[] = [];
    const late = await fx.run([...command, 'task-1', '--json'], {
      workExecutor: duringProbe(async () => {
        const claimed = await stored();
        const { activeRun } = claimed;
        assert.ok(activeRun);
        let kept: string | undefined;
        if (legacy) {
          const item: WorkItem = { ...stopWork(claimed, 'user-requested-stop', NOTE, new Date().toISOString()), activeRun };
          await updateWorkStore(storePath, (store) => ({ store: { ...store, items: [item] }, result: undefined }));
        } else {
          kept = (await stop('work', 'task-1')).keptWorktree;
        }
        observed.push({ claimed, stopped: await stored(), kept });
      }),
    });

    const [during] = observed;
    assert.ok(during, `${late.stdout}${late.stderr}`);
    assert.equal(observed.length, 1);
    assert.equal(during.claimed.activeRun?.kind, 'gate');
    assert.equal(during.stopped.stage, 'stopped');
    assert.equal('activeRun' in during.stopped, legacy);
    assert.equal(during.kept, legacy ? undefined : worktreeRoot);

    assert.equal(late.code, 1);
    assert.match(late.stderr, /Cannot run checks on task-1 in stage stopped/);
    assert.equal(existsSync(join(workArtifactsDir(fx.stateDir(), 'task-1'), 'gate.json')), false);
    assert.deepEqual(await stored(), clearActiveRun(during.stopped));
    assert.equal(existsSync(join(worktreeRoot, 'search.js')), true);
  });
}

test('an idle stop releases a clean checkout and retains changed or user-owned ones', async (t) => {
  const { fx, add, stop } = project(t);

  const clean = (await add('task-1')).binding.worktreeRoot;
  assert.equal(existsSync(clean), true);
  assert.equal((await stop('task', 'task-1')).keptWorktree, undefined);
  assert.equal(existsSync(clean), false);

  const changed = (await add('task-2')).binding.worktreeRoot;
  writeFileSync(join(changed, 'search.js'), 'export const empty = [];\n');
  assert.equal((await stop('work', 'task-2')).keptWorktree, changed);
  assert.equal(existsSync(join(changed, 'search.js')), true);

  const owned = join(fx.root, 'owned');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'feat/owned', owned, 'main');
  assert.equal((await add('task-3', '--worktree', owned)).binding.ownership, 'external');
  assert.equal((await stop('task', 'task-3')).keptWorktree, undefined);
  assert.equal(existsSync(join(owned, 'search.js')), true);
});
