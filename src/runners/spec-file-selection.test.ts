import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import { ensureDir, resolveCacheRoot } from '../core/cache.js';

import { directNodeSpec, selectedSpecFile } from './direct-node-spec.js';

import { workspaceFiles } from './report-files.js';

import { classifyTestExecution } from './test-evidence.js';

import { counts, duration, filePoint, input, multiline, nodeSpecFiles, pass, report, script, short, stdout, titlePoint } from './spec-file-selection.test.fixture.js';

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
