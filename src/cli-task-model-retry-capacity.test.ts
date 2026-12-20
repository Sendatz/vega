import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { appTest, B, candidate, commit, flags, identity, storeText, task } from './cli-task-model-retry.test.fixture.js';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkStore } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('a redeclaration that waits for capacity writes nothing and starts no process', async (t) => {
  const marker = `${appTest}\nif (process.argv[1]) writeFileSync(process.argv[1], 'started');`;
  const scratch = makeFixture(t).root;
  const started = join(scratch, 'started');
  const fx = await candidate(t, [marker, started]);
  commit(fx, 'good\n');
  rmSync(started);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const store = JSON.parse(storeText(fx)) as WorkStore;
  const activeRun = { kind: 'gate', pid: process.pid, token: 'other', startedAt: new Date().toISOString() } as const;
  writeFileSync(storePath, JSON.stringify({ ...store, items: [...store.items, { ...task(fx), id: 'task-2', activeRun }] }));
  const before = storeText(fx);

  for (const command of [['task', 'run-checks'], ['work', 'run-checks'], ['work', 'gate']]) {
    const waiting = await fx.run([...command, 'task-1', ...flags(B), '--json']);
    const label = command.join(' ');
    assert.equal(waiting.code, 1, `${label}: ${waiting.stderr}`);
    assert.deepEqual(JSON.parse(waiting.stdout).blockingTasks, ['task-2'], label);
    assert.equal(storeText(fx), before, label);
    assert.equal(existsSync(started), false, label);
  }

  writeFileSync(storePath, JSON.stringify(store));
  const admitted = await fx.run(['work', 'gate', 'task-1', ...flags(B)]);
  assert.equal(admitted.code, 0, admitted.stderr);
  assert.equal(existsSync(started), true);
  assert.deepEqual(identity(task(fx)), B);
});
