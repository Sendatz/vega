import assert from 'node:assert/strict';
import test from 'node:test';
import { holdReplayFixture } from './cli-hold-replay.test.fixture.js';

test('retrying and replaying an earlier landing resolution keeps the newer overlapping landing blocked', async (t) => {
  const task = holdReplayFixture(t);
  const failLanding = async (name: string) => {
    const sha = task.land(name);
    const { status, report } = await task.watch(sha);
    assert.equal(status, 1);
    assert.equal(report.mergeCommitSha, sha);
    assert.equal(report.healthy, false);
    assert.deepEqual(report.holdErrors, []);
    assert.deepEqual(report.holds.map(({ revision, reason }) => ({ revision, reason })), [{ revision: sha, reason: 'ci' }]);
    return { sha, id: report.holds[0]?.id ?? '' };
  };
  const activeIds = async () => (await task.activeIds()).toSorted();
  const first = await failLanding('first');
  const second = await failLanding('second');
  assert.notEqual(second.sha, first.sha);
  assert.notEqual(second.id, first.id);
  assert.deepEqual(await activeIds(), [first.id, second.id].toSorted());
  const storedHolds = () => [first.id, second.id].map((id) => task.stored('holds', id));
  const holds = storedHolds();
  assert.ok(holds.every((hold) => hold !== undefined));

  await task.resolve(first.id, 'recovery verified');
  assert.deepEqual(await activeIds(), [second.id]);
  const resolution = task.stored('resolutions', first.id);
  assert.ok(resolution !== undefined);

  const retry = await task.resolve(first.id, 'recovery verified');
  assert.equal(retry.status, 1);
  assert.equal(retry.stdout, '');
  assert.match(retry.stderr, /No active automation hold with that ID/u);
  assert.equal(task.stored('resolutions', first.id), resolution);
  assert.deepEqual(await activeIds(), [second.id]);

  const { status, report } = await task.watch(first.sha);
  assert.equal(status, 1);
  assert.equal(report.mergeCommitSha, first.sha);
  assert.equal(report.healthy, false);
  assert.deepEqual(report.holds, []);
  assert.deepEqual(report.holdErrors, ['Hold 1 is already resolved.']);
  assert.deepEqual(await activeIds(), [second.id]);
  assert.deepEqual(storedHolds(), holds);
  assert.equal(task.stored('resolutions', first.id), resolution);
  assert.equal(task.stored('resolutions', second.id), undefined);
});
