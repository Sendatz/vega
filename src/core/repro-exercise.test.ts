import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestExecutionEvidence } from '../types.js';
import { reproExercises } from './repro-exercise.js';

const success: TestExecutionEvidence = { status: 'success', total: 1, passed: 1 };
const silent: TestExecutionEvidence = { status: 'unknown' };

test('missing or blank executables never exercise a reproduction', () => {
  for (const command of [[], [''], [' \t', 'script.js']]) {
    assert.equal(reproExercises(command, success, false), false);
    assert.equal(reproExercises(command, silent, false), false);
  }
});

test('syntax checks never count, even with a passing report', () => {
  for (const command of [
    ['node', '--check', 'app.js'],
    ['/opt/bin/node', '--trace-warnings', '-c', 'app.mjs'],
    ['node.exe', '--test', '--check', 'app.js'],
    ['C:\\Program Files\\nodejs\\node.exe', '-c', 'app.js'],
  ]) {
    assert.equal(reproExercises(command, success, true), false, command.join(' '));
    assert.equal(reproExercises(command, silent, false), false, command.join(' '));
  }
});

test('Node option values that look like scripts do not hide syntax checks or test mode', () => {
  for (const option of [
    '--require', '-r', '--import', '-C', '--conditions', '--env-file', '--env-file-if-exists',
    '--loader', '--experimental-loader', '--test-reporter', '--test-reporter-destination',
    '--test-name-pattern', '--test-skip-pattern', '--title', '--unknown-option',
  ]) {
    const prefix = ['node', option, './setup.js'];
    for (const flag of ['--check', '-c']) {
      const command = [...prefix, flag, 'repro.js'];
      assert.equal(reproExercises(command, silent, false), false, command.join(' '));
      assert.equal(reproExercises(command, success, true), false, command.join(' '));
    }
    const tests = [...prefix, '--test', 'repro.js'];
    assert.equal(reproExercises(tests, silent, false), false, tests.join(' '));
    assert.equal(reproExercises(tests, success, true), true, tests.join(' '));
  }
});

test('only standalone Node options let the next script name end option parsing', () => {
  for (const [option, standalone] of [
    ['--trace-sync-io', true],
    ['--trace-exit', true],
    ['--trace-sigint', true],
    ['--trace-tls', true],
    ['--trace-events-enabled', true],
    ['--no-trace-sync-io', true],
    ['--zero-fill-buffers', true],
    ['--test-force-exit', true],
    ['--expose-gc', true],
    ['--jitless', true],
    ['--trace-event-file-pattern', false],
    ['--trace-event-categories', false],
    ['--trace-require-module', false],
    ['--trace-unknown', false],
    ['--no-unknown-option', false],
    ['--no-require', false],
    ['--require', false],
  ] as const) {
    const prefix = ['node', option, 'repro.js'];
    for (const flag of ['--check', '-c']) {
      const command = [...prefix, flag, 'target.js'];
      assert.equal(reproExercises(command, success, true), standalone, command.join(' '));
      assert.equal(reproExercises(command, silent, false), standalone, command.join(' '));
    }
    const tests = [...prefix, '--test'];
    assert.equal(reproExercises(tests, silent, false), standalone, tests.join(' '));
  }
});

test('Node preloads leave the script and its flag-like arguments intact', () => {
  for (const options of [
    ['--require', './setup.cjs'],
    ['--require=./setup.js', '--import=./other.mjs'],
    ['--require', './setup.js', '-r', './other.cjs', '--import', './init.mjs'],
    ['--trace-warnings'],
    ['--no-warnings'],
    ['--enable-source-maps'],
    ['--import', './setup.mjs', '--trace-warnings'],
  ]) {
    const prefix = ['node', ...options];
    assert.equal(reproExercises([...prefix, '--check', 'repro.js'], success, true), false, prefix.join(' '));
    assert.equal(reproExercises([...prefix, '--test', 'repro.js'], silent, false), false, prefix.join(' '));
    for (const end of ['repro.js', '--', '-e', '-p', '--eval', '--print', '--eval=1', '--print=1']) {
      const command = [...prefix, end, '-c', '--test', '--check'];
      assert.equal(reproExercises(command, silent, false), true, command.join(' '));
      assert.equal(reproExercises(command, success, true), true, command.join(' '));
    }
  }
});

test('custom commands can report success but failed, skipped and absent tests never count', () => {
  const command = ['custom', 'reproduce'];
  for (const needsReport of [false, true]) {
    assert.equal(reproExercises(command, success, needsReport), true);
    for (const status of ['failure', 'skipped', 'not-run'] as const) {
      assert.equal(reproExercises(command, { status }, needsReport), false, status);
    }
  }
});

test('a silent reproduction script counts only when no report is required', () => {
  for (const command of [['node', 'repro.js'], ['npm', 'run', 'reproduce'], ['custom', '--test']]) {
    assert.equal(reproExercises(command, silent, false), true, command.join(' '));
    assert.equal(reproExercises(command, silent, true), false, command.join(' '));
  }
});

test('unknown evidence with even one count cannot pass as a silent script', () => {
  for (const counts of [{ total: 0 }, { total: 1 }, { passed: 1 }, { failed: 0 }, { skipped: 0 }, { cancelled: 0 }]) {
    assert.equal(reproExercises(['node', 'repro.js'], { status: 'unknown', ...counts }, false), false, JSON.stringify(counts));
  }
});

test('test commands require a passing report even when silent scripts are allowed', () => {
  for (const command of [
    ['node', '--test'],
    ['/opt/bin/node', '--trace-warnings', '--test', 'test.js'],
    ['node.exe', '--test'],
    ['jest'],
    ['vitest', 'run'],
    ['npm', 'run', 'test:unit'],
    ['pnpm', 'test'],
    ['yarn', 't'],
    ['bun', 'test'],
    ['npx', 'jest'],
    ['bunx', 'vitest'],
  ]) {
    assert.equal(reproExercises(command, silent, false), false, command.join(' '));
    assert.equal(reproExercises(command, success, true), true, command.join(' '));
  }
});

test('Node flags in script arguments do not change which evidence is required', () => {
  for (const end of [
    '--', '-e', '-p', '--eval', '--print', '--eval=1', '--print=1',
    'repro.js', './repro.cjs', '/opt/repro.mjs', 'repro.ts', 'repro.tsx', 'repro.jsx',
  ]) {
    const command = ['node', end, '--test', '-c', '--check'];
    assert.equal(reproExercises(command, silent, false), true, end);
    assert.equal(reproExercises(command, success, true), true, end);
    assert.equal(reproExercises(['node', '--test', end, '-c'], silent, false), false, end);
    assert.equal(reproExercises(['node', '--test', end, '-c'], success, true), true, end);
  }
});

test('standalone switches preserve script arguments and test mode with or without preloads', () => {
  for (const option of [
    '--trace-gc', '--trace_sync_io', '--enable-network-family-autoselection',
    '--interpreted-frames-native-stack', '--experimental-modules',
  ]) {
    for (const preload of [[], ['--require', './setup.cjs'], ['--import', './setup.mjs']]) {
      const prefix = ['node', ...preload, option];
      for (const flag of ['--check', '-c', '--test']) {
        const script = [...prefix, 'proof.js', flag];
        assert.equal(reproExercises(script, silent, false), true, script.join(' '));
        assert.equal(reproExercises(script, silent, true), false, script.join(' '));
        const command = [...prefix, flag, 'proof.js'];
        assert.equal(reproExercises(command, silent, false), false, command.join(' '));
        assert.equal(reproExercises(command, success, true), flag === '--test', command.join(' '));
      }
    }
  }
});
