import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { finding, fixture, suppressed } from './cli-fix-feedback.test.fixture.js';

test('mission gate carries the structured check results from the CLI gate verifier', async (t) => {
  const { run } = fixture(t);
  const prepared = await run('mission', 'prepare', '--prompt', 'Change value', '--job-id', 'job-one', '--json');
  assert.equal(prepared.code, 0, `${prepared.stdout}\n${prepared.stderr}`);
  const { runId, jobs } = JSON.parse(prepared.stdout);
  writeFileSync(join(jobs[0].worktreePath, 'value.js'), suppressed);

  const gated = await run('mission', 'gate', runId, 'job-one', '--json');
  assert.equal(gated.code, 1, `${gated.stdout}\n${gated.stderr}`);
  const check = JSON.parse(gated.stdout).checks.find(({ id }: { id: string }) => id === 'check');
  const blocking = check.results.flatMap((result: { blocking: readonly unknown[] }) => result.blocking);
  assert.partialDeepStrictEqual(blocking, [{ ...finding, file: 'value.js' }]);
});
