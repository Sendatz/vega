import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { CliIO } from './cli-main.js';
import { fixture, invoke } from './cli-ext.test.fixture.js';
import { inProcessCliWorkExecutor, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { configuredUnitTest } from './mission-exercise.test.fixture.js';
import type { WorkExecutor } from './runners/work.js';

const cleanMissionEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

test('grouped help, help --all, bare svega, status, doctor pack warn, and init Next line', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);

  const primaryHelp = await invoke('--help', '--cwd', outside, '--home', home);
  assert.equal(primaryHelp.code, 0, primaryHelp.stderr);
  const primaryVerbs = primaryHelp.stdout.split('\n').filter((line) => /^  [a-z]/.test(line));
  assert.equal(primaryVerbs.length, 7);

  const bareOutside = await invoke('--cwd', outside, '--home', home);
  assert.equal(bareOutside.code, 0, bareOutside.stderr);
  assert.equal(bareOutside.stdout, primaryHelp.stdout);

  const allHelpJson = await invoke('help', '--all', '--json', '--cwd', outside, '--home', home);
  assert.equal(allHelpJson.code, 0, allHelpJson.stderr);
  const helpData = JSON.parse(allHelpJson.stdout);
  assert.deepEqual(helpData.primary, ['init', 'doctor', 'status', 'check', 'pack', 'trust', 'task']);
  const commandNames = (helpData.commands as { name: string }[]).map(({ name }) => name);
  assert.equal(commandNames.length - 1, 33);
  assert.ok(commandNames.includes('audit-architecture'));
  const architectureHelp = (helpData.commands as { name: string; group: string; usage: string }[])
    .find(({ name }) => name === 'audit-architecture');
  assert.equal(architectureHelp?.group, 'checks');
  assert.equal(architectureHelp?.usage, '--policy <json-file> --base <rev> [--head <rev>]');

  const allHelpText = await invoke('help', '--all', '--cwd', outside, '--home', home);
  assert.equal(allHelpText.code, 0, allHelpText.stderr);
  for (const heading of ['Setup', 'Repository', 'Checks', 'Tasks', 'Automation', 'Advanced']) {
    assert.ok(allHelpText.stdout.includes(`\n${heading}\n`), `help --all missing group heading ${heading}`);
  }
  for (const retiredHeading of ['Start', 'Gate', 'Work', 'Plumbing']) {
    assert.ok(!allHelpText.stdout.includes(`\n${retiredHeading}\n`), `help --all must not contain ${retiredHeading}`);
  }
  assert.ok(!allHelpText.stdout.toLowerCase().includes('ketchup'));
  for (const cmd of helpData.commands as { name: string }[]) {
    assert.ok(allHelpText.stdout.includes(`  ${cmd.name}`), `help --all missing ${cmd.name}`);
  }

  const helpCheck = await invoke('help', 'check', '--cwd', outside, '--home', home);
  const checkHelp = await invoke('check', '--help', '--cwd', outside, '--home', home);
  assert.equal(helpCheck.stdout, checkHelp.stdout);

  const unknown = await invoke('does-not-exist', '--cwd', outside, '--home', home);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Run: svega help --all/);

  const bareInside = await invoke('--cwd', cwd, '--home', home);
  assert.equal(bareInside.code, 0, bareInside.stderr);
  assert.match(bareInside.stdout, /^Vega · /);
  assert.match(bareInside.stdout, /Check setup\s+Built-in checks only/);
  assert.match(bareInside.stdout, /Open   none/);
  assert.match(bareInside.stdout, /Next   svega pack generate/);
  assert.equal(git('status', '--porcelain').toString().trim(), '');

  const doctor = await invoke('doctor', '--cwd', cwd, '--home', home, '--json');
  assert.equal(doctor.code, 0, doctor.stderr);
  const doctorData = JSON.parse(doctor.stdout);
  const packsCheck = doctorData.checks.find((c: { id: string }) => c.id === 'packs');
  assert.equal(packsCheck?.status, 'warn');
  assert.match(String(packsCheck?.message), /svega pack generate/);

  mkdirSync(join(home, '.claude'));
  const initRes = await invoke('init', '--cwd', cwd, '--home', home);
  assert.equal(initRes.code, 0, initRes.stderr);
  assert.match(initRes.stdout, /Next: open this repository in claude and type \/svega/);
});

test('mission prepare, gate, and finalize share persistent worktree state', async (t) => {
  const { cwd, home, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const policy = {
    tests: { unit: { command: configuredUnitTest } },
    workflows: [{ id: 'post-check', stage: 'post-build', command: 'cat "${packDir}/workflow.txt"', required: true }],
  };
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify(policy));
  writeFileSync(join(cwd, 'workflow.txt'), 'approved workflow ran');
  git('add', '.svega.json', 'workflow.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Configure unit test');

  const workExecutor: WorkExecutor = async (command, cmdArgs, execOptions) => {
    if ((command === '/bin/sh' || command === 'sh') && cmdArgs[0] === '-c' && cmdArgs[1] === configuredUnitTest) {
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
    const match = spec.command === 'sh' && spec.args[0] === '-c'
      ? /^cat "([^"]+)"$/.exec(spec.args[1] ?? '')
      : null;
    assert.ok(match?.[1] !== undefined, `Unexpected mission command: ${spec.command} ${spec.args.join(' ')}`);
    return { exitCode: 0, stdout: readFileSync(resolve(spec.cwd, match[1]), 'utf8'), stderr: '' };
  };
  const invokeMission = (...cliArgs: string[]) => runCliInProcess(cliArgs, {
    env: cleanMissionEnv,
    workExecutor,
    commandExecutor,
  });

  const prepared = await invokeMission('mission', 'prepare', '--prompt', 'Review the project', '--job-id', 'job-one', ...options);
  assert.equal(prepared.code, 0, prepared.stderr);
  const runId = /"runId": "([^"]+)"/.exec(prepared.stdout)?.[1];
  assert.ok(runId);
  assert.match(prepared.stdout, /"jobId": "job-one"/);
  const blocked = await invokeMission('mission', 'gate', runId, 'job-one', ...options);
  assert.equal(blocked.code, 1, blocked.stderr);
  assert.match(blocked.stdout, /require approval/);
  assert.doesNotMatch(blocked.stdout, /"stdout": "approved workflow ran"/);
  assert.equal((await invokeMission('trust', 'approve', ...options)).code, 0);
  const checked = await invokeMission('mission', 'gate', runId, 'job-one', ...options);
  assert.equal(checked.code, 0, checked.stderr || checked.stdout);
  assert.match(checked.stdout, /"status": "pass"/);
  assert.match(checked.stdout, /\\nok 1 - configured unit test\\n/);
  assert.match(checked.stdout, /"stdout": "approved workflow ran"/);
  const finalized = await invokeMission('mission', 'finalize', runId, 'job-one', '--verdict', 'reject', '--summary', 'Fixture complete', ...options);
  assert.equal(finalized.code, 0, finalized.stderr);
  assert.match(finalized.stdout, /"verdict": "reject"/);
  assert.equal(git('worktree', 'list', '--porcelain').toString().match(/^worktree /gm)?.length, 1);
});
