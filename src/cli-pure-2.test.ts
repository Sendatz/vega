import assert from 'node:assert/strict';

import { mkdirSync, statSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import { test } from 'node:test';

import { fixture, invoke, invokeWith } from './cli-ext.test.fixture.js';
import { missionTestBinary } from './mission-exercise.test.fixture.js';
import type { PreparedMissionRun } from './runners/mission.js';

test('strict mission preparation and headless execution reject identical runner targets', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  const options = ['--cwd', cwd, '--home', home, '--prompt', 'Review the project', '--builder', 'claude', '--verifier', 'claude'];
  for (const action of ['prepare', 'run']) {
    const result = await invoke('mission', action, '--require-distinct-verifier', ...options);
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /requires an independent verifier distinct from the builder/);
  }
  assert.equal(git('worktree', 'list', '--porcelain').toString().match(/^worktree /gm)?.length, 1);
  assert.match((await invoke('mission', '--help')).stdout, /--allow-same-verifier/);
});

test('mission gate keeps a planned built-in test when the source later configures the same mode', async (t) => {
  const { cwd, home, root } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const args = ['--cwd', cwd, '--home', home, '--json'];
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Verify the project', '--test-mode', 'unit', ...args);
  assert.equal(prepared.code, 0, prepared.stderr);
  const { runId, jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);

  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ tests: { unit: { command: 'printf "source unit test"' } } }));
  const fallback = missionTestBinary(root);
  const gate = await invokeWith({
    commandExecutor: async (spec) => {
      if (spec.command === fallback) {
        const ok = statSync(join(spec.cwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
        return {
          exitCode: ok ? 0 : 1,
          stdout: `${[
            'TAP version 13',
            '# Subtest: Built-in test ran',
            `${ok ? 'ok' : 'not ok'} 1 - Built-in test ran`,
            '  ---',
            '  duration_ms: 0.1',
            "  type: 'test'",
            '  ...',
            '1..1',
            '# tests 1',
            '# suites 0',
            `# pass ${ok ? 1 : 0}`,
            `# fail ${ok ? 0 : 1}`,
            '# cancelled 0',
            '# skipped 0',
            '# todo 0',
            '# duration_ms 1.0',
          ].join('\n')}\n`,
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: `unexpected command: ${spec.command}` };
    },
  }, 'mission', 'gate', runId, job.jobId, '--svega-bin', fallback, ...args);
  assert.equal(gate.code, 0, gate.stderr || gate.stdout);
  assert.match(gate.stdout, /\\nok 1 - Built-in test ran\\n/);
  assert.deepEqual(job.gateCommands.find(({ kind }) => kind === 'test'), { kind: 'test', mode: 'unit', requireConfigured: false });
});
