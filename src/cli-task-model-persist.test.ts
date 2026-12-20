import assert from 'node:assert/strict';
import test from 'node:test';
import { add, addExternalWorktree, identity, readStore } from './cli-task-model.test.fixture.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('task add and work add persist the checked identity on both bindings', async (t) => {
  const fx = makeFixture(t);
  const both = { model: 'anthropic/claude-sonnet-4-5', harness: 'claude' };

  assert.deepEqual(identity(await add(fx, 'task', '--model', both.model, '--harness', both.harness)), both);
  assert.deepEqual(identity(await add(fx, 'work', `--harness=${both.harness}`, `--model=${both.model}`)), both);
  assert.deepEqual(identity(await add(fx, 'work', ...addExternalWorktree(fx), '--harness', 'codex', '--model', 'gpt-5.1-codex')),
    { model: 'gpt-5.1-codex', harness: 'codex' });
  assert.deepEqual(identity(await add(fx, 'task', '--model', 'vendor-large')), { model: 'vendor-large', harness: undefined });
  assert.deepEqual(identity(await add(fx, 'work')), { model: undefined, harness: undefined });

  assert.deepEqual(readStore(fx).items.map(identity), [
    both,
    both,
    { model: 'gpt-5.1-codex', harness: 'codex' },
    { model: 'vendor-large', harness: undefined },
    { model: undefined, harness: undefined },
  ]);
});
