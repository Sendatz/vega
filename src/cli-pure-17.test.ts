import assert from 'node:assert/strict';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CliIO } from './cli-main.js';
import { fixture, invoke } from './cli-ext.test.fixture.js';
import { inProcessCliWorkExecutor, runCliInProcess, shellScript } from './cli-test-runner.test.fixture.js';
import { tryExecFixtureGitSync } from './core/git-paths.test.fixture.js';
import { configuredUnitTest } from './mission-exercise.test.fixture.js';
import type { PreparedMissionRun } from './runners/mission.js';
import type { WorkExecutor } from './runners/work.js';

const cleanMissionEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

test('mission prepare discovers procedures at the selected base', async (t) => {
  const { cwd, home, git } = fixture(t, tryExecFixtureGitSync);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const build = '.claude/skills/cleanup/SKILL.md';
  const review = '.claude/skills/code-review/SKILL.md';
  const convention = 'CONTRIBUTING.md';
  mkdirSync(join(cwd, '.claude/skills/cleanup'), { recursive: true });
  mkdirSync(join(cwd, '.claude/skills/code-review'), { recursive: true });
  writeFileSync(join(cwd, build), 'Clean up the build artifacts.\n');
  writeFileSync(join(cwd, review), 'Review the interface changes.\n');
  writeFileSync(join(cwd, convention), 'Document public invariants.\n');
  git('add', '.claude', convention);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Add procedures');
  const base = git('rev-parse', 'HEAD').toString().trim();
  git('rm', '-r', '.claude', convention);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Remove procedures');

  const prepared = await invoke('mission', 'prepare', '--base', base, '--prompt', 'Review the project', '--cwd', cwd, '--home', home, '--json');
  assert.equal(prepared.code, 0, prepared.stderr);
  const { jobs: [job] }: PreparedMissionRun = JSON.parse(prepared.stdout);
  assert.ok(job);
  assert.equal(job.baseSha, base);
  assert.match(job.builderPrompt, /Clean up the build artifacts/);
  assert.match(job.verifierPrompt, /Review the interface changes/);
  assert.ok(job.builderPrompt.includes(join(job.worktreePath, build)));
  assert.ok(job.verifierPrompt.includes(join(job.worktreePath, review)));
  for (const prompt of [job.builderPrompt, job.verifierPrompt]) {
    assert.match(prompt, /Document public invariants/);
    assert.ok(prompt.includes(join(job.worktreePath, convention)));
  }
});

test('mission gate fails a missing planned policy test without invoking the generic runner', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ tests: { unit: { command: configuredUnitTest } } }));
  git('add', '.svega.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Configure unit test');
  const args = ['--cwd', cwd, '--home', home, '--json'];
  const approved = await invoke('trust', 'approve', ...args);
  assert.equal(approved.code, 0, approved.stderr);
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Verify the project', ...args);
  assert.equal(prepared.code, 0, prepared.stderr);
  const plan: PreparedMissionRun = JSON.parse(prepared.stdout);
  const { runId, jobs: [job] } = plan;
  assert.ok(job);
  const fallback = join(root, 'fallback');
  writeFileSync(fallback, '#!/bin/sh\nprintf "Generic fallback ran\\n"\nexit 7\n', { mode: 0o700 });

  const workExecutor: WorkExecutor = async (command, cmdArgs, execOptions) => {
    if (shellScript(command, cmdArgs) === configuredUnitTest) {
      const ok = statSync(join(execOptions.cwd, '.git'), { throwIfNoEntry: false })?.isFile() === true;
      const tap = [
        'TAP version 13',
        '# Subtest: configured unit test',
        `${ok ? 'ok' : 'not ok'} 1 - configured unit test`,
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
        '# duration_ms 0.1',
        '',
      ].join('\n');
      return {
        exitCode: ok ? 0 : 1,
        signal: null,
        timedOut: false,
        stdout: Buffer.from(tap, 'utf8'),
        stderr: Buffer.alloc(0),
        durationMs: 0,
      };
    }
    return inProcessCliWorkExecutor(command, cmdArgs, execOptions);
  };
  const commandExecutor: NonNullable<CliIO['commandExecutor']> = async (spec) => {
    if (spec.command === fallback) {
      return { exitCode: 7, stdout: 'Generic fallback ran\n', stderr: '' };
    }
    throw new Error(`Unexpected mission command: ${spec.command} ${spec.args.join(' ')}`);
  };

  const gate = () => runCliInProcess(['mission', 'gate', runId, job.jobId, '--svega-bin', fallback, ...args], {
    env: cleanMissionEnv,
    workExecutor,
    commandExecutor,
  });
  const configured = await gate();
  assert.equal(configured.code, 0, configured.stderr || configured.stdout);
  assert.match(configured.stdout, /\\nok 1 - configured unit test\\n/);

  rmSync(join(job.worktreePath, '.svega.json'));
  const missing = await gate();
  assert.equal(missing.code, 1, missing.stderr || missing.stdout);
  assert.doesNotMatch(missing.stdout, /Generic fallback ran/);
  assert.match(missing.stdout, /No test command for mode/);

  await t.test('a legacy persisted policy test also fails without the generic runner', async () => {
    const gateCommands = job.gateCommands.map((command) => command.kind === 'test'
      ? { kind: command.kind, mode: command.mode } : command);
    writeFileSync(join(home, '.cache/svega/runs', `${runId}.json`), JSON.stringify({
      ...plan, jobs: [{ ...job, gateCommands }],
    }));
    const legacy = await gate();
    assert.equal(legacy.code, 1, legacy.stderr || legacy.stdout);
    assert.doesNotMatch(legacy.stdout, /Generic fallback ran/);
    assert.match(legacy.stdout, /No test command for mode/);
  });
});
