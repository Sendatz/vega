import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { parseNodeReports } from './node-reports.js';
import type { ParsedReports } from './report-decision.js';
import { workspaceFiles, type NamesFile } from './report-files.js';
import { splitReportLines } from './report-lines.js';
import { classifyTestExecution } from './test-evidence.js';

type Reporter = 'tap' | 'spec';

const REPORTERS: readonly Reporter[] = ['tap', 'spec'];
const IMPORTS = "import { describe, test } from 'node:test';\n";
const ANSI_NAME = 'label\x1b[31mred';

function parse(raw: string, namesFile: NamesFile = () => false): ParsedReports {
  const output = raw.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r\n?/g, '\n');
  return parseNodeReports(output, splitReportLines(raw), namesFile);
}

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

function single(format: 'tap' | 'node-spec', total: number, passed: number, skipped: number, positiveProof: boolean): ParsedReports {
  return {
    reports: [{ format, counts: { total, passed, failed: 0, skipped, cancelled: 0 }, positiveProof }],
    malformed: false,
  };
}

function formatOf(reporter: Reporter): 'tap' | 'node-spec' {
  return reporter === 'tap' ? 'tap' : 'node-spec';
}

function summary(marker: '#' | 'ℹ', counts: Readonly<Record<string, number>> = {}): readonly string[] {
  const values = { tests: 1, suites: 0, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0, ...counts };
  return Object.entries(values).map(([key, value]) => `${marker} ${key} ${value}`);
}

function tapReport(points: readonly string[], counts: Readonly<Record<string, number>> = {}): string {
  return ['TAP version 13', ...points, '1..1', ...summary('#', counts), ''].join('\n');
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

test('reads complete synthetic summaries', () => {
  assert.deepEqual(parse(tapReport(['ok 1 - adds'])), single('tap', 1, 1, 0, true));
  assert.deepEqual(parse(['✔ adds (1ms)', ...summary('ℹ')].join('\n')), single('node-spec', 1, 1, 0, true));
  assert.deepEqual(
    parse(tapReport(['not ok 1 - adds'], { pass: 0, fail: 1 })).reports.map((report) => report.counts.failed),
    [1],
  );
});

test('flags incomplete, contradictory and out of order summaries', () => {
  for (const marker of ['#', 'ℹ'] as const) {
    const lines = summary(marker);
    const replaced = (index: number, ...next: readonly string[]) => [...lines.slice(0, index), ...next, ...lines.slice(index + 1)];
    const broken: Readonly<Record<string, readonly string[]>> = {
      truncated: lines.slice(0, -1),
      contradictory: summary(marker, { pass: 2 }),
      missing: replaced(3),
      unreadable: replaced(2, `${marker} pass many`),
      unsafe: replaced(0, `${marker} tests 99999999999999999999`),
      restarted: [...lines.slice(0, 3), ...lines],
      repeatedSuites: replaced(1, `${marker} suites 0`, `${marker} suites 0`),
    };
    for (const [label, body] of Object.entries(broken)) {
      const printed = marker === '#' ? ['TAP version 13', 'ok 1 - adds', '1..1', ...body] : ['✔ adds (1ms)', ...body];
      assert.equal(parse(printed.join('\n')).malformed, true, `${marker} ${label}`);
    }
  }
});

test('reads TAP counts only inside a TAP frame', () => {
  const printed = ['ok 1 - adds', '1..1', ...summary('#')];
  assert.deepEqual(parse(printed.join('\n')), { reports: [], malformed: false });
  assert.deepEqual(parse(['TAP version 13', 'ok 1 - adds', ...summary('#')].join('\n')), { reports: [], malformed: false });
  assert.deepEqual(parse(['', '> demo@1.0.0 test', '> node --test', '', 'TAP version 13', ...printed].join('\n')), single('tap', 1, 1, 0, true));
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

test('each TAP failure or cancellation needs its own header and top-level plan', () => {
  const status = (stdout: string) => classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status;
  const spec = ['✔ adds (1ms)', ...summary('ℹ'), ''].join('\n');
  const pass = tapReport(['ok 1 - adds']);
  const point = 'TAP version 13\nnot ok 1 - broken\n';
  const counts = [...summary('#', { pass: 0, fail: 1 }), ''].join('\n');
  const failure = point + '1..1\n' + counts;
  const cancellation = tapReport([], { pass: 0, cancelled: 1 });
  for (const report of [failure, cancellation]) {
    assert.equal(status(spec + pass + report), 'failure');
    assert.equal(status(spec + report + pass), 'failure');
    assert.equal(status(spec + point + report), 'failure');
    assert.equal(status(spec + report + point), 'failure');
  }
  for (const partial of [
    point + counts,
    point + '    1..1\n' + counts,
    point + '1..1\nTAP version 13\n' + counts,
    point + '1..1\n# tests 1\nTAP version 13\n' + counts,
    point + '1..1\n' + counts.replace('# fail 1', '# fail 2'),
    point + '1..1\n' + counts.replace('# suites 0', '# suites 0\n# suites 0'),
  ]) {
    for (const other of [spec, pass]) {
      assert.equal(status(other + partial), 'unknown', partial);
      assert.equal(status(partial + other), 'unknown', partial);
    }
  }
  assert.equal(status(spec + '1..1\n' + counts), 'success');
  assert.equal(status(spec + '  TAP version 13\n1..1\n' + counts), 'success');
  assert.equal(status('TAP version 13\nok 1 - orphan\n' + tapReport([])), 'unknown');
  const plan = 'TAP version 13\n1..1\n';
  const unplanned = pass.replace('1..1\n', '');
  assert.equal(status(plan + unplanned), 'unknown');
  assert.equal(status(unplanned + plan), 'unknown');
});

test('an unfinished TAP failure blocks passing reports in either stream or order', () => {
  const point = 'TAP version 13\n# Subtest: broken\nnot ok 1 - broken\n';
  const banner = '\n> demo@1.0.0 test\n> node --test\n\n';
  const diagnostics = "  ---\n  type: 'test'\n  error: 'broken'\n  ...\n";
  const classify = (stdout: string, stderr = '') => classifyTestExecution({ exitCode: 0, stdout, stderr });
  const spec = ['✔ adds (1ms)', ...summary('ℹ'), ''].join('\n');
  for (const partial of [
    point,
    banner + point,
    (banner + point.replace('not ok', '\x1b[31mnot ok\x1b[39m') + diagnostics).replaceAll('\n', '\r\n'),
    point + diagnostics + '1..1\n',
    point + '1..1\n# tests',
    point + '1..1\n# tests 1\n# pass 0\n# fail 1\n',
    'TAP version 13\nnot ok 12 - literal \\# TODO',
    'TAP version 13\nnot ok - broken\n',
    'TAP version 13\nnot ok - broken\n1..1\n',
    'TAP version 13\nnot ok broken\n1..1\n',
    'TAP version 13\n1..1\nnot ok 1 broken\n',
    'TAP version 13\nnot ok\n1..1\n',
    'TAP version 13\nBail out! crash\n',
    'TAP version 13\r\n\x1b[31mBail out!\x1b[0m\r\nTAP version 13\r\n',
  ]) {
    assert.deepEqual(parse(partial), { reports: [], malformed: true }, partial);
    assert.deepEqual(classify(partial), { status: 'unknown' }, partial);
    for (const pass of [spec, tapReport(['ok 1 - adds']), 'Tests: 1 passed, 1 total\n']) {
      assert.deepEqual(classify(pass, partial), { status: 'unknown' }, partial);
      assert.deepEqual(classify(partial, pass), { status: 'unknown' }, partial);
      assert.deepEqual(classify(pass + partial), { status: 'unknown' }, partial);
      assert.deepEqual(classify(partial + pass), { status: 'unknown' }, partial);
      assert.deepEqual(classify('', pass + partial), { status: 'unknown' }, partial);
      assert.deepEqual(classify('', partial + pass), { status: 'unknown' }, partial);
    }
  }
});

test('TAP failure plans count unnumbered points without proving a pass', () => {
  const classify = (stdout: string, stderr = '') => classifyTestExecution({ exitCode: 0, stdout, stderr });
  const interrupted = 'TAP version 13\nBail out! crash\n';
  const counts = summary('#', { tests: 2, fail: 1 });
  for (const points of [['ok - adds', 'not ok 2 - broken'], ['ok 1 - adds', 'not ok broken']]) {
    const failure = ['TAP version 13', ...points, '1..2', ...counts, ''].join('\n');
    assert.equal(classify(failure, interrupted).status, 'failure');
    assert.equal(classify(interrupted + failure).status, 'failure');
    assert.deepEqual(classify(failure.replace('1..2', '1..1')), { status: 'unknown' });
  }
  assert.equal(classify(tapReport(['ok - adds'])).status, 'unknown');
  assert.deepEqual(classify(tapReport(['not ok - broken'])), { status: 'unknown' });
});

test('TAP interruptions require their own header and ignore directives, nested points and logs', () => {
  const pass = tapReport(['ok 1 - adds']);
  for (const other of [
    'Bail out! log',
    'not ok - log',
    'TAP version 14\nBail out! log',
    'TAP version 13\nTAP version 14\nBail out! log',
    'TAP version 13\n    Bail out! nested\n    not ok - nested\n1..1',
    'TAP version 13\n# Bail out! log\n# not ok - log',
    'TAP version 13\nnot ok - later # TODO reason\nnot ok omitted #skip\n1..2',
    'TAP version 13\nnot ok\nTAP version 13\n1..1',
    'TAP version 13\n1..1\nTAP version 13\nnot ok 1',
  ]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout: pass + other, stderr: '' }).status, 'success', other);
  }
});

test('only a named top-level TAP failure without a directive blocks a passing report', () => {
  const pass = tapReport(['ok 1 - adds']);
  for (const other of [
    'not ok 1 - log',
    '# Subtest: log\nnot ok 1 - log',
    'TAP version 14\nnot ok 1 - log',
    'TAP version 13\n    not ok 1 - nested',
    'TAP version 13\n# not ok 1 - log',
    'TAP version 13\nnot ok 1',
    'TAP version 13\nnot ok 1 - ',
    'TAP version 13\nnot ok x - broken',
    'TAP version 13\nnot ok 1 - later # TODO reason',
    'TAP version 13\nnot ok 1 - omitted #skip',
  ]) {
    assert.deepEqual(parse(other), { reports: [], malformed: false }, other);
    assert.deepEqual(parse(pass + other), single('tap', 1, 1, 0, true), other);
  }
});

test('completed TAP failures remain decisive and genuine passes beside TODO still count', () => {
  const failure = tapReport(['not ok 1 - broken'], { pass: 0, fail: 1 });
  const partial = 'TAP version 13\nnot ok 1 - interrupted\n';
  const mixed = ['TAP version 13', 'ok 1 - adds', 'not ok 2 - later # TODO', '1..2',
    ...summary('#', { tests: 2, todo: 1 }), ''].join('\n');
  assert.deepEqual(parse(mixed), single('tap', 2, 1, 1, true));
  assert.deepEqual(parse(failure + mixed), {
    reports: [
      { format: 'tap', counts: { total: 1, passed: 0, failed: 1, skipped: 0, cancelled: 0 }, positiveProof: false },
      ...single('tap', 2, 1, 1, true).reports,
    ],
    malformed: false,
  });
  for (const stdout of [failure + partial, partial + failure, mixed + failure]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'failure');
  }
});

test('keeps repeated summaries in order, TAP first, each with its own proof', () => {
  const printed = tapReport(['ok 1 - adds']) + ['✔ adds (1ms)', ...summary('ℹ'), ...summary('ℹ', { tests: 2, pass: 2 })].join('\n');
  assert.deepEqual(parse(printed), {
    reports: [
      ...single('tap', 1, 1, 0, true).reports,
      ...single('node-spec', 1, 1, 0, true).reports,
      ...single('node-spec', 2, 2, 0, false).reports,
    ],
    malformed: false,
  });
});

test('treats a raw TAP name that names a file as a load only at the top level', () => {
  const namesFile: NamesFile = (name) => name === ANSI_NAME;
  assert.deepEqual(parse(tapReport([`ok 1 - ${ANSI_NAME}`]), namesFile), single('tap', 1, 1, 0, false));
  assert.deepEqual(parse(tapReport([`ok 1 - ${ANSI_NAME}`])), single('tap', 1, 1, 0, true));
  assert.deepEqual(parse(tapReport([`    ok 1 - ${ANSI_NAME}`, 'ok 1 - parent']), namesFile), single('tap', 1, 1, 0, true));
});
