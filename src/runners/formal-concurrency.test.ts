import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { endpoints, fixture } from './formal-concurrency.test.fixture.js';
import { runFormalChecks, runFormalGateChecks } from './formal.js';

test('manual Apalache verification gives the model and its mutant a local ephemeral endpoint', async (t) => {
  const { options, calls } = await fixture(t);
  const report = await runFormalChecks(options);
  assert.equal(report.status, 'pass');
  const used = endpoints(await calls());
  assert.equal(used.length, 2);
  for (const endpoint of used) {
    assert.match(endpoint ?? '', /^localhost:[1-9]\d*$/);
    assert.notEqual(endpoint, 'localhost:8822');
  }
  assert.ok(report.results.every((result) => !result.command.includes('--server-endpoint')));
});

test('manual verification with another backend receives no Apalache endpoint', async (t) => {
  for (const args of [['--backend', 'tlc'], ['--backend=tlc']]) {
    const { options, calls } = await fixture(t, args);
    await runFormalChecks(options);
    assert.deepEqual(endpoints(await calls()), [undefined, undefined]);
  }
});

test('gate Apalache verification isolates the model and its mutant but not the witness test', async (t) => {
  const { options, calls } = await fixture(t);
  const formalDir = join(options.worktreeRoot, 'formal');
  await mkdir(formalDir);
  await writeFile(join(formalDir, 'model.qnt'), '');
  await writeFile(join(formalDir, 'model.broken.qnt'), '');
  await writeFile(join(formalDir, 'manifest.json'), JSON.stringify([
    { id: 'model', file: 'model.qnt', invariant: 'safe', witnessTest: 'witness', coveredFiles: ['covered.ts'] },
  ]));
  await runFormalGateChecks({
    worktreeRoot: options.worktreeRoot, baseSha: 'HEAD', changedPaths: [], full: true,
    quintBin: options.quintBin, env: options.env,
  });
  const recorded = await calls();
  assert.deepEqual(recorded.map(([action]) => action), ['verify', 'verify', 'test']);
  const [positive, mutant, witness] = endpoints(recorded);
  assert.match(positive ?? '', /^localhost:(?!8822$)[1-9]\d*$/);
  assert.match(mutant ?? '', /^localhost:(?!8822$)[1-9]\d*$/);
  assert.equal(witness, undefined);
});
