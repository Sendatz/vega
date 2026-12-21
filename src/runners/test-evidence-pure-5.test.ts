import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { classifyTestExecution } from './test-evidence.js';
import { cacheDirectory, noisySpec, oneTestReport } from './test-evidence.test.fixture.js';

test('does not promote noisy Node spec output with ambiguous points or summaries', async (context) => {
  const root = await cacheDirectory(context);
  writeFileSync(join(root, 'empty.cjs'), '');
  const classify = (stdout: string, stderr = '') =>
    classifyTestExecution({ exitCode: 0, stdout, stderr, workspace: { cwd: root, root } }).status;
  const load = oneTestReport.join('\n').replace('real', 'empty.cjs');
  for (const prefix of [' ', '\t', 'log', '✖ ', '\r', '✔ partial', '\x1b[31m', 'log\x1b[32m']) {
    const output = noisySpec.replace('✔ real', `${prefix}✔ real`);
    assert.equal(classify(output), 'unknown', JSON.stringify(prefix));
    assert.equal(classify('', output), 'unknown', JSON.stringify(prefix));
  }
  for (const output of [
    noisySpec.replace('✔ real', '▶ parent\n  ✔ real'),
    noisySpec.replace('ℹ suites 0', 'ℹ suites 1'),
    noisySpec.replace('✔ real (1ms)', '✔ incomplete'),
    noisySpec + '✔ partial',
    noisySpec + 'printed✔ partial ℹ tests 1',
    noisySpec + '  ℹ tests 1',
    noisySpec + 'ℹ suites 0',
    noisySpec + load,
    load + noisySpec,
  ]) assert.equal(classify(output), 'unknown', output);
  assert.equal(classify(noisySpec, load), 'unknown');
  assert.equal(classify(load, noisySpec), 'unknown');
  assert.equal(classify(noisySpec.replaceAll('\n', '\r\n')), 'success');
});
