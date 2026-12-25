import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type test from 'node:test';
import { inProcessCliWorkExecutor } from './cli-test-runner.test.fixture.js';
import {
  clearActiveRun, defaultWorkStorePath, loadWorkStore, stopWork, updateWorkStore, workArtifactsDir,
} from './core/work.js';
import type { WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

export interface StopReply {
  readonly item: WorkItem;
  readonly keptWorktree?: string;
}

export interface LateReply {
  readonly item: WorkItem;
  readonly error: string;
  readonly next: string;
}

export const NOTE = 'end tracking';
const PROBE = "process.exit(require('node:fs').readFileSync('search.js', 'utf8').includes('[]') ? 0 : 1);";
export const REPRODUCTION = ['task-1', '--json', '--', process.execPath, '-e', PROBE];

export async function duringRun<T>(
  { fx }: ReturnType<typeof project>,
  command: readonly string[],
  act: (cwd: string) => Promise<T>,
) {
  const observed: Awaited<T>[] = [];
  const late = await fx.run(command, {
    workExecutor: async (file, args, options) => {
      if (args.includes(PROBE)) observed.push(await act(options.cwd));
      return inProcessCliWorkExecutor(file, args, options);
    },
  });
  const [during] = observed;
  assert.ok(during, `${late.stdout}${late.stderr}`);
  assert.equal(observed.length, 1);
  assert.equal(late.code, 1);
  return { during, late };
}

export function project(t: test.TestContext) {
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
  const save = (item: WorkItem) => updateWorkStore(storePath, (store) => ({
    store: { ...store, items: store.items.map((entry) => entry.id === item.id ? item : entry) }, result: undefined,
  }));
  const stopLegacy = async (claimed: WorkItem, token?: string): Promise<StopReply> => {
    const { activeRun } = claimed;
    assert.ok(activeRun);
    const item: WorkItem = {
      ...stopWork(claimed, 'user-requested-stop', NOTE, new Date().toISOString()),
      activeRun: { ...activeRun, token: token ?? activeRun.token },
    };
    await save(item);
    return { item };
  };
  return { fx, storePath, stored, succeed, add, stop, save, stopLegacy };
}

export async function lateChecks(
  t: test.TestContext,
  command: readonly string[],
  act: (task: ReturnType<typeof project>, claimed: WorkItem) => Promise<StopReply>,
): Promise<{ readonly stopped: WorkItem; readonly kept: string | undefined; readonly worktreeRoot: string }> {
  const task = project(t);
  const { fx, stored, succeed, add } = task;
  const { worktreeRoot } = (await add('task-1')).binding;
  await succeed('task', 'reproduce', 'task-1', '--', process.execPath, '-e', PROBE);
  writeFileSync(join(worktreeRoot, 'search.js'), 'export const empty = [];\n');
  fx.git(worktreeRoot, 'add', '.');
  fx.git(worktreeRoot, 'commit', '-m', 'fix search');

  const { during, late } = await duringRun(task, [...command, 'task-1', '--json'], async () => {
    const claimed = await stored();
    const { keptWorktree } = await act(task, claimed);
    return { claimed, stopped: await stored(), kept: keptWorktree };
  });
  assert.equal(during.claimed.activeRun?.kind, 'gate');
  assert.equal(during.stopped.stage, 'stopped');

  assert.match(late.stderr, /Cannot run checks on task-1 in stage stopped/);
  assert.equal(existsSync(join(workArtifactsDir(fx.stateDir(), 'task-1'), 'gate.json')), false);
  assert.deepEqual(await stored(), clearActiveRun(during.stopped));
  assert.equal(existsSync(join(worktreeRoot, 'search.js')), true);
  return { stopped: during.stopped, kept: during.kept, worktreeRoot };
}
