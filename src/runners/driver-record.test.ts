import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { PlannedFeature } from '../core/feature-plan.js';
import type { FeatureDriverEvidence } from './driver-evidence.js';
import { featureRecord } from './driver-record.js';

const posixOnly = { skip: process.platform === 'win32' };
const command = 'node exercise.mjs';
const stdoutSha256 = 'a'.repeat(64);
const stderrSha256 = 'b'.repeat(64);
const rawBytes = Buffer.from([0xff, 0xfe, 0x00, 0x0d, 0x0a, 0x80]);
const origin = { packId: 'fixture', scope: 'org' } as const;

const planned: PlannedFeature = {
  entry: { id: 'checkout', driverId: 'web', scenario: 'guest', coveredFiles: ['src/**'], required: true, origin },
  driver: { id: 'web', kind: 'web', exercise: command, origin },
  requirement: { featureId: 'checkout', driverId: 'web', scenario: 'guest', expected: '{"a":1,"b":2}', command },
};

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fixtureRoot(t: TestContext): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'driver-record-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function put(root: string, path: string, bytes: Uint8Array): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), bytes);
}

interface Fixture {
  readonly root: string;
  readonly workdir: string;
  readonly evidence: FeatureDriverEvidence;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = await fixtureRoot(t);
  const workdir = join(root, 'feature run');
  await put(workdir, 'evidence/observed.json', Buffer.from('{"b":2,"a":1}'));
  await put(workdir, 'evidence/shots/raw.bin', rawBytes);
  const evidence: FeatureDriverEvidence = {
    featureId: 'checkout',
    required: true,
    scenario: 'guest',
    driverId: 'web',
    status: 'pass',
    reasons: [],
    observed: { b: 2, a: 1 },
    workdir,
    steps: { exercise: { command, exitCode: 0, timedOut: false, stdoutSha256, stderrSha256 } },
    artifacts: [{ path: 'shots/raw.bin', sha256: sha256(rawBytes) }],
  };
  return { root, workdir, evidence };
}

function withArtifact(evidence: FeatureDriverEvidence, path: string, bytes: Uint8Array = rawBytes): FeatureDriverEvidence {
  return { ...evidence, artifacts: [{ path, sha256: sha256(bytes) }] };
}

function withExercise(
  evidence: FeatureDriverEvidence, fields: Partial<NonNullable<FeatureDriverEvidence['steps']['exercise']>>,
): FeatureDriverEvidence {
  const exercise = { command, exitCode: 0, timedOut: false, stdoutSha256, stderrSha256, ...fields };
  return { ...evidence, steps: { exercise } };
}

async function snapshot(root: string): Promise<readonly string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Promise.all(entries.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    const { mode, mtimeMs } = await lstat(path);
    const content = entry.isFile() ? sha256(await readFile(path)) : entry.isSymbolicLink() ? await readlink(path) : '';
    return `${relative(root, path)} ${mode} ${mtimeMs} ${content}`;
  })).then((lines) => lines.sort());
}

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

test('a pipe is refused without being opened', posixOnly, async (t) => {
  const { workdir, evidence } = await fixture(t);
  const pipe = join(workdir, 'evidence/pipe');
  execFileSync('mkfifo', [pipe]);
  const release = setTimeout(() => void writeFile(pipe, rawBytes), 5_000);
  t.after(() => clearTimeout(release));
  await assert.rejects(featureRecord(withArtifact(evidence, 'pipe'), planned), /not a regular file/);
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
