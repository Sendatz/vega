import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fixture as cliFixture } from '../cli-ext.test.fixture.js';
import { hermeticGitEnv, runCliInProcess } from '../cli-test-runner.test.fixture.js';
import type { GenericCommandExecutor } from './generic.js';
import { fixture } from './ts-js-test-execution.test.fixture.js';
import { runTsJsTest } from './ts-js.js';
import type { WorkExecutor } from './work.js';

const tap = 'TAP version 13\nok 1 - approved\n1..1\n# tests 1\n# pass 1\n# fail 0\n';
const suites = [
  { tool: 'generic-test', path: 'package.json', text: '{"scripts":{"test":"repository-script"}}' },
  { tool: 'vitest', path: 'node_modules/vitest/vitest.mjs', text: '' },
  { tool: 'jest', path: 'node_modules/jest/bin/jest.js', text: '' },
  { tool: 'node-test', path: 'checks/a.test.js', text: '' },
] as const;

function recorder() {
  const commands: string[] = [];
  const executor: GenericCommandExecutor = async (command) => {
    commands.push(command);
    return { exitCode: 0, stdout: tap, stderr: '' };
  };
  return { commands, executor };
}

for (const { tool, path, text } of suites) {
  test(`${tool} runs only when repository trust allows it`, async (t) => {
    const paths = await fixture(t, {});
    mkdirSync(dirname(join(paths.worktreeRoot, path)), { recursive: true });
    writeFileSync(join(paths.worktreeRoot, path), text);
    for (const trustStatus of ['untrusted', 'changed'] as const) {
      for (const trustFix of [undefined, 'svega trust add-source ./pack']) {
        const { commands, executor } = recorder();
        const result = await runTsJsTest({
          ...paths, mode: 'unit', trustStatus, ...(trustFix === undefined ? {} : { trustFix }),
        }, undefined, undefined, executor);
        assert.deepEqual(commands, []);
        assert.equal(result.tool, tool);
        assert.notEqual(result.command, '');
        assert.equal(result.status, 'error');
        assert.equal(result.exitCode, 1);
        assert.deepEqual(result.execution, { status: 'not-run' });
        assert.ok(result.stderr.endsWith(`Run: ${trustFix ?? 'svega trust approve'}`), result.stderr);
        assert.equal(existsSync(paths.cacheRoot), false);
      }
    }
    for (const trustStatus of ['trusted', 'not-needed', undefined] as const) {
      const { commands, executor } = recorder();
      const result = await runTsJsTest({
        ...paths, mode: 'unit', ...(trustStatus === undefined ? {} : { trustStatus }),
      }, undefined, undefined, executor);
      assert.equal(commands.length, 1);
      assert.equal(result.tool, tool);
      assert.equal(result.status, 'pass', result.stderr);
    }
  });
}

test('svega test runs an inferred package script only while the repository config is approved', async (t) => {
  const { cwd, home } = cliFixture(t);
  const env = { PATH: process.env.PATH, ...hermeticGitEnv };
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const commands: string[] = [];
  const workExecutor: WorkExecutor = async (command, args) => {
    commands.push([command, ...args].join(' '));
    return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from(tap), stderr: Buffer.alloc(0), durationMs: 0 };
  };
  const invoke = (...args: string[]) => runCliInProcess([...args, ...options], { env, workExecutor });
  writeFileSync(join(cwd, 'package.json'), '{"scripts":{"test":"repository-script"}}');
  writeFileSync(join(cwd, '.svega.json'), '{"checks":[]}');

  const blocked = await invoke('test', '--mode', 'unit');
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /svega trust approve/);
  const preview = await invoke('test', '--mode', 'unit', '--dry-run');
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /"command": "npm test"/);
  assert.deepEqual(commands, []);

  assert.equal((await invoke('trust', 'approve')).code, 0);
  const approved = await invoke('test', '--mode', 'unit');
  assert.equal(approved.code, 0, approved.stderr || approved.stdout);
  assert.equal(commands.length, 1);

  writeFileSync(join(cwd, '.svega.json'), '{"checks":[],"tests":{}}');
  const changed = await invoke('test', '--mode', 'unit');
  assert.equal(changed.code, 1);
  assert.match(changed.stdout, /svega trust approve/);
  assert.equal(commands.length, 1);
});
