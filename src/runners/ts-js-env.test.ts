import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { delimiter, dirname, join } from 'node:path';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { TestRunOptions } from '../types.js';
import { runTsJsTest } from './ts-js.js';

const runFile = promisify(execFile);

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

test('Windows package manager lookup accepts case-insensitive supplied environment keys', async (t) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const directory = mkdtempSync(join(cacheRoot, 'svega-tsjs-windows-env-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, 'repo');
  const bin = join(directory, 'bin');
  const workCache = join(directory, 'runner-cache');
  const missingBin = join(directory, 'missing-bin');
  const missingCommandShell = join(directory, 'missing-command-shell');
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module","scripts":{"test":"pass"}}\n');
  writeFileSync(join(bin, 'pnpm.cmd'), 'Windows package manager fixture\n');
  writeFileSync(join(bin, 'pnpm.exe'), 'Windows package manager fixture\n');
  const commandShell = join(directory, 'command-shell');
  writeFileSync(commandShell, '#!/bin/sh\nprintf "windows-launcher-selected\\n%s\\n" "$SVEGA_PACKAGE_MANAGER_ARG_0"\n');
  chmodSync(commandShell, 0o755);
  const environment = Object.freeze({
    pAtH: bin,
    pAtHeXt: '.CMD',
    COMSPEC: commandShell,
  });
  const runnerModule = join(dirname(fileURLToPath(import.meta.url)), 'ts-js.js');
  const scenario = `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import vm from 'node:vm';
    import { pathToFileURL } from 'node:url';

    const [runnerPath, root, workCache, bin, commandShell, directory, missingBin, missingCommandShell] = process.argv.slice(1);
    if ([runnerPath, root, workCache, bin, commandShell, directory, missingBin, missingCommandShell].some((value) => value === undefined)) {
      throw new Error('Missing Windows lookup fixture arguments.');
    }
    const hostPlatform = process.platform;
    let observerFailure;
    const observer = setInterval(() => {
      if (process.platform !== hostPlatform) observerFailure = new Error('The host platform changed during the isolated import.');
    }, 0);
    try {
      const context = vm.createContext({
        Error,
        performance,
        process: { ...process, execPath: process.execPath, env: { ...process.env }, platform: 'win32' },
      });
      const imports = new Map();
      const linker = async (specifier, referencingModule) => {
        const moduleUrl = specifier.startsWith('.')
          ? new URL(specifier, referencingModule.identifier).href
          : specifier;
        let imported = imports.get(moduleUrl);
        if (imported === undefined) {
          const namespace = await import(moduleUrl);
          const exports = { ...namespace };
          if (specifier === 'node:path') exports.delimiter = ';';
          imported = new vm.SyntheticModule(Object.keys(exports), function () {
            for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
          }, { context, identifier: moduleUrl });
          imports.set(moduleUrl, imported);
        }
        return imported;
      };
      const identifier = pathToFileURL(runnerPath).href;
      const source = await readFile(runnerPath, 'utf8');
      const runner = new vm.SourceTextModule(source, {
        context,
        identifier,
        initializeImportMeta(meta) { meta.url = identifier; },
      });
      await runner.link(linker);
      await runner.evaluate();
      const runTsJsTest = runner.namespace.runTsJsTest;
      if (typeof runTsJsTest !== 'function') throw new Error('Runner export was not loaded.');
      const options = { worktreeRoot: root, cacheRoot: workCache, mode: 'unit', packageManager: 'pnpm' };
      const result = await runTsJsTest(options, Object.freeze({ pAtH: bin, pAtHeXt: '.CMD', COMSPEC: commandShell }));
      assert.equal(result.status, 'pass', result.tool + ' ' + result.command + '\\n' + result.stderr);
      assert.match(result.stdout, /windows-launcher-selected/);
      assert.match(result.stdout, /pnpm\\.cmd/);
      const precedenceResult = await runTsJsTest(options, Object.freeze({
        pAtH: missingBin,
        PATH: bin,
        pAtHeXt: '.EXE;.CMD',
        PATHEXT: '.CMD',
        COMSPEC: missingCommandShell,
        ComSpec: commandShell,
      }));
      assert.equal(precedenceResult.status, 'pass', precedenceResult.tool + ' ' + precedenceResult.command + '\\n' + precedenceResult.stderr);
      assert.match(precedenceResult.stdout, /pnpm\\.cmd/);
      if (observerFailure !== undefined) throw observerFailure;
      process.stdout.write('Windows lookup assertions passed.\\n');
    } finally {
      clearInterval(observer);
    }
  `;
  const hostPlatform = process.platform;
  let observerSamples = 0;
  const observer = setInterval(() => {
    observerSamples += 1;
    assert.equal(process.platform, hostPlatform);
  }, 0);
  try {
    const result = await runFile(process.execPath, [
      '--experimental-vm-modules', '--input-type=module', '-e', scenario,
      runnerModule, root, workCache, bin, commandShell, directory, missingBin, missingCommandShell,
    ], { cwd: process.cwd() });
    assert.ok(observerSamples > 0);
    assert.match(result.stdout, /Windows lookup assertions passed/);
  } finally {
    clearInterval(observer);
  }
  assert.deepEqual({ ...environment }, { pAtH: bin, pAtHeXt: '.CMD', COMSPEC: commandShell });
});
