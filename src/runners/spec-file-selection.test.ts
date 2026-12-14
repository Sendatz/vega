import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { directNodeSpec, selectedSpecFile } from './direct-node-spec.js';
import { workspaceFiles } from './report-files.js';
import { classifyTestExecution } from './test-evidence.js';

const short = 'batch (12ms)\nlast';
const multiline = `${short} (7ms)\n✔ ${short}`;
const script = 'check.cjs';
const nodeSpecFiles = [multiline, script];
const filePoint = `✔ ${multiline} (9ms)\n`;
const titlePoint = '✔ arithmetic (0.1ms)\n';
const counts = 'ℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n';
const duration = 'ℹ duration_ms 13.5\n';
const stdout = filePoint + titlePoint + counts + duration;
const report = { stdout, stderr: '', exitCode: 0 };
const input = { ...report, nodeSpecFiles };
const known = (name: string) => nodeSpecFiles.includes(name);
const pass = { status: 'success', format: 'node-spec', total: 2, passed: 2, failed: 0, skipped: 0, cancelled: 0 };

test('selects the exact multiline leaf in real Node spec output despite a competing shorter file', async (context) => {
  const command = (file: string) => `'${process.execPath}' '--test' '--test-reporter=spec' '${multiline}' '${file}'`;
  if (process.platform === 'win32' || process.execPath.includes("'")) {
    assert.equal(directNodeSpec(command(script), {}), undefined);
    return;
  }
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const cwd = await mkdtemp(join(cacheRoot, 'spec-file-selection-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, multiline), '');
  await writeFile(join(cwd, short), '');
  const workspace = { root: cwd, cwd };
  const env = { TMPDIR: cwd };
  for (const file of [script, '0.cjs']) {
    await writeFile(join(cwd, file), "require('node:test')('arithmetic', () => {});");
    const launch = directNodeSpec(command(file), env);
    assert.ok(launch);
    const { stdout, stderr, status } = spawnSync(launch.executable, launch.args, { cwd, env, encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    const data = { stdout, stderr, exitCode: status, nodeSpecFiles: launch.args.slice(2), workspace };
    assert.equal(selectedSpecFile(data, workspaceFiles(workspace)), multiline);
    assert.deepEqual(classifyTestExecution(data), pass);
  }

  await context.test('resolves competing spec file loads only for a matching pair and a clear test result', async () => {
    const selected = { ...input, workspace };
    for (const [files, output] of [
      [nodeSpecFiles, stdout],
      [[script, multiline], titlePoint + filePoint + counts + duration],
    ] as const) {
      const run = { ...report, stdout: output, workspace };
      const direct = { ...run, nodeSpecFiles: files };
      assert.equal(classifyTestExecution(run).status, 'unknown');
      assert.deepEqual(classifyTestExecution(direct), pass);
    }
    for (const files of [
      [short, script], [multiline, multiline], [script, script], [multiline, short],
      [multiline, 'missing.cjs'], [multiline, './check.cjs'], [multiline, script, short],
    ]) {
      const run = { ...selected, nodeSpecFiles: files };
      assert.equal(classifyTestExecution(run).status, 'unknown', JSON.stringify(files));
    }
    for (const run of [
      { ...selected, stdout: stdout.repeat(2) },
      { ...selected, stdout: 'diagnostic\n' + stdout },
      { ...selected, stderr: 'diagnostic\n' },
      { ...selected, stderr: stdout },
      { ...selected, stdout: '', stderr: stdout },
      { ...selected, stdout: stdout.replace('arithmetic', script) },
    ]) assert.equal(classifyTestExecution(run).status, 'unknown', JSON.stringify(run));
    assert.equal(classifyTestExecution({ ...selected, exitCode: 1 }).status, 'failure');
    const failure = counts.replace('pass 2', 'pass 1').replace('fail 0', 'fail 1');
    assert.equal(classifyTestExecution({ ...selected, stderr: failure }).status, 'failure');
    assert.equal(classifyTestExecution({ ...selected, stdout: counts.replaceAll('2', '0') }).status, 'not-run');
    await writeFile(join(cwd, 'arithmetic'), '');
    assert.equal(classifyTestExecution(selected).status, 'unknown');
  });
});

test('accepts either point order and optional duration without deciding if a title is a test', () => {
  for (const files of [nodeSpecFiles, [script, multiline]]) {
    for (const points of [filePoint + titlePoint, titlePoint + filePoint, filePoint + '✔ check.cjs (0ms)\n']) {
      for (const tail of [counts, counts + duration]) {
        assert.equal(selectedSpecFile({ ...input, nodeSpecFiles: files, stdout: points + tail }, known), multiline);
      }
    }
  }
  const limit = stdout.replace('arithmetic', 'arithmetic' + 'x'.repeat(4096 - stdout.length));
  assert.equal(selectedSpecFile({ ...input, stdout: limit }, known), multiline);
  assert.equal(selectedSpecFile({ ...input, stdout: limit.replace('arithmetic', 'arithmetic!') }, known), undefined);
});

test('requires two selected literal leaves and positive lookups for both, even at the probe limit', () => {
  assert.equal(selectedSpecFile(report, known), undefined);
  assert.equal(selectedSpecFile(input, workspaceFiles(undefined)), undefined);
  for (const absent of nodeSpecFiles) {
    assert.equal(selectedSpecFile(input, (name) => name !== absent), undefined);
    assert.equal(selectedSpecFile(input, (name, whenExhausted = true) => name !== absent || whenExhausted), undefined);
  }
  for (const files of [
    [], [multiline], [multiline, script, short], [short, script], [multiline, short], [script, script],
    [multiline, './check.cjs'], [multiline, '*.cjs'], [multiline, script + '\n'], [multiline, 'a'.repeat(253) + '.js'],
  ]) assert.equal(selectedSpecFile({ ...input, nodeSpecFiles: files }, () => true), undefined, JSON.stringify(files));
  const maxName = `a\n${'✔'.repeat(84)}b`;
  for (const name of [maxName, maxName + 'x', 'a\n\nb', 'a\n', 'a\n../b', 'a\n*']) {
    const data = { ...input, nodeSpecFiles: [name, script], stdout: stdout.replace(multiline, name) };
    assert.equal(selectedSpecFile(data, () => true), name === maxName ? name : undefined, name);
  }
});

test('rejects substitutions, diagnostics, extra points and incomplete or repeated reports', () => {
  assert.equal(selectedSpecFile({ ...input, exitCode: 1 }, known), undefined);
  assert.equal(selectedSpecFile({ ...input, stderr: '\n' }, known), undefined);
  for (const raw of [
    '', stdout.repeat(2), 'diagnostic\n' + stdout, stdout + 'diagnostic\n', stdout + '\n', titlePoint + stdout,
    stdout.replace(multiline, short), stdout.replace('batch', 'other'), stdout.replace('\n', '\r\n'),
    stdout.replace('batch', 'ba\x1b[31mtch'), stdout.replace('arithmetic', ''), stdout.replace('arithmetic', 'é'),
    stdout.replace('arithmetic', 'a\tb'), stdout.replace('arithmetic', '✔ other'), stdout.replace('arithmetic', 'ℹ'),
    stdout.replace('tests 2', 'tests 1'), stdout.replace('pass 2', 'pass 1'), stdout.replace('fail 0', 'fail 1'),
    stdout.replace('ℹ suites 0\n', ''), stdout.replace('ℹ todo 0\n', ''), stdout.replace('ℹ skipped 0', 'ℹ todo 0'),
    stdout.replace('ℹ cancelled 0\nℹ skipped 0', 'ℹ skipped 0\nℹ cancelled 0'), stdout.replace(duration, duration.repeat(2)),
  ]) assert.equal(selectedSpecFile({ ...input, stdout: raw }, known), undefined, raw);
});

test('requires unsigned decimal durations on both points and any duration line', () => {
  for (const invalid of ['', '.', '.5', '1.', '1.2.3', '-1', '+1', '1e2', 'NaN', 'Infinity']) {
    for (const value of ['9ms', '0.1ms', '13.5']) {
      const raw = stdout.replace(value, invalid + (value.endsWith('ms') ? 'ms' : ''));
      assert.equal(selectedSpecFile({ ...input, stdout: raw }, known), undefined, raw);
    }
  }
});
