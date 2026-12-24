import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runFeatureDrivers } from './feature-driver.js';
import type { ReadinessClock } from './feature-ready.js';
import { featureDriverFixture } from './feature-driver.test.fixture.js';
import { setupFeatureDriverCoreEnv } from './feature-driver-core.test.fixture.js';

setupFeatureDriverCoreEnv();

const start = `"${process.execPath}" -e "setInterval(Object, 1000)"`;

function probe(log: string, then: string): string {
  return `"${process.execPath}" -e "const f=require('fs'),p=process.argv[1];f.appendFileSync(p,'probe\\n');${then}" "${log}"`;
}

test('feature drivers take readiness time from an injected clock', async (t) => {
  const fixture = await featureDriverFixture(t);
  const probes = join(dirname(fixture.repoRoot), 'probes.log');
  const sleeps: number[] = [];
  let now = 0;
  const readinessClock: ReadinessClock = {
    now: () => now,
    sleep: (ms) => {
      sleeps.push(ms);
      now += 1_000;
      return Promise.resolve();
    },
  };
  const report = await runFeatureDrivers({
    ...fixture,
    featureMap: [{ id: 'f', driverId: 'd', coveredFiles: ['src/old'], required: true, scenario: 'answer' }],
    drivers: [{
      id: 'd', kind: 'api', timeoutMs: 900, start, exercise: 'exit 0',
      diagnose: probe(probes, 'process.exit(1)'),
    }],
    authorization: { trust: 'trusted', approvedDriverIds: ['d'] },
    expected: { f: '{"answer":"42"}' },
    readinessClock,
  });
  const [feature] = report.features;

  assert.equal(report.features.length, 1);
  assert.equal(sleeps.length, 1);
  assert.equal(await readFile(probes, 'utf8'), 'probe\n');
  assert.equal(feature?.status, 'fail');
  assert.deepEqual(feature?.reasons, ['Diagnose failed: the probe produced no output.']);
  assert.equal(feature?.steps.diagnose?.exitCode, 1);
  assert.equal(feature?.steps.diagnose?.timedOut, false);
  assert.equal(feature?.steps.exercise, undefined);
});

test('feature drivers keep the monotonic readiness clock when none is injected', async (t) => {
  const fixture = await featureDriverFixture(t);
  const probes = join(dirname(fixture.repoRoot), 'probes.log');
  const report = await runFeatureDrivers({
    ...fixture,
    featureMap: [{ id: 'f', driverId: 'd', coveredFiles: ['src/old'], required: true, scenario: 'answer' }],
    drivers: [{
      id: 'd', kind: 'api', timeoutMs: 10_000, start, exercise: 'exit 0',
      diagnose: probe(probes, "if(!f.existsSync(p+'.seen')){f.writeFileSync(p+'.seen','');process.exit(1)}"),
    }],
    authorization: { trust: 'trusted', approvedDriverIds: ['d'] },
    expected: { f: '{"answer":"42"}' },
  });
  const [feature] = report.features;

  assert.equal(feature?.steps.diagnose?.exitCode, 0);
  assert.equal(await readFile(probes, 'utf8'), 'probe\nprobe\n');
});
