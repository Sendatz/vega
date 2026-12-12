import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runFormalChecks, runFormalGateChecks } from './formal.js';

async function fixture(t: TestContext, args: readonly string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'svega-formal-endpoint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'worktree');
  await mkdir(worktreeRoot);
  await writeFile(join(worktreeRoot, 'model.qnt'), '');
  await writeFile(join(worktreeRoot, 'model.broken.qnt'), '');
  await writeFile(join(worktreeRoot, 'manifest.json'), JSON.stringify([
    { id: 'model', file: 'model.qnt', invariant: 'safe', args },
  ]));
  const log = join(root, 'calls');
  const quintBin = join(root, 'quint');
  await writeFile(quintBin, `#!${process.execPath}
const argv = process.argv.slice(2);
process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
const broken = argv[1].endsWith('.broken.qnt');
process.stdout.write(broken ? '[violation] Found an issue' : '[ok] No violation found');
process.exitCode = broken ? 1 : 0;
`, { mode: 0o700 });
  return {
    options: {
      worktreeRoot, formalDirs: ['.'], quintBin, verifyMutants: true,
      env: { ...process.env, SVEGA_CACHE_DIR: join(root, 'cache') },
    },
    calls: async (): Promise<string[][]> => (await readFile(log, 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as string[]),
  };
}

function endpoints(calls: readonly (readonly string[])[]): (string | undefined)[] {
  return calls.map((argv) => {
    const index = argv.indexOf('--server-endpoint');
    return index < 0 ? undefined : argv[index + 1];
  });
}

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

test('manual verification is not a success when no local endpoint can be reserved', async (t) => {
  const { options, calls } = await fixture(t);
  t.mock.method(Server.prototype, 'listen', function (this: Server) {
    process.nextTick(() => this.emit('error', new Error('listen EPERM')));
    return this;
  });
  const report = await runFormalChecks(options);
  assert.equal(report.status, 'inconclusive');
  assert.match(report.results[0]?.detail ?? '', /local Apalache endpoint.*listen EPERM/);
  await assert.rejects(calls(), { code: 'ENOENT' });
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
