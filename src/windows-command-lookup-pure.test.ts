import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { isAbsentFromSystemPathDir } from './core/path-lookup.js';
import { defaultWorkExecutor, isBareCommandMissingOnWindows } from './runners/work.js';

test('a bare command is missing on Windows unless a .com or .exe file exists where Windows looks', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-command-lookup-')));
  const { platform } = process;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  const [cwd, bin] = [join(root, 'repo'), join(root, 'bin')];
  for (const dir of [cwd, bin]) mkdirSync(dir);
  for (const file of [join(bin, 'on-path.exe'), join(cwd, 'in-cwd.com'), join(bin, 'exact.tool'), join(bin, 'batch.cmd')]) writeFileSync(file, '');
  const env = { Path: ['', `"${bin}"`].join(delimiter) };
  for (const command of ['on-path', 'in-cwd', 'exact.tool', join(bin, 'absent'), 'bin/absent']) {
    assert.equal(isBareCommandMissingOnWindows(command, cwd, env), false, command);
  }
  for (const command of ['absent', 'batch', 'exact']) assert.equal(isBareCommandMissingOnWindows(command, cwd, env), true, command);
  assert.equal(isBareCommandMissingOnWindows('absent', cwd, {}), false);

  Object.defineProperty(process, 'platform', { value: 'win32' });
  const result = await defaultWorkExecutor('absent', [], { cwd, env, timeoutMs: 1_000 });
  assert.deepEqual([result.exitCode, result.stderr.toString('utf8')], [127, 'spawn absent ENOENT']);
});

test('a listed system folder rules out only the names it does not contain', () => {
  const windows = process.platform === 'win32';
  for (const entry of (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean).slice(0, 3)) {
    let names: readonly string[] = [];
    try { names = readdirSync(resolve(entry)).slice(0, 3); } catch { continue; }
    for (const name of names) assert.equal(isAbsentFromSystemPathDir(entry, name.toUpperCase()), false, name);
    if (!windows) assert.equal(isAbsentFromSystemPathDir(entry, 'definitely-not-here.exe'), false);
  }
  assert.equal(isAbsentFromSystemPathDir(resolve('not-a-system-folder'), 'anything.exe'), false);
});
