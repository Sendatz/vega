import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { holdReplayFixture } from './cli-hold-replay.test.fixture.js';

async function resolvedLanding(t: TestContext) {
  const task = holdReplayFixture(t);
  const sha = task.land('first');
  const { status, report } = await task.watch(sha);
  assert.equal(status, 1);
  assert.equal(report.healthy, false);
  assert.deepEqual(report.holdErrors, []);
  assert.deepEqual(report.holds.map(({ featureId, revision, reason }) => ({ featureId, revision, reason })), [
    { featureId: '*', revision: sha, reason: 'ci' },
  ]);
  const id = report.holds[0]?.id ?? '';
  assert.deepEqual(await task.activeIds(), [id]);

  const resolved = await task.resolve(id, 'recovery verified');
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.deepEqual(JSON.parse(resolved.stdout), { resolved: { id, operator: 'reviewer' } });
  assert.deepEqual(await task.activeIds(), []);
  const resolution = task.stored('resolutions', id);
  assert.deepEqual(JSON.parse((JSON.parse(resolution ?? '{}') as { note: string }).note), {
    reason: 'recovery verified', recheckRef: `sha256:${'e'.repeat(64)}`,
  });
  return { task, sha, id, resolution };
}

test('replaying a resolved landing stays unhealthy without reopening its hold or rewriting its resolution', async (t) => {
  const { task, sha, id, resolution } = await resolvedLanding(t);
  const hold = task.stored('holds', id);

  const { status, report } = await task.watch(sha);

  assert.equal(status, 1);
  assert.equal(report.mergeCommitSha, sha);
  assert.equal(report.healthy, false);
  assert.deepEqual(report.holds, []);
  assert.deepEqual(report.holdErrors, ['Hold 1 is already resolved.']);
  assert.equal(report.error, 'Hold 1 is already resolved.');
  assert.deepEqual(await task.activeIds(), []);
  assert.equal(task.stored('holds', id), hold);
  assert.equal(task.stored('resolutions', id), resolution);
});

test('a later failing landing opens its own hold that resolving the earlier hold again cannot clear', async (t) => {
  const { task, sha, id, resolution } = await resolvedLanding(t);
  const laterSha = task.land('second');
  assert.notEqual(laterSha, sha);

  const { status, report } = await task.watch(laterSha);

  assert.equal(status, 1);
  assert.equal(report.healthy, false);
  assert.deepEqual(report.holdErrors, []);
  assert.deepEqual(report.holds.map(({ revision, reason }) => ({ revision, reason })), [{ revision: laterSha, reason: 'ci' }]);
  const laterId = report.holds[0]?.id ?? '';
  assert.notEqual(laterId, id);
  assert.deepEqual(await task.activeIds(), [laterId]);

  const again = await task.resolve(id, 'second attempt');
  assert.equal(again.status, 1);
  assert.equal(again.stdout, '');
  assert.match(again.stderr, /No active automation hold with that ID/u);
  assert.deepEqual(await task.activeIds(), [laterId]);
  assert.equal(task.stored('resolutions', laterId), undefined);
  assert.equal(task.stored('resolutions', id), resolution);
});
