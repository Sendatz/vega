import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureDir, resolveCacheRoot } from './cache.js';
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

test('loading the module and classifying arguments never reads process.stdin', () => {
  const moduleUrl = new URL('./repro-node-mode.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    let reads = 0;
    Object.defineProperty(process, 'stdin', { configurable: true, get() { reads++; return undefined; } });
    const { nodeReproMode } = await import(${JSON.stringify(moduleUrl)});
    const modes = [['--check', 'a.ts'], ['--test', 'a.ts'], ['a.ts', '--test']].map(nodeReproMode);
    process.stdout.write(JSON.stringify({ modes, reads }));
  `], { env: {}, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });

  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.equal(child.stdout, '{"modes":["syntax","test","script"],"reads":0}');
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

test('Node passes flags through to the script but honors check and test before it', async (t) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const cwd = await mkdtemp(join(cacheRoot, 'node-mode-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'setup.cjs'), "process.env.PRELOADED = 'yes';");
  await writeFile(join(cwd, 'proof.cjs'),
    "process.stdout.write(JSON.stringify([process.env.PRELOADED, ...process.argv.slice(2)]));");
  await writeFile(join(cwd, 'test.cjs'), "require('node:test').test('mode probe', () => {});");

  const run = (args: string[]) => spawnSync(process.execPath, args, {
    cwd, env: { TMPDIR: cwd }, encoding: 'utf8', timeout: 10_000,
  });
  for (const option of spellings) {
    const flags = ['--check', '--test', '-c'];
    const direct = [option, 'proof.cjs', ...flags];
    const script = run(direct);
    if (script.status === 9 && script.stderr.includes('bad option: ' + option)) {
      t.diagnostic(process.version + ' does not support ' + option);
      continue;
    }
    assert.equal(script.status, 0, option + script.stderr);
    assert.ok(script.stdout.includes(JSON.stringify([null, ...flags])), option);
    assert.equal(nodeReproMode(direct), 'script', option);

    const prefix = ['--require', './setup.cjs', option];
    const preloaded = [...prefix, 'proof.cjs', ...flags];
    const loaded = run(preloaded);
    assert.equal(loaded.status, 0, option + loaded.stderr);
    assert.ok(loaded.stdout.includes(JSON.stringify(['yes', ...flags])), option);
    assert.equal(nodeReproMode(preloaded), 'script', option);

    const check = [...prefix, '--check', 'proof.cjs', ...flags];
    const checked = run(check);
    assert.equal(checked.status, 0, option + checked.stderr);
    assert.doesNotMatch(checked.stdout, /--check/, option);
    assert.equal(nodeReproMode(check), 'syntax', option);

    const tests = [...prefix, '--test', '--test-reporter=tap', 'test.cjs'];
    const tested = run(tests);
    assert.equal(tested.status, 0, option + tested.stderr);
    assert.match(tested.stdout, /ok 1 - mode probe/, option);
    assert.equal(nodeReproMode(tests), 'test', option);
  }
});
