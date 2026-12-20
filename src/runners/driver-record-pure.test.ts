import assert from 'node:assert/strict';

import { copyFile, link, open, rename, rm, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import test from 'node:test';

import type { FeatureDriverEvidence } from './driver-evidence.js';

import { featureRecord } from './driver-record.js';

import { command, fixture, planned, posixOnly, put, rawBytes, snapshot, stderrSha256, stdoutSha256, withArtifact, withExercise } from './driver-record.test.fixture.js';

test('a completed run becomes a full record with the artifact bytes unchanged', async (t) => {
  const { root, evidence } = await fixture(t);
  const before = await snapshot(root);

  assert.deepEqual(await featureRecord(evidence, planned), {
    featureId: 'checkout',
    driverId: 'web',
    scenario: 'guest',
    expected: '{"a":1,"b":2}',
    observed: '{"a":1,"b":2}',
    command,
    exitCode: 0,
    stdoutSha256,
    stderrSha256,
    artifacts: [{ path: 'shots/raw.bin', bytes: rawBytes }],
  });
  assert.deepEqual(await snapshot(root), before);
});

test('a reproduced baseline keeps its nonzero exit and observation', async (t) => {
  const { evidence } = await fixture(t);
  const failed = withExercise({ ...evidence, status: 'fail', reproduced: true, observed: { a: 0 } }, { exitCode: 1 });

  const record = await featureRecord(failed, planned);

  assert.equal(record.exitCode, 1);
  assert.equal(record.observed, '{"a":0}');
});

test('null is an observation, and a feature without a scenario or artifacts has a record', async (t) => {
  const { evidence } = await fixture(t);
  const { scenario: _requirementScenario, ...requirement } = planned.requirement;
  const { scenario: _evidenceScenario, ...unnamed } = evidence;

  const record = await featureRecord({ ...unnamed, observed: null, artifacts: [] }, { ...planned, requirement });

  assert.equal(record.observed, 'null');
  assert.equal('scenario' in record, false);
  assert.deepEqual(record.artifacts, []);
});

test('evidence for another feature, driver, scenario, or command is refused', async (t) => {
  const { evidence } = await fixture(t);
  const { scenario: _scenario, ...unnamed } = evidence;
  const others: readonly FeatureDriverEvidence[] = [
    { ...evidence, featureId: 'Checkout' },
    { ...evidence, driverId: 'cli' },
    { ...evidence, scenario: 'member' },
    unnamed,
    withExercise(evidence, { command: `${command} ` }),
  ];
  for (const other of others) {
    await assert.rejects(featureRecord(other, planned), /does not match its requirement/);
  }
});

test('a run without a complete observation is refused', async (t) => {
  const { evidence } = await fixture(t);
  const incomplete: readonly FeatureDriverEvidence[] = [
    { ...evidence, steps: {} },
    withExercise(evidence, { exitCode: null }),
    withExercise(evidence, { timedOut: true }),
    { ...evidence, observed: undefined },
  ];
  for (const partial of incomplete) {
    await assert.rejects(featureRecord(partial, planned), /Feature checkout has no complete observation\./);
  }
});

test('a working directory is required even without artifacts', async (t) => {
  const { evidence } = await fixture(t);
  const { workdir: _workdir, ...homeless } = evidence;
  for (const partial of [homeless, { ...evidence, workdir: '' }]) {
    await assert.rejects(
      featureRecord({ ...partial, artifacts: [] }, planned), /Feature checkout has no evidence directory\./,
    );
  }
});

test('a missing artifact is refused', async (t) => {
  const { evidence } = await fixture(t);
  await assert.rejects(featureRecord(withArtifact(evidence, 'shots/gone.bin'), planned), { code: 'ENOENT' });
});

test('an artifact changed after the run is refused', async (t) => {
  const { workdir, evidence } = await fixture(t);
  await writeFile(join(workdir, 'evidence/shots/raw.bin'), 'changed');
  await assert.rejects(featureRecord(evidence, planned), /artifact changed after the run: shots\/raw\.bin/);
});

test('artifact paths that are not normalized and relative are refused', async (t) => {
  const { workdir, evidence } = await fixture(t);
  await put(workdir, 'outside.bin', rawBytes);
  const paths = [
    '', '.', '..', '../outside.bin', 'shots/../shots/raw.bin', './shots/raw.bin', 'shots//raw.bin',
    'shots/raw.bin/', '..\\outside.bin', join(workdir, 'evidence/shots/raw.bin'),
  ];
  for (const path of paths) {
    await assert.rejects(featureRecord(withArtifact(evidence, path), planned), /artifact path is not allowed/, path);
  }
});

test('a directory is not an artifact', async (t) => {
  const { evidence } = await fixture(t);
  await assert.rejects(featureRecord(withArtifact(evidence, 'shots'), planned), /not a regular file/);
});

test('links inside evidence or in place of it are refused even when the bytes match', posixOnly, async (t) => {
  const { root, workdir, evidence } = await fixture(t);
  await put(root, 'elsewhere/raw.bin', rawBytes);
  await symlink(join(root, 'elsewhere/raw.bin'), join(workdir, 'evidence/linked.bin'));
  await symlink(join(workdir, 'evidence/shots/raw.bin'), join(workdir, 'evidence/inner.bin'));
  await symlink(join(root, 'elsewhere'), join(workdir, 'evidence/linked-dir'));
  for (const path of ['linked.bin', 'inner.bin', 'linked-dir/raw.bin']) {
    await assert.rejects(featureRecord(withArtifact(evidence, path), planned), /not a regular file/, path);
  }

  await rename(join(workdir, 'evidence'), join(root, 'moved'));
  await symlink(join(root, 'moved'), join(workdir, 'evidence'));
  await assert.rejects(featureRecord(evidence, planned), /not a regular file/);
});

test('a second link outside evidence is refused even when the bytes match', posixOnly, async (t) => {
  const { root, workdir, evidence } = await fixture(t);
  const artifact = join(workdir, 'evidence/shots/raw.bin');
  const outside = join(root, 'outside.bin');
  await put(root, 'outside.bin', rawBytes);

  await rm(artifact);
  await copyFile(outside, artifact);
  assert.deepEqual((await featureRecord(evidence, planned)).artifacts, [{ path: 'shots/raw.bin', bytes: rawBytes }]);

  await rm(artifact);
  await link(outside, artifact);
  await assert.rejects(featureRecord(evidence, planned), /artifact has more than one link: shots\/raw\.bin/);
});

test('a link added while an artifact is read is refused', posixOnly, async (t) => {
  const { root, workdir, evidence } = await fixture(t);
  const artifact = join(workdir, 'evidence/shots/raw.bin');
  const handle = await open(artifact);
  const prototype: Pick<typeof handle, 'readFile'> = Object.getPrototypeOf(handle);
  await handle.close();
  const read = prototype.readFile;
  t.mock.method(prototype, 'readFile', async function (this: typeof handle) {
    const bytes = await read.call(this);
    await link(artifact, join(root, 'late.bin'));
    return bytes;
  });

  await assert.rejects(featureRecord(evidence, planned), /artifact has more than one link: shots\/raw\.bin/);
});

test('a working directory reached through a linked prefix is read', posixOnly, async (t) => {
  const { root, evidence } = await fixture(t);
  await symlink(root, join(root, 'alias'));

  const record = await featureRecord({ ...evidence, workdir: join(root, 'alias', 'feature run') }, planned);

  assert.deepEqual(record.artifacts, [{ path: 'shots/raw.bin', bytes: rawBytes }]);
});
