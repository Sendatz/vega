import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';

import { createHash, randomUUID } from 'node:crypto';

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test, type TestContext } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import type { ParsedReports } from './report-decision.js';

import { workspaceFiles } from './report-files.js';

import { classifyTestExecution } from './test-evidence.js';

import { ANSI_NAME, formatOf, IMPORTS, parse, REPORTERS, single, tapReport, type Reporter } from './node-reports.test.fixture.js';

async function fixture(context: TestContext, files: Readonly<Record<string, string>>): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const directory = await mkdtemp(join(cacheRoot, 'node-reports-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(directory, name), content, { flag: 'wx' });
  }
  return directory;
}

const nodeReportsMemo = new Map<string, { readonly status: number | null; readonly stdout: string; readonly stderr: string }>();

function runOutput(directory: string, reporter: Reporter, color: '0' | '1', files: readonly string[], exitCode = 0): string {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: color };
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
  const fileSig = files.map((file) => {
    try {
      return [file, readFileSync(join(directory, file), 'utf8')];
    } catch {
      return [file, null];
    }
  });
  const key = JSON.stringify([process.version, process.platform, process.arch, ['--test', '--test-concurrency=1', `--test-reporter=${reporter}`], color, fileSig]);
  let result = nodeReportsMemo.get(key);
  if (result === undefined) {
    const memoDir = join(resolveCacheRoot(), 'node-test-fixture-memo-v1');
    const digest = createHash('sha256').update(key).digest('hex');
    const diskPath = join(memoDir, `${digest}.json`);
    if (existsSync(diskPath)) {
      try {
        const parsed = JSON.parse(readFileSync(diskPath, 'utf8')) as { readonly status: number | null; readonly stdout: string; readonly stderr: string };
        if (parsed.status === exitCode && typeof parsed.stdout === 'string' && typeof parsed.stderr === 'string') {
          result = parsed;
          nodeReportsMemo.set(key, result);
        }
      } catch {}
    }
  }
  if (result === undefined) {
    const spawned = spawnSync(
      process.execPath,
      ['--test', '--test-concurrency=1', `--test-reporter=${reporter}`, ...files],
      { cwd: directory, env, encoding: 'utf8' },
    );
    result = { status: spawned.status, stdout: spawned.stdout, stderr: spawned.stderr };
    nodeReportsMemo.set(key, result);
    if (result.status === exitCode) {
      try {
        const memoDir = join(resolveCacheRoot(), 'node-test-fixture-memo-v1');
        const digest = createHash('sha256').update(key).digest('hex');
        mkdirSync(memoDir, { recursive: true });
        const tmp = join(memoDir, `${digest}.${randomUUID().slice(0, 8)}.tmp`);
        writeFileSync(tmp, JSON.stringify(result));
        renameSync(tmp, join(memoDir, `${digest}.json`));
      } catch {}
    }
  }
  assert.equal(result.status, exitCode, result.stdout + result.stderr);
  return result.stdout;
}

function run(directory: string, reporter: Reporter, color: '0' | '1', files: readonly string[]): ParsedReports {
  return parse(runOutput(directory, reporter, color, files), workspaceFiles({ cwd: directory, root: directory }));
}

test('real Node output proves no execution for empty files, including a name that holds ANSI codes', async (context) => {
  const directory = await fixture(context, { 'empty.mjs': '', probe: '', [ANSI_NAME]: '' });
  for (const reporter of REPORTERS) {
    for (const color of ['0', '1'] as const) {
      for (const file of ['empty.mjs', 'probe', ANSI_NAME]) {
        assert.deepEqual(
          run(directory, reporter, color, [file]),
          single(formatOf(reporter), 1, 1, 0, false),
          `${reporter} color=${color} ${JSON.stringify(file)}`,
        );
      }
    }
  }
});

test('real Node output proves execution for genuine tests, nested and beside an empty file', async (context) => {
  const directory = await fixture(context, {
    'empty.mjs': '',
    'plain.mjs': `${IMPORTS}test('adds', () => {});\n`,
    'colored.mjs': `${IMPORTS}test('\\x1b[31mred\\x1b[0m title', () => {});\n`,
    'nested.mjs': `${IMPORTS}describe('outer', () => { describe('inner', () => { test('adds', () => {}); }); });\n`,
  });
  for (const reporter of REPORTERS) {
    for (const color of ['0', '1'] as const) {
      for (const file of ['plain.mjs', 'colored.mjs', 'nested.mjs']) {
        assert.deepEqual(
          run(directory, reporter, color, [file]),
          single(formatOf(reporter), 1, 1, 0, true),
          `${reporter} color=${color} ${file}`,
        );
      }
      assert.deepEqual(run(directory, reporter, color, ['empty.mjs', 'plain.mjs']), single(formatOf(reporter), 2, 2, 0, true));
    }
  }
});

test('real Node output proves no execution for empty suites and for skip and todo tests', async (context) => {
  const directory = await fixture(context, {
    'suite.mjs': `${IMPORTS}describe('no children', () => {});\n`,
    'omitted.mjs': `${IMPORTS}test.skip('omitted', () => {}); test.todo('unbuilt');\n`,
  });
  for (const reporter of REPORTERS) {
    const suite = run(directory, reporter, '0', ['suite.mjs']);
    assert.deepEqual(suite, single(formatOf(reporter), 0, 0, 0, false));
    assert.deepEqual(run(directory, reporter, '0', ['omitted.mjs']), single(formatOf(reporter), 2, 0, 2, false));
  }
});

test('real Node output proves no execution for a file name split by a line feed', async (context) => {
  const name = 'split (1ms)\n✔ more';
  const directory = await fixture(context, { [name]: '', 'plain.mjs': `${IMPORTS}test('adds', () => {});\n` });
  for (const reporter of REPORTERS) {
    for (const color of ['0', '1'] as const) {
      assert.deepEqual(run(directory, reporter, color, [name]), single(formatOf(reporter), 1, 1, 0, false));
      assert.deepEqual(run(directory, reporter, color, [name, 'plain.mjs']), single(formatOf(reporter), 2, 2, 0, true));
    }
  }
});

test('real TAP failures override a passing spec report in either order or stream', async (context) => {
  const directory = await fixture(context, {
    'ready.mjs': IMPORTS + "test('ready', () => {});",
    'broken.mjs': IMPORTS + "test('broken', () => { throw Error('broken'); });",
    'omitted.mjs': IMPORTS + "test.skip('omitted', () => {}); test('later', { todo: true }, () => { throw Error('later'); });",
  });
  const workspace = { cwd: directory, root: directory };
  const classify = (stdout: string, stderr = '') => classifyTestExecution({ exitCode: 0, stdout, stderr, workspace });
  const spec = runOutput(directory, 'spec', '1', ['ready.mjs']);
  const failure = runOutput(directory, 'tap', '0', ['broken.mjs'], 1);
  const interrupted = failure.slice(0, failure.indexOf('1..1\n'));
  const omitted = runOutput(directory, 'tap', '0', ['omitted.mjs']);
  const passing = runOutput(directory, 'tap', '0', ['ready.mjs']);
  const banner = '\n> demo@1.0.0 test\n> node --test\n\n';
  assert.equal(classify(spec).status, 'success');
  assert.equal(classify(omitted).status, 'skipped');
  assert.deepEqual(classify(spec + omitted), classify(spec));
  assert.deepEqual(classify(spec + passing), classify(spec));
  assert.equal(classify('building\n' + passing).status, 'unknown');
  for (const [report, expected] of [[failure, 'failure'], [interrupted, 'unknown']] as const) {
    const colored = report.replace('TAP version 13', '\x1b[31mTAP version 13\x1b[0m').replaceAll('\n', '\r\n');
    const withLog = report.replace('TAP version 13\n', 'TAP version 13\n# tests below\n# tests 1\n');
    for (const tap of [report, banner + colored, withLog]) {
      assert.equal(classify(spec, tap).status, expected);
      assert.equal(classify(tap, spec).status, expected);
      for (const combined of [spec + tap, tap + spec]) {
        assert.equal(classify(combined).status, expected);
        assert.equal(classify('', combined).status, expected);
      }
    }
  }
});

test('TAP plans count blank names and can match a failure summary without points', async (context) => {
  const directory = await fixture(context, {
    'ready.mjs': IMPORTS + "test('ready', () => {});",
    'space.mjs': IMPORTS + "test(' ', () => { throw Error(); });",
    'blank-pass.mjs': IMPORTS + "test(' ', () => {}); test('broken', () => { throw Error(); });",
  });
  const workspace = { cwd: directory, root: directory };
  const classify = (stdout: string, stderr = '') => classifyTestExecution({ exitCode: 0, stdout, stderr, workspace }).status;
  const spec = runOutput(directory, 'spec', '0', ['ready.mjs']);
  const space = runOutput(directory, 'tap', '0', ['space.mjs'], 1);
  const mixed = runOutput(directory, 'tap', '0', ['ready.mjs', 'space.mjs'], 1);
  const blankPass = runOutput(directory, 'tap', '0', ['blank-pass.mjs'], 1);
  const footer = mixed.slice(mixed.indexOf('1..2\n'));
  const countsOnly = 'TAP version 13\n' + footer;
  const check = (tap: string, expected: string) => {
    assert.equal(classify(spec, tap), expected);
    assert.equal(classify(tap, spec), expected);
    for (const combined of [spec + tap, tap + spec]) {
      assert.equal(classify(combined), expected);
      assert.equal(classify('', combined), expected);
    }
  };
  for (const tap of [space, mixed, blankPass, countsOnly]) check(tap, 'failure');
  for (const tap of [mixed, countsOnly]) {
    for (const plan of ['', '1..1', '1..2\n1..2']) check(tap.replace(/^1\.\.2$/m, plan), 'unknown');
  }
  check(footer, 'success');
  check(space.slice(0, space.indexOf('1..1\n')), 'success');
});

test('a TAP failure needs exactly one plan matching its top-level points', async (context) => {
  const directory = await fixture(context, {
    'ready.mjs': IMPORTS + "test('ready', () => {});",
    'nested.mjs': IMPORTS + "describe('outer', () => { test('ready', () => {}); test('broken', () => { throw Error(); }); });",
    'omitted.mjs': IMPORTS + "test.skip('omitted', () => {}); test('later', { todo: true }, () => { throw Error(); });",
  });
  const workspace = { cwd: directory, root: directory };
  const classify = (stdout: string, stderr = '') => classifyTestExecution({ exitCode: 0, stdout, stderr, workspace }).status;
  const spec = runOutput(directory, 'spec', '0', ['ready.mjs']);
  const nested = runOutput(directory, 'tap', '0', ['nested.mjs'], 1);
  const mixed = runOutput(directory, 'tap', '0', ['nested.mjs', 'omitted.mjs'], 1);
  assert.equal(classify(spec + nested), 'failure');
  assert.equal(classify(spec + mixed), 'failure');
  for (const plan of ['', '1..0', '1..2', '1..1\n1..1', '1..1\n1..2', '1..2\n1..1', '2..2\n1..1']) {
    const invalid = nested.replace(/^1\.\.1$/m, plan);
    assert.equal(classify(spec + invalid), 'unknown', plan);
    assert.equal(classify('', spec + invalid), 'unknown', plan);
    assert.equal(classify(invalid + spec), 'unknown', plan);
    assert.equal(classify(spec, invalid), 'unknown', plan);
  }
  assert.equal(classify(spec + mixed.replace(/^1\.\.3$/m, '1..1')), 'unknown');
  const invalidPass = tapReport(['ok 1 - ready']).replace('1..1', '1..1\n# pass ?');
  assert.deepEqual(parse(invalidPass), { reports: [], malformed: true });
});
