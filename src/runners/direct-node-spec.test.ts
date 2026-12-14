import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { directNodeSpec } from './direct-node-spec.js';

const multiline = 'batch (12ms)\nlast (7ms)\n✔ batch (12ms)\nlast';
const script = 'check.cjs';
const prefix = `'${process.execPath}' '--test' '--test-reporter=spec'`;

function command(first = multiline, second = script): string {
  return `${prefix} '${first}' '${second}'`;
}

test('runs both literal Node spec inputs in either argv order', async (context) => {
  if (process.platform === 'win32' || process.execPath.includes("'")) {
    assert.equal(directNodeSpec(command(), {}), undefined);
    return;
  }
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const cwd = await mkdtemp(join(cacheRoot, 'direct-node-spec-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, multiline), "require('node:test')('loaded multiline', () => {});");
  await writeFile(join(cwd, script), "require('node:test')('loaded script', () => {});");
  const env = { TMPDIR: cwd };
  for (const [first, second] of [[multiline, script], [script, multiline]] as const) {
    const launch = directNodeSpec(command(first, second), env);
    assert.ok(launch);
    assert.deepEqual(launch, { executable: process.execPath, args: ['--test', '--test-reporter=spec', first, second] });
    const stdout = execFileSync(launch.executable, launch.args, { cwd, env, encoding: 'utf8' });
    assert.match(stdout, /loaded multiline/);
    assert.match(stdout, /loaded script/);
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
