import assert from 'node:assert/strict';

import { mkdir, mkdtemp, rm, rmdir, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { directNodeSpec, regularNodeSpec } from './direct-node-spec.js';

import { command, multiline, prefix, script } from './direct-node-spec.test.fixture.js';

test('requires both literal Node spec inputs to be regular files in the working directory', async (context) => {
  if (process.platform === 'win32' || process.execPath.includes("'")) {
    assert.equal(await regularNodeSpec(command(), resolveCacheRoot(), {}), undefined);
    return;
  }
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'regular-node-spec-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'spec inputs');
  await mkdir(cwd);
  const outside = join(root, 'outside.js');
  await writeFile(outside, '');
  await writeFile(join(cwd, multiline), '');
  await writeFile(join(cwd, script), '');
  assert.equal(await regularNodeSpec(command(), cwd, { NODE_OPTIONS: '' }), undefined);
  for (const [first, second] of [[multiline, script], [script, multiline]] as const) {
    const launch = await regularNodeSpec(command(first, second), cwd, {});
    assert.deepEqual(launch, { executable: process.execPath, args: ['--test', '--test-reporter=spec', first, second] });
    const file = join(cwd, first);
    await rm(file);
    assert.equal(await regularNodeSpec(command(), cwd, {}), undefined);
    await mkdir(file);
    assert.equal(await regularNodeSpec(command(), cwd, {}), undefined);
    await rmdir(file);
    for (const target of [join(cwd, second), outside]) {
      await symlink(target, file);
      assert.equal(await regularNodeSpec(command(), cwd, {}), undefined);
      await rm(file);
    }
    await writeFile(file, '');
  }
});

test('accepts the file alphabets and limits each name to 255 UTF-8 bytes', () => {
  const longName = `_9.#- ()\n${'✔'.repeat(82)}`;
  const longScript = `${'a'.repeat(252)}.js`;
  for (const file of [longScript, '_9.fixture-3.mjs', script]) {
    const launch = directNodeSpec(command(longName, file), { NODE_OPTIONS: undefined });
    if (process.platform === 'win32' || process.execPath.includes("'")) assert.equal(launch, undefined);
    else assert.deepEqual(launch?.args, ['--test', '--test-reporter=spec', longName, file]);
  }
  assert.equal(directNodeSpec(command(longName + 'x'), {}), undefined);
  assert.equal(directNodeSpec(command(multiline, 'x' + longScript), {}), undefined);
});

test('rejects child environment overrides even when empty', () => {
  for (const key of ['NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'NODE_REPL_EXTERNAL_MODULE', 'NODE_CHANNEL_FD']) {
    for (const value of ['', '1']) assert.equal(directNodeSpec(command(), { [key]: value }), undefined, key);
  }
});

test('rejects other commands, shell syntax and noncanonical quoting or spacing', () => {
  const valid = command();
  for (const input of [
    valid.replace(process.execPath, 'node'), valid.replace("'--test'", '--test'),
    valid.replace("'--test'", '"--test"'), valid.replace('spec', 'tap'), valid.replace(' ', '  '),
    valid.replace("' '", "'\t'"), valid.replace("' '", "'\n'"), ` ${valid}`, `${valid}\n`,
    `${valid} && true`, `${valid} | cat`, `A=1 ${valid}`, `${valid} 'more.js'`, `${prefix} '${script}'`,
  ]) assert.equal(directNodeSpec(input, {}), undefined, input);
});

test('requires one plain script and one multiline leaf with nonempty lines', () => {
  for (const file of [
    script, 'one', '-a\nb', ' a\nb', '.a\nb', '\na', 'a\n', 'a\n\nb', 'a\t\nb', 'a\r\nb', 'a\n\0',
    'a\n../b', 'a\n\\b', 'a\n*', 'a\n?', 'a\n[0]', "a\nb'c", 'a\n$(echo)', 'a\n`echo`', 'a\n✓',
  ]) assert.equal(directNodeSpec(command(file), {}), undefined, file);
  for (const file of [multiline, 'a.ts', 'a.JS', '--test.js', '.a.js', './a.js', 'a b.js', 'a*.js', 'a.js\n']) {
    assert.equal(directNodeSpec(command(multiline, file), {}), undefined, file);
  }
});
