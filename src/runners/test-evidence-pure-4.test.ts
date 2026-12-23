import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { classifyTestExecution } from './test-evidence.js';
import { cacheDirectory, noisySpec, tap } from './test-evidence.test.fixture.js';

test('resolves noisy Node spec output only after both streams agree on complete passing counts', { skip: process.platform === 'win32' }, async (context) => {
  const root = await cacheDirectory(context);
  writeFileSync(join(root, 'test.cjs'), '');
  const classify = (stdout: string, stderr: string, exitCode = 0) =>
    classifyTestExecution({ exitCode, stdout, stderr, workspace: { cwd: root, root } });
  const pass = { status: 'success', format: 'node-spec', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0 };
  assert.deepEqual(classify('', noisySpec), pass);
  assert.deepEqual(classify(noisySpec, noisySpec), pass);
  assert.deepEqual(classify(noisySpec + noisySpec, ''), pass);
  for (const other of [noisySpec.slice(0, noisySpec.indexOf('ℹ todo')), 'ℹ tests bad\n', tap({ tests: 2, pass: 2 })]) {
    assert.equal(classify(noisySpec, other).status, 'unknown');
    assert.equal(classify(other, noisySpec).status, 'unknown');
  }
  assert.equal(classify(noisySpec, '', 1).status, 'failure');
  assert.equal(classify(noisySpec, tap({ tests: 1, pass: 0, fail: 1 })).status, 'failure');
  for (const name of ['dir/real', 'dir\\real']) {
    assert.equal(classify(noisySpec.replace('real', name), '').status, 'unknown', name);
  }
  writeFileSync(join(root, 'line\nbreak'), '');
  assert.equal(classify(noisySpec, '').status, 'unknown');
});

test('shares the remaining directory budget across noisy Node spec streams', async (context) => {
  const root = await cacheDirectory(context);
  for (let index = 0; index < 110; index += 1) writeFileSync(join(root, `file${index}.cjs`), '');
  const classify = (stderr: string) =>
    classifyTestExecution({ exitCode: 0, stdout: noisySpec, stderr, workspace: { cwd: root, root } }).status;
  const distinct = noisySpec.replaceAll('printed', 'logged');
  assert.equal(classify(distinct), 'success');
  writeFileSync(join(root, 'extra.cjs'), '');
  assert.equal(classify(distinct), 'unknown');
  assert.equal(classify(noisySpec), 'success');
});
