import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { VerifyDriverSpec } from '../types.js';
import { requiredArtifacts } from './feature-artifacts.js';
import { featureEnvironment } from './feature-environment.js';
import { runFeatureExercise } from './feature-exercise.js';
import { artifactFailures } from './retained-artifacts.js';

const oracle = { expected: false, before: { value: null } };
const failure = "process.stderr.write('failed'); process.exitCode = 1;";
const exitReason = 'Exercise exited with 1: failed';
const trace = { path: 'run.log', sha256: createHash('sha256').update('exercise').digest('hex') };

async function fixture(t: TestContext, source: string) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'feature exercise-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = join(root, 'tree');
  const environment = featureEnvironment({
    featureDir: root, tree, baseSha: 'base', headSha: 'head', featureId: 'demo',
    scenario: 'example', port: 1, envTemplate: undefined, path: dirname(process.execPath),
  });
  for (const dir of [tree, environment.workdir, environment.tmpDir, environment.evidenceDir, environment.serviceEvidenceDir]) {
    await mkdir(dir, { mode: 0o700 });
  }
  await writeFile(join(tree, 'exercise.cjs'), `
    const fs = require('node:fs');
    const dir = process.env.SVEGA_EVIDENCE_DIR;
    const observed = process.env.SVEGA_OBSERVED_JSON;
    const log = require('node:path').join(dir, 'run.log');
    ${source}
  `);
  const driver: VerifyDriverSpec = { id: 'example', kind: 'cli', exercise: 'node exercise.cjs', evidenceGlob: ['*.log'] };
  return { tree, environment, driver, oracle };
}

test('clears stale exercise files before launch and leaves service evidence intact', async (t) => {
  const input = await fixture(t, "if (fs.readdirSync(dir).length) process.exitCode = 2;");
  const { evidenceDir, observedPath, serviceEvidenceDir } = input.environment;
  await writeFile(observedPath, 'false');
  await writeFile(join(evidenceDir, 'old.log'), 'old');
  const service = join(serviceEvidenceDir, 'service.log');
  await writeFile(service, 'running');

  const result = await runFeatureExercise(input);

  assert.equal(result.step?.exitCode, 0);
  assert.deepEqual(result.reasons, ['Exercise did not write observed JSON.']);
  assert.equal('observed' in result, false);
  assert.deepEqual(result.artifacts, []);
  assert.equal(await readFile(service, 'utf8'), 'running');
});

test('retains an exact approved null, the exit failure and the digest before later changes', async (t) => {
  const input = await fixture(t, `
    fs.writeFileSync(observed, 'null');
    fs.writeFileSync(log, 'exercise');
    ${failure}
  `);

  const result = await runFeatureExercise(input);
  await writeFile(join(input.environment.evidenceDir, trace.path), 'teardown');

  assert.equal(result.step?.exitCode, 1);
  assert.deepEqual(result.reasons, [exitReason]);
  assert.equal(result.observed, null);
  assert.equal(result.matchedBefore, true);
  assert.deepEqual(result.artifacts, [trace]);
  assert.deepEqual(result.absent, []);
});

test('keeps a false observation and leaves absent artifact checks to the caller', async (t) => {
  const result = await runFeatureExercise(await fixture(t, "fs.writeFileSync(observed, 'false');"));
  assert.equal(result.step?.exitCode, 0);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.observed, false);
  assert.equal(result.matchedBefore, false);
  assert.deepEqual(result.artifacts, []);
  assert.deepEqual(result.absent, ['*.log']);
});

test('reports each glob matched only after exercise and a persistently missing file once', async (t) => {
  const input = await fixture(t, "fs.writeFileSync(observed, 'false');");
  const evidenceGlob = ['*.log', 'run.*', 'missing.txt'];
  const driver = { ...input.driver, evidenceGlob };
  const { evidenceDir } = input.environment;

  const exercised = await runFeatureExercise({ ...input, driver });
  await writeFile(join(evidenceDir, 'run.log'), 'late');
  const final = await requiredArtifacts(evidenceDir, evidenceGlob);

  assert.deepEqual(exercised.reasons, []);
  assert.deepEqual(artifactFailures(exercised, final), [
    'Required artifact is absent: missing.txt',
    'Required artifact was absent after the exercise: *.log',
    'Required artifact was absent after the exercise: run.*',
  ]);
  assert.deepEqual(exercised.absent, evidenceGlob);
});

test('retains exit 1 and rejects malformed JSON, invalid UTF-8 and unrelated observations', async (t) => {
  for (const [bytes, reason, value] of [
    ["'{'", 'Observed JSON is malformed.', undefined],
    ['Buffer.from([34, 255, 34])', 'Observed JSON is malformed.', undefined],
    ["'false'", 'Observed JSON does not match the approved before observation.', false],
  ] as const) {
    const input = await fixture(t, `fs.writeFileSync(observed, ${bytes}); ${failure}`);
    const result = await runFeatureExercise(input);
    assert.equal(result.step?.exitCode, 1);
    assert.deepEqual(result.reasons, [exitReason, reason]);
    assert.equal(result.observed, value);
    assert.equal(result.matchedBefore, false);
  }
});

test('a read error keeps the step and artifact and is distinct from missing JSON', async (t) => {
  const input = await fixture(t, `fs.mkdirSync(observed); fs.writeFileSync(log, 'exercise'); ${failure}`);
  const result = await runFeatureExercise(input);

  assert.equal(result.step?.exitCode, 1);
  assert.equal(result.reasons[0], exitReason);
  assert.match(result.reasons[1] ?? '', /EISDIR/);
  assert.equal(result.reasons.length, 2);
  assert.equal(result.matchedBefore, false);
  assert.deepEqual(result.artifacts, [trace]);
});

test('an ineligible exit skips observation reads and still captures evidence', async (t) => {
  const input = await fixture(t, `fs.mkdirSync(observed); fs.writeFileSync(log, 'exercise'); ${failure}`);
  const result = await runFeatureExercise({ ...input, oracle: { expected: false } });

  assert.deepEqual(result.reasons, [exitReason]);
  assert.deepEqual(result.artifacts, [trace]);
});

test('a scan error preserves the step and observation but disqualifies an approved failure', async (t) => {
  const input = await fixture(t, `
    fs.writeFileSync(observed, 'null');
    fs.rmdirSync(dir);
    fs.writeFileSync(dir, 'not a directory');
    ${failure}
  `);
  const observedPath = join(input.environment.workdir, 'observed.json');
  const exerciseEnv = { ...input.environment.exerciseEnv, SVEGA_OBSERVED_JSON: observedPath };
  const environment = { ...input.environment, observedPath, exerciseEnv };

  const result = await runFeatureExercise({ ...input, environment });

  assert.equal(result.step?.exitCode, 1);
  assert.equal(result.observed, null);
  assert.equal(result.reasons[0], exitReason);
  assert.match(result.reasons[1] ?? '', /ENOTDIR/);
  assert.equal(result.matchedBefore, false);
  assert.deepEqual(result.artifacts, []);
  assert.deepEqual(result.absent, []);
});
