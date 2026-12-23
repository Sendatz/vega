import assert from 'node:assert/strict';

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';

import { createRequire } from 'node:module';

import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';

import test from 'node:test';

import { Script } from 'node:vm';

import type { GenericCommandExecutor } from './generic.js';

import { runTsJsTest } from './ts-js.js';

import { fixture } from './ts-js-test-execution.test.fixture.js';

const localRequire = createRequire(import.meta.url);

function discoverNodeTests(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.test\.[cm]?js$/i.test(entry.name)) found.push(full);
    }
  };
  walk(root);
  return found.sort();
}

const inProcessTsJsExecutor: GenericCommandExecutor = async (command, args, options) => {
  if (!command.includes('/') && !command.includes('\\')) {
    const found = (options.env.PATH ?? '').split(delimiter).some((dir) =>
      dir !== '' && statSync(join(dir, command), { throwIfNoEntry: false })?.isFile() === true);
    if (!found) {
      return { exitCode: 127, stdout: '', stderr: `spawn ${command} ENOENT` };
    }
  }
  const nonFlagArgs = args.filter((arg) => !arg.startsWith('-'));
  if (!args.includes('--test')) {
    const scriptFile = nonFlagArgs[0];
    assert.ok(scriptFile !== undefined);
    let stdout = '';
    const fakeProcess = {
      exitCode: 0,
      stdout: {
        write: (chunk: string | Uint8Array) => {
          stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          return true;
        },
      },
    };
    const fn = new Script(`(function(process) {\n${readFileSync(scriptFile, 'utf8')}\n})`, { filename: scriptFile }).runInThisContext() as (
      proc: unknown,
    ) => void;
    fn(fakeProcess);
    return { exitCode: fakeProcess.exitCode, stdout, stderr: '' };
  }
  const targets = nonFlagArgs.length > 0
    ? nonFlagArgs.map((f) => (isAbsolute(f) ? f : resolve(options.cwd, f)))
    : discoverNodeTests(options.cwd);
  const cases: { readonly name: string; readonly fn: () => unknown }[] = [];
  for (const file of targets) {
    const beforeCount = cases.length;
    const raw = readFileSync(file, 'utf8').replace(
      /^\s*import\s+test\s+from\s+['"]node:test['"]\s*;?/gm,
      "const test = require('node:test');",
    );
    const testStub = (name: string, fn?: () => unknown) => {
      cases.push({ name: String(name), fn: fn ?? (() => undefined) });
    };
    const req = (spec: string): unknown => (spec === 'node:test' ? testStub : localRequire(spec));
    const fn = new Script(`(function(require) {\n${raw}\n})`, { filename: file }).runInThisContext() as (
      r: (s: string) => unknown,
    ) => void;
    fn(req);
    if (cases.length === beforeCount) {
      cases.push({ name: relative(options.cwd, file), fn: () => undefined });
    }
  }
  const lines = ['TAP version 13'];
  let passed = 0;
  let failed = 0;
  for (let i = 0; i < cases.length; i++) {
    const entry = cases[i];
    if (entry === undefined) continue;
    lines.push(`# Subtest: ${entry.name}`);
    try {
      await entry.fn();
      passed += 1;
      lines.push(`ok ${i + 1} - ${entry.name}`, '  ---', '  duration_ms: 0.1', "  type: 'test'", '  ...');
    } catch (error) {
      failed += 1;
      const msg = error instanceof Error ? error.message : String(error);
      lines.push(`not ok ${i + 1} - ${entry.name}`, '  ---', '  duration_ms: 0.1', "  type: 'test'", `  error: ${JSON.stringify(msg)}`, '  ...');
    }
  }
  lines.push(
    `1..${cases.length}`,
    `# tests ${cases.length}`,
    '# suites 0',
    `# pass ${passed}`,
    `# fail ${failed}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 0.1',
  );
  return { exitCode: failed > 0 ? 1 : 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
};

test('J1 a passing node --test run is success with its counts', async (t) => {
  const paths = await fixture(t, { 'ok.test.mjs': "import test from 'node:test'; test('adds', () => {});\n" });
  const result = await runTsJsTest({ ...paths, mode: 'unit' }, undefined, undefined, inProcessTsJsExecutor);
  assert.equal(result.tool, 'node-test');
  assert.equal(result.status, 'pass', result.stderr);
  assert.equal(result.execution?.status, 'success');
  assert.equal(result.execution?.total, 1);
  assert.equal(result.execution?.passed, 1);
});

test('J2 a failing node --test run is failure', async (t) => {
  const paths = await fixture(t, { 'bad.test.mjs': "import test from 'node:test'; test('breaks', () => { throw new Error('no'); });\n" });
  const result = await runTsJsTest({ ...paths, mode: 'unit' }, undefined, undefined, inProcessTsJsExecutor);
  assert.equal(result.status, 'fail');
  assert.equal(result.execution?.status, 'failure');
});

test('J3 an empty extensionless file selected with --file is unknown', async (t) => {
  const paths = await fixture(t, { 'checks/load': '' });
  const result = await runTsJsTest({ ...paths, mode: 'unit', file: 'checks/load' }, undefined, undefined, inProcessTsJsExecutor);
  assert.equal(result.status, 'pass', result.stderr);
  assert.deepEqual(result.execution, { status: 'unknown', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });
});

const PASSING_TAP = 'TAP version 13\n# Subtest: adds\nok 1 - adds\n  ---\n  duration_ms: 0.5\n  ...\n1..1\n# tests 1\n# suites 0\n'
  + '# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.5\n';

function runnerStub(worktreeRoot: string, body: string): void {
  mkdirSync(join(worktreeRoot, 'node_modules', 'jest', 'bin'), { recursive: true });
  writeFileSync(join(worktreeRoot, 'node_modules', 'jest', 'package.json'), '{"name":"jest","version":"0.0.0"}\n');
  writeFileSync(join(worktreeRoot, 'node_modules', 'jest', 'bin', 'jest.js'), body);
}

async function withPath<T>(path: string, run: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = path;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
}

test('J5 a test runner that cannot be launched is not-run, not a test failure', async (t) => {
  const paths = await fixture(t, {});
  writeFileSync(join(paths.worktreeRoot, 'package.json'), '{"type":"module","scripts":{"test":"node --test"}}\n');
  const emptyBin = join(paths.worktreeRoot, '..', 'empty-bin');
  mkdirSync(emptyBin);
  const result = await withPath(emptyBin, () => runTsJsTest({ ...paths, mode: 'unit', packageManager: 'npm' }, undefined, undefined, inProcessTsJsExecutor));
  assert.equal(result.tool, 'generic-test');
  assert.equal(result.status, 'error');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.execution, { status: 'not-run' });
});

test('J6 a launched runner that reports a pass but exits non-zero is failure', async (t) => {
  const paths = await fixture(t, {});
  runnerStub(paths.worktreeRoot, `process.stdout.write(${JSON.stringify(PASSING_TAP)}); process.exitCode = 3;\n`);
  const result = await runTsJsTest({ ...paths, mode: 'unit' }, undefined, undefined, inProcessTsJsExecutor);
  assert.equal(result.tool, 'jest');
  assert.equal(result.status, 'fail');
  assert.equal(result.exitCode, 3);
  assert.deepEqual(result.execution, { status: 'failure', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 });
});

test('J7 a launched runner that prints nothing and exits 1 is failure, not not-run', async (t) => {
  const paths = await fixture(t, {});
  runnerStub(paths.worktreeRoot, 'process.exitCode = 1;\n');
  const result = await runTsJsTest({ ...paths, mode: 'unit' }, undefined, undefined, inProcessTsJsExecutor);
  assert.equal(result.tool, 'jest');
  assert.equal(result.status, 'fail');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.execution, { status: 'failure' });
});

test('an explicit TypeScript test file runs alone beside a failing discovery decoy', async (t) => {
  const paths = await fixture(t, {
    'checks/real.cjs': "require('node:test')('selected test passes', () => require('node:assert/strict').equal(1 + 1, 2));\n",
    'checks/load': '',
    'checks/decoy.test.cjs': "require('node:test')('discovery decoy fails', () => { throw new Error('decoy'); });\n",
  });
  const selected = await runTsJsTest({ ...paths, mode: 'unit', file: 'checks/real.cjs' }, undefined, undefined, inProcessTsJsExecutor);
  assert.equal(selected.status, 'pass', selected.stderr);
  assert.equal(selected.execution?.status, 'success');
  assert.equal(selected.execution?.total, 1);
  assert.equal(selected.execution?.passed, 1);

  const loadOnly = await runTsJsTest({ ...paths, mode: 'unit', file: 'checks/load' }, undefined, undefined, inProcessTsJsExecutor);
  assert.equal(loadOnly.execution?.status, 'unknown');

  const discovered = await runTsJsTest({ ...paths, mode: 'unit' }, undefined, undefined, inProcessTsJsExecutor);
  assert.equal(discovered.status, 'fail');
  assert.equal(discovered.execution?.status, 'failure');
});
