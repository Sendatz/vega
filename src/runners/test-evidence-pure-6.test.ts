import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { classifyTestExecution } from './test-evidence.js';
import { cacheDirectory, noisySpec } from './test-evidence.test.fixture.js';

test('requires complete adjacent Node spec blocks on both streams to resolve noisy points', async (context) => {
  const root = await cacheDirectory(context);
  writeFileSync(join(root, 'sample.cjs'), '');
  const classify = (stdout: string, stderr = '') =>
    classifyTestExecution({ exitCode: 0, stdout, stderr, workspace: { cwd: root, root } }).status;
  for (const partial of [
    'TAP version 13\n# Subtest: broken\nnot ok 1 - broken\n',
    'FAIL example.test.js\n',
    '\n',
    '✔ partial\n',
    '✔ partial (1ms)\n',
    'ℹ duration_ms 1\n',
  ]) {
    assert.equal(classify(noisySpec, partial), 'unknown', partial);
    assert.equal(classify(partial, noisySpec), 'unknown', partial);
    assert.equal(classify(noisySpec + partial), 'unknown', partial);
  }
  for (const output of [
    noisySpec + 'extra\n' + noisySpec,
    noisySpec.replace('ℹ suites 0\nℹ pass 1', 'ℹ pass 1\nℹ suites 0'),
    noisySpec.replace('ℹ tests 1', 'ℹ tests 01'),
    noisySpec.replace('ℹ fail 0', 'ℹ fail  0'),
    noisySpec.replace('ℹ suites 0', '\x1b[31mℹ suites 0\x1b[39m'),
    noisySpec.replace('✔ real', '✔ re\x1b[32mal'),
    noisySpec.replace('✔ real', '✔ re\x00al'),
    noisySpec.replace('✔ real', '✔ \t'),
    noisySpec.replace('✔ real', '✔ real # SKIP'),
    noisySpec.replace('ℹ duration_ms 40.1', 'ℹ duration_ms 1.'),
    noisySpec.slice(0, noisySpec.indexOf('ℹ duration_ms')),
    noisySpec.slice(0, -1),
    '\n' + noisySpec,
  ]) {
    assert.equal(classify(output), 'unknown', JSON.stringify(output));
    assert.equal(classify('', output), 'unknown', JSON.stringify(output));
  }
});
