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
      const tapOut = (name: string) =>
        `TAP version 13\n# Subtest: ${name}\nok 1 - ${name}\n  ---\n  duration_ms: 0.2\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.0\n`;
      const specOut = (name: string) =>
        `✔ ${name} (0.2ms)\nℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1.0\n`;
      const label = entry === 'checks/load' ? 'checks/load' : '/health';
      const raw = reporter === 'tap' ? tapOut(label) : specOut(label);
      const output = await runReproCommand({
        argv: [process.execPath, '--test', `--test-reporter=${reporter}`, entry],
        cwd, env: process.env, timeoutMs: 30_000, scratchRoot: join(dir, 'scratch'), baseSha: BASE_SHA, isolated: false,
        executor: async () => ({
          exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from(raw), stderr: Buffer.alloc(0), durationMs: 1,
        }),
      });
      assert.equal(output.run.exitCode, 0);
      assert.equal('execution' in output.run, false);
      return output.execution.status;
    };
    assert.equal(await statusOf('checks/load'), 'unknown', reporter);
    assert.equal(await statusOf('route.test.mjs'), 'success', reporter);
  }
});
