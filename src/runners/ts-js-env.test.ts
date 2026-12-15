import assert from 'node:assert/strict';
import { delimiter, dirname, join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { TestRunOptions } from '../types.js';
import { runTsJsTest } from './ts-js.js';

test('test children use each operation environment without mutating either input', async (t) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const directory = mkdtempSync(join(cacheRoot, 'svega-tsjs-env-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const nodeBin = dirname(process.execPath);
  const originalAmbient = { ...process.env };
  const callers = ['first', 'second'].map((name) => {
    const root = join(directory, name);
    const worktreeRoot = join(root, 'repo');
    const home = join(root, 'home');
    const svegaCache = join(root, 'svega-cache');
    const cache = join(root, 'runner-cache');
    mkdirSync(worktreeRoot, { recursive: true });
    writeFileSync(join(worktreeRoot, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(worktreeRoot, 'env.test.mjs'), `import assert from 'node:assert/strict';
import test from 'node:test';

test('receives operation environment and runs assertions', () => {
  assert.equal(process.env.HOME, ${JSON.stringify(home)});
  assert.equal(process.env.SVEGA_CACHE_DIR, ${JSON.stringify(svegaCache)});
  assert.ok(process.env.PATH?.split(${JSON.stringify(delimiter)}).includes(${JSON.stringify(nodeBin)}));
  assert.equal(process.env.TMPDIR, process.env.TMP);
  assert.equal(process.env.TMP, process.env.TEMP);
  assert.equal(process.env.XDG_CACHE_HOME, process.env.npm_config_cache);
  assert.equal(process.env.npm_config_cache, process.env.YARN_CACHE_FOLDER);
  assert.equal(process.env.YARN_CACHE_FOLDER, process.env.BUN_INSTALL_CACHE_DIR);
  assert.equal(2 + 2, 4);
});
`);
    const environment = Object.freeze({
      ...process.env,
      HOME: home,
      SVEGA_CACHE_DIR: svegaCache,
      PATH: `${nodeBin}${delimiter}svega-test-path`,
    });
    const options: TestRunOptions = { worktreeRoot, cacheRoot: cache, mode: 'unit', file: 'env.test.mjs' };
    return { environment, options };
  });
  const firstCaller = callers[0];
  const secondCaller = callers[1];
  if (firstCaller === undefined || secondCaller === undefined) throw new Error('Expected two test callers.');
  const controlRoot = join(directory, 'control', 'repo');
  mkdirSync(controlRoot, { recursive: true });
  writeFileSync(join(controlRoot, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(controlRoot, 'env.test.mjs'), "import assert from 'node:assert/strict'; import test from 'node:test'; test('runs control assertion', () => { assert.equal(2 + 2, 4); });\n");
  const [first, second, control] = await Promise.all([
    runTsJsTest(firstCaller.options, firstCaller.environment),
    runTsJsTest(secondCaller.options, secondCaller.environment),
    runTsJsTest({
      worktreeRoot: controlRoot,
      cacheRoot: join(directory, 'control', 'runner-cache'),
      mode: 'unit',
      file: 'env.test.mjs',
    }),
  ]);
  assert.equal(first.status, 'pass', `${first.stdout}\n${first.stderr}`);
  assert.equal(second.status, 'pass', `${second.stdout}\n${second.stderr}`);
  assert.equal(control.status, 'pass', control.stderr);
  assert.equal(first.execution?.total, 1);
  assert.equal(first.execution?.passed, 1);
  assert.equal(second.execution?.total, 1);
  assert.equal(second.execution?.passed, 1);
  assert.equal(control.execution?.total, 1);
  assert.equal(control.execution?.passed, 1);
  assert.deepEqual({ ...process.env }, originalAmbient);
  assert.deepEqual({ ...firstCaller.environment }, {
    ...originalAmbient,
    HOME: join(directory, 'first', 'home'), SVEGA_CACHE_DIR: join(directory, 'first', 'svega-cache'),
    PATH: `${nodeBin}${delimiter}svega-test-path`,
  });
  assert.deepEqual({ ...secondCaller.environment }, {
    ...originalAmbient,
    HOME: join(directory, 'second', 'home'), SVEGA_CACHE_DIR: join(directory, 'second', 'svega-cache'),
    PATH: `${nodeBin}${delimiter}svega-test-path`,
  });
});
