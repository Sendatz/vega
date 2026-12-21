import assert from 'node:assert/strict';

import { test } from 'node:test';

import { nodeReproMode } from './repro-node-mode.js';

const spellings = [
  '--trace-gc', '--trace-sync-io', '--enable-network-family-autoselection',
  '--interpreted-frames-native-stack', '--experimental-modules', '--no-network-family-autoselection',
].flatMap((flag) => [flag, '--' + flag.slice(2).replaceAll('-', '_')]);

test('syntax checks take precedence over test mode before the script', () => {
  assert.equal(nodeReproMode([]), 'script');
  assert.equal(nodeReproMode(['--test']), 'test');
  assert.equal(nodeReproMode(['--trace-warnings', '--test', 'test.js']), 'test');
  for (const flag of ['--check', '-c']) {
    for (const prefix of [[], ['--trace-warnings'], ['--test']]) {
      assert.equal(nodeReproMode([...prefix, flag, 'app.mjs']), 'syntax');
    }
    assert.equal(nodeReproMode([flag, '--test', 'app.js']), 'syntax');
  }
});

test('script-shaped option values keep subsequent Node options visible', () => {
  for (const option of [
    '--require', '-r', '--import', '-C', '--conditions', '--env-file', '--env-file-if-exists',
    '--loader', '--experimental-loader', '--test-reporter', '--test-reporter-destination',
    '--test-name-pattern', '--test-skip-pattern', '--title', '--trace-event-file-pattern',
    '--trace-event-categories', '--trace-require-module', '--trace_event_categories', '--env_file',
    '--unknown-option', '--trace-unknown', '--no-unknown-option', '--no-require', '--no_require',
    '-_trace_sync_io', '--trace_gc_unknown',
  ]) {
    const prefix = [option, './setup.js'];
    for (const flag of ['--check', '-c']) {
      assert.equal(nodeReproMode([...prefix, flag, 'repro.js']), 'syntax', option);
    }
    assert.equal(nodeReproMode([...prefix, '--test', 'repro.js']), 'test', option);
    assert.equal(nodeReproMode([...prefix, 'repro.js', '--check']), 'script', option);
  }
});

test('a script after a bare switch or an attached value receives its own flags', () => {
  for (const option of [
    ...spellings, '--trace-exit', '--trace-sigint', '--trace-tls', '--trace-events-enabled',
    '--no-trace-sync-io', '--no_trace_sync_io', '--zero-fill-buffers', '--test-force-exit',
    '--expose-gc', '--jitless', '--interactive', '-i', '--unknown-option=setup.js',
    '--experimental-json-modules', '--experimental_top_level_await', '--experimental-wasm-modules',
    '--napi-modules', '--no-trace-gc', '--perf-basic-prof',
  ]) {
    for (const flag of ['--check', '-c', '--test']) {
      assert.equal(nodeReproMode([option, 'repro.js', flag]), 'script', option);
      assert.equal(nodeReproMode(['-r', './setup.js', option, 'repro.js', flag]), 'script', option);
    }
  }
});

test('scripts, option terminators and inline code end Node option parsing after preloads', () => {
  for (const prefix of [
    [], ['--require', './setup.cjs'], ['--require=./setup.js', '--import=./other.mjs'],
    ['--require', './setup.js', '-r', './other.cjs', '--import', './init.mjs'],
    ['--trace-warnings'], ['--no-warnings'], ['--enable-source-maps'],
    ['--import', './setup.mjs', '--trace-warnings'],
  ]) {
    assert.equal(nodeReproMode([...prefix, '--check', 'repro.js']), 'syntax');
    assert.equal(nodeReproMode([...prefix, '--test', 'repro.js']), 'test');
    for (const end of [
      '--', '-e', '-p', '--eval', '--print', '--eval=1', '--print=1',
      'repro.js', './repro.cjs', '/opt/repro.mjs', 'repro.ts', 'repro.tsx', 'repro.jsx',
      'test\nname.mts', 'repro.ctsx', 'repro.mjsx',
    ]) {
      assert.equal(nodeReproMode([...prefix, end, '--test', '-c', '--check']), 'script', end);
      assert.equal(nodeReproMode([...prefix, '--test', end, '-c']), 'test', end);
    }
  }
});
