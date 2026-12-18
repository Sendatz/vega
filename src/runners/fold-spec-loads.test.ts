import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { specPassingPoint } from './report-points.js';
import { crossingBudget, foldSplitFileLoads, foldSplitLabels, spendCrossing } from './fold-spec-loads.js';
import type { NamesFile } from './report-files.js';
import { splitReportLines } from './report-lines.js';
import { summarizedPoints } from './spec-shape.js';
import { classifyTestExecution } from './test-evidence.js';

function summary(tests: number, suites = 0): readonly string[] {
  return [
    `ℹ tests ${tests}`,
    `ℹ suites ${suites}`,
    `ℹ pass ${tests}`,
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
  ];
}

function knownFiles(...names: readonly string[]): NamesFile {
  const known = new Set(names);
  return (name) => known.has(name);
}

function fold(printed: readonly string[], namesFile: NamesFile) {
  const output = printed.join('\n');
  const lines = Object.freeze(output.replace(/\x1b\[[0-9;]*m/g, '').split('\n'));
  const folded = foldSplitFileLoads(lines, splitReportLines(output), namesFile);
  const end = folded.lines.length - 1;
  return { ...folded, input: lines, limitAtEnd: folded.loadLimits[end] };
}

function blanked(lines: readonly string[], ...spans: readonly (readonly [number, number])[]): readonly string[] {
  return lines.map((line, index) => (spans.some(([from, to]) => index >= from && index <= to) ? '' : line));
}

function splitLoads(count: number) {
  const names = Array.from({ length: count }, (_, index) => `load${index} (1ms)\n✔ end${index}`);
  return { names, printed: names.flatMap((name) => `✔ ${name} (9ms)`.split('\n')) };
}

test('blanks names split by line feeds even when they hold count and pass lookalikes', () => {
  const names = ['measure (14ms)\nℹ tests 1\nℹ pass 1\nend', 'load (1ms)\n✔ second', 'tail\n'];
  const printed = [...names.flatMap((name) => `✔ ${name} (9ms)`.split('\n')), ...summary(3)];
  const result = fold(printed, knownFiles(...names));
  assert.deepEqual(result.lines, blanked(result.input, [0, 3], [4, 5], [6, 7]));
  assert.deepEqual([...result.fileLoads], [0, 4, 6]);
  assert.equal(result.limitAtEnd, 0);
});

test('matches a file name that holds ANSI codes through the raw printed span', () => {
  const name = 'a\x1b[31mb (1ms)\n✔ tail';
  for (const label of [`✔ ${name} (9ms)`, `\x1b[32m✔ ${name} \x1b[90m(9ms)\x1b[39m\x1b[39m`]) {
    const result = fold([...label.split('\n'), ...summary(1)], knownFiles(name));
    assert.deepEqual(result.lines, blanked(result.input, [0, 1]));
    assert.deepEqual([...result.fileLoads], [0]);
  }
});

test('treats Unicode line and paragraph separators as file name content', () => {
  for (const separator of ['\u2028', '\u2029']) {
    const name = `line${separator}break`;
    assert.equal(specPassingPoint([`✔ ${name} (1ms)`], 0, knownFiles(name), `✔ ${name} (1ms)`), 'file-load');
  }
});

const foldNodeTestMemo = new Map<string, { readonly status: number | null; readonly stdout: string; readonly stderr: string }>();

function spawnMemoNodeTest(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const fileSig = args
    .filter((arg) => !arg.startsWith('--'))
    .map((arg) => {
      try {
        return [arg, readFileSync(join(options.cwd, arg), 'utf8')];
      } catch {
        return [arg, null];
      }
    });
  const flagArgs = args.filter((arg) => arg.startsWith('--'));
  const key = JSON.stringify([
    process.version,
    process.platform,
    process.arch,
    flagArgs,
    options.env.FORCE_COLOR ?? null,
    options.env.NO_COLOR ?? null,
    options.env.NODE_DISABLE_COLORS ?? null,
    fileSig,
  ]);
  const hit = foldNodeTestMemo.get(key);
  if (hit !== undefined) return hit;
  const memoDir = join(resolveCacheRoot(), 'node-test-fixture-memo-v1');
  const digest = createHash('sha256').update(key).digest('hex');
  const diskPath = join(memoDir, `${digest}.json`);
  if (existsSync(diskPath)) {
    try {
      const parsed = JSON.parse(readFileSync(diskPath, 'utf8')) as { readonly status: number | null; readonly stdout: string; readonly stderr: string };
      if (typeof parsed.stdout === 'string' && typeof parsed.stderr === 'string') {
        foldNodeTestMemo.set(key, parsed);
        return parsed;
      }
    } catch {}
  }
  const res = spawnSync(process.execPath, args, { cwd: options.cwd, encoding: 'utf8', env: options.env });
  const saved = { status: res.status, stdout: res.stdout, stderr: res.stderr };
  foldNodeTestMemo.set(key, saved);
  if (saved.status === 0) {
    try {
      mkdirSync(memoDir, { recursive: true });
      const tmp = join(memoDir, `${digest}.${randomUUID().slice(0, 8)}.tmp`);
      writeFileSync(tmp, JSON.stringify(saved));
      renameSync(tmp, diskPath);
    } catch {}
  }
  return saved;
}

test('does not let separate multiline loads explain each other', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const first = ['a (1ms)', '✔ b (1ms)', ...summary(2), '✔ c'].join('\n');
  const second = ['d (1ms)', ...summary(2), '✔ e (1ms)', '✔ f'].join('\n');
  await writeFile(join(root, first), '');
  await writeFile(join(root, second), '');

  for (const color of ['0', '1']) {
    const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: color, HOME: root };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', first, second],
      { cwd: root, env },
    );
    assert.equal(status, 0, stdout + stderr);
    for (const output of [stdout, stdout.replace(/(?:\x1b\[34m)?ℹ duration_ms [^\n]*(?:\x1b\[39m)?\n$/, '')]) {
      const result = classifyTestExecution({ exitCode: status, stdout: output, stderr, workspace: { root, cwd: root } });
      assert.deepEqual([result.status, result.passed], ['unknown', 2], output);
    }
  }
});

test('keeps 33 genuine tests in repeated reports proven with ordinary diagnostics', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const files = Array.from({ length: 33 }, (_, index) => `case-${index}.cjs`);
  for (const [index, file] of files.entries()) {
    await writeFile(join(root, file), `require('node:test')('case ${index}', () => require('node:assert/strict').equal(2 + 2, 4));`);
  }
  const run = () => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    return spawnMemoNodeTest(['--test', '--test-concurrency=1', '--test-reporter=spec', ...files], {
      cwd: root, env,
    });
  };
  const first = run();
  const second = run();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const stdout = `ordinary diagnostic /test\n${first.stdout}\n${second.stdout}`;
  const result = classifyTestExecution({ exitCode: 0, stdout, stderr: '', workspace: { root, cwd: root } });
  assert.deepEqual([result.status, result.passed], ['success', 33]);
});

test('does not combine incoming labels across the preceding summary into test proof', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const totals = summary(2);
  const incoming = ['q.cjs (2ms)', '✔ pre0 (3ms)', '✔ pre1 (3ms)', ...totals, '✔ post0 (4ms)', 'end'].join('\n');
  const outgoing = ['s (2ms)', ...totals, '✔ post0 (4ms)', '✔ tail'].join('\n');
  await writeFile(join(root, incoming), '');
  await writeFile(join(root, outgoing), '');

  for (const names of [[incoming, outgoing], [outgoing, incoming]]) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', ...names],
      { cwd: root, env },
    );
    assert.equal(status, 0, stdout + stderr);
    for (const output of [stdout, stdout.replace(/(?:\x1b\[34m)?ℹ duration_ms [^\n]*(?:\x1b\[39m)?\n$/, '')]) {
      const result = classifyTestExecution({ exitCode: status, stdout: output, stderr, workspace: { root, cwd: root } });
      assert.deepEqual([result.status, result.passed], ['unknown', 2], output);
    }
  }
});

test('keeps repeated one-test reports proven from an ordinary source directory', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'single.cjs'), "require('node:test')('single', () => require('node:assert/strict').equal(2 + 2, 4));");
  const outputs: string[] = [];
  for (let attempt = 0; attempt < 33; attempt += 1) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', 'single.cjs'],
      { cwd: root, env },
    );
    assert.equal(status, 0, stdout + stderr);
    outputs.push(stdout, 'ordinary diagnostic\n');
  }
  const result = classifyTestExecution({ exitCode: 0, stdout: outputs.join(''), stderr: '', workspace: { root, cwd: root } });
  assert.deepEqual([result.status, result.passed], ['success', 1]);
});

test('keeps concatenated genuine runs proven when exit logs consume the crossing budget', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const printer = (title: string) => `process.on('exit',()=>console.log('bye'));require('node:test')(${JSON.stringify(title)},()=>{console.log(${JSON.stringify(Array.from({ length: 4 }, (_, index) => `✔ step ${index} (1ms)`).join('\n'))});require('node:assert/strict').equal(2+2,4)});`;
  await writeFile(join(root, 'a.cjs'), printer('first'));
  await writeFile(join(root, 'b.cjs'), printer('second'));
  const run = (file: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    return spawnMemoNodeTest(
      ['--test', '--test-concurrency=1', '--test-reporter=spec', file], { cwd: root, env });
  };
  const first = run('a.cjs');
  const second = run('b.cjs');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const result = classifyTestExecution({ exitCode: 0, stdout: first.stdout + second.stdout, stderr: '', workspace: { root, cwd: root } });
  assert.equal(result.status, 'success');
});

test('keeps a later path separator in the unenumerated candidate window from certifying it away', () => {
  let certificates = 0;
  const names = Object.assign((_name: string) => false, {
    noMultilineChildren: () => {
      certificates += 1;
      return true;
    },
  });
  const lines = [
    ...Array.from({ length: 8 }, (_, index) => `✔ head${index} (1ms)`),
    ...summary(1),
    ...Array.from({ length: 8 }, (_, index) => `✔ middle${index} (1ms)`),
    '✔ later/path (1ms)',
    ...summary(1),
    'ℹ duration_ms 3',
  ];
  fold(lines, names);
  assert.equal(certificates, 0);
});

test('does not clear nested multiline file evidence when many proof spans are present', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const nested = [
    'nested (1ms)',
    ...Array.from({ length: 6 }, () => '✔ a'),
    ...summary(1),
    ...Array.from({ length: 6 }, () => 'a (1ms)'),
    'tail',
  ].join('\n');
  await writeFile(join(root, nested), '');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
  const { status, stdout, stderr } = spawnSync(
    process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', nested],
    { cwd: root, encoding: 'utf8', env },
  );
  assert.equal(status, 0, stdout + stderr);
  const result = classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { root, cwd: root } });
  assert.deepEqual([result.status, result.passed], ['unknown', 1], stdout);
});

test('keeps the longest file name when a shorter one matches its start', () => {
  const printed = ['✔ run (2ms)', 'segment (3ms)', '✔ more (9ms)', ...summary(1)];
  const result = fold(printed, knownFiles('run (2ms)\nsegment', 'run (2ms)\nsegment (3ms)\n✔ more'));
  assert.deepEqual(result.lines, blanked(result.input, [0, 2]));
  assert.deepEqual([...result.fileLoads], [0]);
});

test('a longer split name cannot hide a second file load beside a printed checkmark', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const first = 'a (3ms)\nend';
  await writeFile(join(root, first), '');
  for (const last of ['c.cjs', 'c\x1b[31mheck']) {
    await writeFile(join(root, last), '');
    await writeFile(join(root, `${first} (9ms)\n✔ ${last}`), '');
    const lines = ['✔ arithmetic (1ms)', `✔ ${first} (9ms)`, `✔ ${last} (9ms)`];
    const classify = (...tail: readonly string[]) => classifyTestExecution({
      exitCode: 0, stdout: [...lines, ...tail].join('\n'), stderr: '', workspace: { root, cwd: root },
    });
    const empty = classify(...summary(2));
    assert.deepEqual([empty.status, empty.passed], ['unknown', 2], last);
    const beside = classify('✔ genuine (2ms)', ...summary(3));
    assert.deepEqual([beside.status, beside.passed], ['success', 3], last);
  }
});

test('a script suffix inside a real Node spec file name does not hide a genuine test', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const shorter = 'a (3ms)\nend';
  const longer = `${shorter} (9ms)\n✔ c.cjs`;
  await writeFile(join(root, shorter), '');
  await writeFile(join(root, longer), '');
  await writeFile(join(root, 'genuine.cjs'), "require('node:test')('genuine', () => require('node:assert/strict').equal(2 + 2, 4));");
  for (const color of ['0', '1']) {
    const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: color };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = spawnSync(
      process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', longer, 'genuine.cjs'],
      { cwd: root, encoding: 'utf8', env },
    );
    assert.equal(status, 0, stdout + stderr);
    const result = classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { root, cwd: root } });
    assert.deepEqual([result.status, result.passed], ['success', 2], stdout);
  }
});

test('short repeated summaries in a file name do not prove tests and do not hide independent tests', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const summaries = summary(1);
  const empty = ['x (1ms)', ...summaries, '✔ middle (2ms)', ...summaries, 'last'].join('\n');
  const repeated = empty.replace(/last$/, '✔ last');
  const real = "require('node:test')('genuine', () => require('node:assert/strict').equal(2 + 2, 4));";
  for (const filename of [empty, repeated]) await writeFile(join(root, filename), '');
  for (const filename of ['aaa.cjs', 'zzz.cjs']) await writeFile(join(root, filename), real);
  const classify = (...files: readonly string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, NO_COLOR: '1' };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'FORCE_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = spawnSync(
      process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', ...files],
      { cwd: root, encoding: 'utf8', env },
    );
    assert.equal(status, 0, stdout + stderr);
    return classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { root, cwd: root } });
  };
  assert.equal(classify(empty).status, 'unknown');
  assert.equal(classify(empty, 'zzz.cjs').status, 'success');
  assert.equal(classify('aaa.cjs', empty).status, 'success');
  assert.equal(classify(repeated, 'zzz.cjs').status, 'success');
  assert.equal(classify('aaa.cjs', repeated).status, 'success');
});

test('a full summary inside an unused short file name does not prove the selected multiline file ran tests', async (context) => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'fold-spec-loads-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const onePassingSummary = summary(1);
  const short = ['middle (2ms)', ...onePassingSummary, 'last'].join('\n');
  const full = ['x (1ms)', ...onePassingSummary, `✔ ${short}`].join('\n');
  await writeFile(join(root, short), '');
  await writeFile(join(root, full), '');

  for (const color of ['0', '1']) {
    const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: color, HOME: root };
    for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'NO_COLOR', 'NODE_DISABLE_COLORS']) delete env[key];
    const { status, stdout, stderr } = spawnSync(
      process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=spec', full],
      { cwd: root, encoding: 'utf8', env },
    );
    assert.equal(status, 0, stdout + stderr);
    const result = classifyTestExecution({ exitCode: status, stdout, stderr, workspace: { root, cwd: root } });
    assert.deepEqual([result.status, result.passed], ['unknown', 1], stdout);
    const truncated = stdout.replace(/(?:\x1b\[34m)?ℹ duration_ms [^\n]*(?:\x1b\[39m)?\n$/, '');
    assert.notEqual(truncated, stdout);
    const partial = classifyTestExecution({ exitCode: status, stdout: truncated, stderr, workspace: { root, cwd: root } });
    assert.deepEqual([partial.status, partial.passed], ['unknown', 1], truncated);
  }
});

test('multiple summaries refuse uncertain loads and bound distinct crossing lookups', () => {
  const refusing: NamesFile = (_name, whenExhausted = true) => whenExhausted;
  const uncertain = fold(['✔ head', ...summary(1), 'tail (2ms)', ...summary(1)], refusing);
  assert.ok(uncertain.loadLimits.every((limit) => limit === Number.MAX_SAFE_INTEGER));

  const starts = Array.from({ length: 40 }, (_, index) => `✔ head${index}`);
  const ends = Array.from({ length: 40 }, (_, index) => `tail${index} (2ms)`);
  const crossed = new Set<string>();
  const uniqueNames = new Set<string>();
  fold([...starts, ...summary(1), ...ends, ...summary(1)], (name) => {
    uniqueNames.add(name);
    const lines = name.split('\n');
    if (lines[0]?.startsWith('head') && lines.some((_, index) => summarizedPoints(lines, index) !== undefined)
      && lines.some((line) => /^tail\d+(?: \(2ms\))?$/.test(line))) crossed.add(name);
    return false;
  });
  assert.ok(crossed.size > 0);
  assert.ok(crossed.size <= 32, `${crossed.size}`);
  assert.ok(uniqueNames.size <= 256, `${uniqueNames.size}`);
});

test('bounds timed tails that cross summaries at 31, 32, 33, and 64 distinct spans', () => {
  for (const [tails, expected] of [[31, 31], [32, 32], [33, 32], [64, 32]] as const) {
    const crossed = new Set<string>();
    const lines = ['✔ head', ...summary(1), ...Array.from({ length: tails }, (_, index) => `tail${index} (2ms)`), ...summary(1)];
    const output = lines.join('\n');
    const source = splitReportLines(output);
    const result = foldSplitLabels(lines, source, (name) => {
      const parts = name.split('\n');
      if (parts[0] === 'head' && parts.some((_, index) => summarizedPoints(parts, index) !== undefined)
        && parts.some((line) => /^tail\d+(?: \(2ms\))?$/.test(line))) crossed.add(name);
      return false;
    });
    assert.equal(crossed.size, expected, `${tails}`);
    assert.equal(result.loadLimits.length, lines.length);
  }
});

test('counts summary crossings with omitted suite totals', () => {
  const lines = ['✔ head', 'ℹ tests 1', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'tail (2ms)'];
  const output = lines.join('\n');
  const source = splitReportLines(output);
  const crossed = new Set<string>();
  foldSplitLabels(lines, source, (name) => {
    const parts = name.split('\n');
    if (parts[0] === 'head' && parts.some((_, index) => summarizedPoints(parts, index) !== undefined)) crossed.add(name);
    return false;
  });
  assert.equal(crossed.size, 1);
});

test('keeps a covered file load possible when the shared lookup budget runs out', () => {
  const shorter = 'a (3ms)\nend';
  const longer = `${shorter} (9ms)\n✔ last`;
  const printed = [...`✔ ${longer} (1.5ms)`.split('\n'), ...summary(1)];
  const known = knownFiles(shorter, longer);
  const exhausted = fold(printed, (name, whenExhausted = true) => known(name) || whenExhausted);
  assert.deepEqual([...exhausted.fileLoads], [0, 2]);
  assert.deepEqual([...fold(printed, known).fileLoads], [0]);
});

test('leaves ordinary points alone, including single line names and tests that together spell a file name', () => {
  const printed = ['✔ a (1ms)', '✔ b (2ms)', '✔ load.mjs (3ms)', 'request finished (3ms)', ...summary(3)];
  const before = [...printed];
  const result = fold(printed, knownFiles('load.mjs', 'a (1ms)\n✔ b'));
  assert.deepEqual(result.lines, before);
  assert.deepEqual(result.input, before);
  assert.deepEqual([...result.fileLoads], []);
  assert.deepEqual(result.loadLimits, before.map(() => 0));
});

test('blanks adjacent split names and keeps nested suites with their closing lines', () => {
  const names = ['load (1ms)\n✔ second', 'other (1ms)\n✔ third'];
  const loads = names.flatMap((name) => `✔ ${name} (9ms)`.split('\n'));
  const suite = ['▶ outer', '  ▶ inner', '    ✔ adds (1ms)', '  ✔ inner (2ms)', '✔ outer (3ms)'];
  const counts = summary(3, 2);

  const before = fold([...loads, ...suite, ...counts], knownFiles(...names));
  assert.deepEqual(before.lines, blanked(before.input, [0, 3]));
  assert.deepEqual([...before.fileLoads], [0, 2]);
  assert.equal(before.limitAtEnd, 0);

  const after = fold([...suite, ...loads, ...counts], knownFiles(...names));
  assert.deepEqual(after.lines, blanked(after.input, [5, 8]));
  assert.deepEqual([...after.fileLoads], [5, 7]);
  assert.equal(after.limitAtEnd, 0);
});

test('folds 32 crossing names and counts the 33rd as unresolved at the summary end', () => {
  const within = splitLoads(32);
  const resolved = fold([...within.printed, ...summary(32)], knownFiles(...within.names));
  assert.equal(resolved.fileLoads.size, 32);
  assert.equal(resolved.limitAtEnd, 0);

  const beyond = splitLoads(33);
  const unresolved = fold([...beyond.printed, ...summary(33)], knownFiles(...beyond.names));
  assert.equal(unresolved.fileLoads.size, 32);
  assert.deepEqual(unresolved.lines.slice(64, 66), ['✔ load32 (1ms)', '✔ end32 (9ms)']);
  assert.equal(unresolved.limitAtEnd, 1);
  assert.equal(unresolved.fileLoads.size + (unresolved.limitAtEnd ?? 0), 33);

  const beside = fold([...beyond.printed, '✔ genuine (2ms)', ...summary(34)], knownFiles(...beyond.names));
  assert.equal(beside.loadLimits.length, beside.lines.length);
  assert.ok(beside.fileLoads.size + (beside.limitAtEnd ?? Number.NaN) < 34);
});

// The first label spends all 32 crossing probes, so the second point pair stays unprobed.
const probesSpent = [
  '✔ printed (1ms)',
  '✔ /health (2ms)',
  ...Array.from({ length: 31 }, () => 'request finished (3ms)'),
  '✔ first (3ms)',
  '✔ second (4ms)',
  ...summary(1),
];

test('rules a printed label out only when its spellings are known to be absent', () => {
  const absent = fold(probesSpent, () => false);
  assert.equal(absent.limitAtEnd, 1);

  const unknown = fold(probesSpent, (_, whenExhausted = true) => whenExhausted);
  assert.deepEqual(unknown.lines, probesSpent);
  assert.deepEqual([...unknown.fileLoads], []);
  assert.equal(unknown.limitAtEnd, 2);
});

test('rules nothing out when the raw lines do not align with the report lines', () => {
  const source = splitReportLines(`${probesSpent.join('\n')}\r`);
  const result = foldSplitFileLoads(probesSpent, source, () => false);
  assert.equal(result.loadLimits[probesSpent.length - 1], 2);
});

test('keeps a report with many genuine tests proven beside noisy printed lines', () => {
  const noise = Array.from({ length: 40 }, (_, index) => `✔ printed ${index} (1ms)`);
  const real = Array.from({ length: 100 }, (_, index) => `✔ real ${index} (1ms)`);
  const result = fold([...noise, ...real, ...summary(100)], () => false);
  assert.deepEqual(result.lines, result.input);
  assert.deepEqual([...result.fileLoads], []);
  assert.ok((result.limitAtEnd ?? Number.NaN) <= 40);
});

test('joins names up to 4096 characters and no further', () => {
  for (const [length, folded] of [[4096, 1], [4097, 0]] as const) {
    const name = `${'a'.repeat(length)}\nend`;
    const result = fold([...`✔ ${name} (9ms)`.split('\n'), ...summary(1)], knownFiles(name));
    assert.equal(result.fileLoads.size, folded, `${length}`);
  }
});

test('asks about the same names in the same order and about at most 32 crossing names', () => {
  const loads = splitLoads(40);
  const run = () => {
    const asked: string[] = [];
    const known = knownFiles(...loads.names);
    fold([...loads.printed, ...summary(40)], (name) => {
      asked.push(name);
      return known(name);
    });
    return asked;
  };
  const first = run();
  assert.deepEqual(run(), first);
  assert.deepEqual([...new Set(first)], loads.names.slice(0, 32));
});

// Budget rows: noisy output whose labels cross printed points (surplus 4).
const noisyBudgetOutput = ['✔ start', ...Array.from({ length: 4 }, (_, index) => `✔ p${index} (1ms)`), 'end (2ms)', '✔ real (1ms)', ...summary(2)];
const noisyLines = () => {
  const output = noisyBudgetOutput.join('\n');
  return { lines: Object.freeze(output.split('\n')), source: splitReportLines(output) };
};

test('S4-1 the exported fold is the label fold with a fresh budget', () => {
  const { lines, source } = noisyLines();
  for (const namesFile of [knownFiles(), knownFiles('start\n✔ p0 (1ms)\n✔ p1 (1ms)\n✔ p2 (1ms)\n✔ p3 (1ms)\nend')]) {
    assert.deepEqual(foldSplitLabels(lines, source, namesFile), foldSplitFileLoads(lines, source, namesFile));
  }
});

test('S4-2 a span already paid for is free, and the budget never goes below zero', () => {
  const budget = crossingBudget(2);
  assert.equal(spendCrossing(budget, 0, 5), true);
  assert.equal(spendCrossing(budget, 0, 5), true);
  assert.equal(budget.left, 1);
  assert.equal(spendCrossing(budget, 1, 5), true);
  assert.equal(spendCrossing(budget, 2, 5), false);
  assert.equal(budget.left, 0);
});

test('S4-3 a second fold sharing the budget pays nothing for spans the first one probed', () => {
  const { lines, source } = noisyLines();
  const budget = crossingBudget();
  foldSplitLabels(lines, source, knownFiles(), budget);
  const left = budget.left;
  assert.ok(left < 32);
  foldSplitLabels(lines, source, knownFiles(), budget);
  assert.equal(budget.left, left);
});

test('S4-4 an empty budget leaves crossing labels unresolved as base does when it runs out', () => {
  const { lines, source } = noisyLines();
  const spent = foldSplitLabels(lines, source, knownFiles(), crossingBudget(0));
  assert.ok((spent.loadLimits.at(-1) ?? 0) > 0);
  assert.equal(foldSplitLabels(lines, source, knownFiles(), crossingBudget()).loadLimits.at(-1), 0);
});

test('S4-5 refused lookups leave later points unresolved only when asked', () => {
  const { lines, source } = noisyLines();
  const refusing: NamesFile = (_name, whenExhausted = true) => whenExhausted;
  assert.equal(foldSplitLabels(lines, source, refusing).loadLimits.at(-1), foldSplitFileLoads(lines, source, refusing).loadLimits.at(-1));
  assert.ok((foldSplitLabels(lines, source, refusing, crossingBudget(), true).loadLimits.at(-1) ?? 0) > 0);
});
