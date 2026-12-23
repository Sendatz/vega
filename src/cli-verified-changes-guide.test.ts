import assert from 'node:assert/strict';
import test from 'node:test';
import { type Hold, watchFixture } from './cli-verified-changes-guide.test.fixture.js';

const watch = ['watch-post-merge', '42'];
const record = [...watch, '--recheck-features', '--record-holds'];

test('watch needs both flags to record and distinguishes unknown from unmerged PRs', async t => {
  const scenario = await watchFixture(t);
  const cases = [
    ['open', { state: 'OPEN' }, []], ['closed', { state: 'CLOSED' }, []],
    ['unknown', { state: 'UNKNOWN' }, [['*', 'missing-proof']]],
    ['unreadable', null, [['*', 'missing-proof']]],
    ['missing-sha', { state: 'MERGED', mergeCommit: null }, [['*', 'missing-proof']]],
  ] as const;
  await Promise.all([
    ...([[], ['--recheck-features'], ['--record-holds']] as const).map(async (flags, i) => {
      const p = scenario(`p${i}`, undefined, { build: 'failure' });
      const r = await p.run(...watch, ...flags);
      assert.equal(r.status, 1, r.stderr);
      if (i < 2) assert.equal((JSON.parse(r.stdout) as { verdict: { status: string } }).verdict.status, 'revert-recommended');
      assert.deepEqual(await p.list(), []);
    }),
    ...cases.map(async ([name, pr, expected]) => {
      const { run, list } = scenario(name, pr);
      const r = await run(...record);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.deepEqual((await list()).map(h => [h.featureId, h.reason]), expected, name);
    }),
  ]);
});

test('a merged PR scopes holds to the affected feature or release and requires recovery proof', async t => {
  const scenario = await watchFixture(t);
  const cases = [
    ['missing', {}, 2, 'search', 'missing-proof'],
    ['failed', { build: 'failure' }, 1, 'search', 'ci'],
    ['cancelled', { build: 'cancelled' }, 2, 'search', 'missing-proof'],
    ['skipped', { build: 'skipped' }, 2, 'search', 'missing-proof'],
    ['release', { build: 'success', publish: 'failure' }, 1, '@release', 'release'],
  ] as const;
  await Promise.all(cases.map(async ([name, checks, code, scope, reason]) => {
    const { run, list } = scenario(name, undefined, checks);
    const r = await run(...record, '--expected-check', 'build', ...(name === 'release' ? ['--release-check', 'publish'] : []));
    assert.equal(r.status, code, r.stdout + r.stderr);
    const report = JSON.parse(r.stdout) as { features: { status: string }; holds: Hold[] };
    assert.equal(report.features.status, 'passed', r.stdout);
    assert.deepEqual(report.holds.map(h => [h.featureId, h.reason]), [[scope, reason]], name);
    const holds = await list();
    assert.deepEqual(holds, report.holds);
    if (name === 'release') {
      const [hold] = holds;
      assert.ok(hold);
      const resolve = ['resolve-hold', hold.id, '--by', 'admin', '--reason', 'Publish rerun passed'];
      assert.equal((await run(...resolve)).status, 1);
      assert.equal((await run(...resolve, '--recheck-ref', 'sha256:bad')).status, 1);
      assert.deepEqual(await list(), holds);
      const recovered = await run(...resolve, '--recheck-ref', 'https://example.org/runs/42');
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.deepEqual(await list(), []);
    }
  }));
});
