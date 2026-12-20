import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { resolveRepoStateDir } from './core/cache.js';
import { executionCostsPath } from './core/execution-path.js';
import { makeFixture, type RepoFixture } from './work-cli.test.fixture.js';

const validIds = ['é', '実行', '😀', '\ufffd'];
const malformed: readonly (readonly number[])[] = [[0x80], [0x81], [0xc0, 0xaf], [0xf0, 0x9f, 0x98], [0xed, 0xa0, 0x80]];
const DATA = /marker|é\.json|observation é|work ü/;

function writeBytes(fx: RepoFixture, value: unknown, bytes?: readonly number[]): string {
  const [head, ...tail] = JSON.stringify(value).split('@');
  assert.ok(head !== undefined);
  const content = bytes === undefined
    ? Buffer.from(JSON.stringify(value))
    : Buffer.concat([Buffer.from(head), Buffer.from(bytes), Buffer.from(tail.join('@'))]);
  writeFileSync(join(fx.repo, 'observation é.json'), content);
  return 'observation é.json';
}

test('agents record-execution refuses malformed UTF-8 before recording or matching run IDs', async (t: TestContext) => {
  const fx = makeFixture(t);
  const record = (runId: string) => ({
    runId, jobId: 'job', attempt: 0, phase: 'implementation', executionId: 'exec', source: 'marker-source',
    durationMs: 10, model: { observed: 'model-a', harness: 'claude' }, charge: { kind: 'measured', usd: 0.25 },
  });
  const run = (file: string) => fx.run(['agents', 'record-execution', file, '--json']);
  const repoId = basename(dirname(resolveRepoStateDir(join(fx.repo, '.git'), fx.env)));
  const ledger = executionCostsPath(fx.env['SVEGA_CACHE_DIR'] ?? '', repoId);
  const refuses = async (bytes: readonly number[]) => {
    const result = await run(writeBytes(fx, record('run-@'), bytes));
    assert.equal(result.code, 1, bytes.join());
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Invalid observation file/);
    assert.doesNotMatch(result.stderr, DATA);
  };
  const status = async (runId: string) => {
    const result = await run(writeBytes(fx, record(runId)));
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout) as unknown;
  };

  for (const bytes of malformed) await refuses(bytes);
  assert.throws(() => readFileSync(ledger), { code: 'ENOENT' });

  for (const id of validIds) assert.deepEqual(await status(`run-${id}`), { status: 'recorded' });
  const before = readFileSync(ledger);
  for (const bytes of malformed) await refuses(bytes);
  for (const id of validIds) assert.deepEqual(await status(`run-${id}`), { status: 'unchanged' });
  assert.deepEqual(readFileSync(ledger), before);
});
