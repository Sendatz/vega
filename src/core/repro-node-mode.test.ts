import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureDir, resolveCacheRoot } from './cache.js';
import { nodeReproMode } from './repro-node-mode.js';
import { runAsync, spellings } from './repro-node-mode.test.fixture.js';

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

test('Node passes flags through to the script but honors check and test before it', async (t) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const cwd = await mkdtemp(join(cacheRoot, 'node-mode-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await Promise.all([
    writeFile(join(cwd, 'setup.cjs'), "process.env.PRELOADED = 'yes';"),
    writeFile(join(cwd, 'proof.cjs'), "process.stdout.write(JSON.stringify([process.env.PRELOADED, ...process.argv.slice(2)]));"),
    writeFile(join(cwd, 'test.cjs'), "require('node:test').test('mode probe', () => {});"),
  ]);
  await Promise.all(spellings.map(async (option) => {
    const flags = ['--check', '--test', '-c'];
    const direct = [option, 'proof.cjs', ...flags];
    const script = await runAsync(cwd, direct);
    if (script.status === 9 && script.stderr.includes('bad option: ' + option)) {
      t.diagnostic(process.version + ' does not support ' + option);
      return;
    }
    assert.equal(script.status, 0, option + script.stderr);
    assert.ok(script.stdout.includes(JSON.stringify([null, ...flags])), option);
    assert.equal(nodeReproMode(direct), 'script', option);
    const prefix = ['--require', './setup.cjs', option];
    const preloaded = [...prefix, 'proof.cjs', ...flags];
    const check = [...prefix, '--check', 'proof.cjs', ...flags];
    const tests = [...prefix, '--test', '--test-reporter=tap', 'test.cjs'];
    const [loaded, checked, tested] = await Promise.all([
      runAsync(cwd, preloaded), runAsync(cwd, check), runAsync(cwd, tests),
    ]);
    assert.equal(loaded.status, 0, option + loaded.stderr);
    assert.ok(loaded.stdout.includes(JSON.stringify(['yes', ...flags])), option);
    assert.equal(nodeReproMode(preloaded), 'script', option);
    assert.equal(checked.status, 0, option + checked.stderr);
    assert.doesNotMatch(checked.stdout, /--check/, option);
    assert.equal(nodeReproMode(check), 'syntax', option);
    assert.equal(tested.status, 0, option + tested.stderr);
    assert.match(tested.stdout, /ok 1 - mode probe/, option);
    assert.equal(nodeReproMode(tests), 'test', option);
  }));
});
