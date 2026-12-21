import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runReproCommand } from './work.js';
import { BASE_SHA, scratch } from './repro-execution.test.fixture.js';

test('runReproCommand does not count an empty extensionless Node entry as an executed test', async (t) => {
  const dir = await scratch(t);
  const cwd = join(dir, 'worktree');
  mkdirSync(join(cwd, 'checks'), { recursive: true });
  writeFileSync(join(cwd, 'checks', 'load'), '');
  writeFileSync(join(cwd, 'route.test.mjs'), "import test from 'node:test'; test('/health', () => {});\n");
  for (const reporter of ['tap', 'spec']) {
    const statusOf = async (entry: string) => {
      const output = await runReproCommand({
        argv: [process.execPath, '--test', `--test-reporter=${reporter}`, entry],
        cwd, env: process.env, timeoutMs: 30_000, scratchRoot: join(dir, 'scratch'), baseSha: BASE_SHA, isolated: false,
      });
      assert.equal(output.run.exitCode, 0);
      assert.equal('execution' in output.run, false);
      return output.execution.status;
    };
    assert.equal(await statusOf('checks/load'), 'unknown', reporter);
    assert.equal(await statusOf('route.test.mjs'), 'success', reporter);
  }
});
