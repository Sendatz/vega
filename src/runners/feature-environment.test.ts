import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { featureEnvironment } from './feature-environment.js';

const featureDir = join('fixture-root', 'feature');
const workdir = join(featureDir, 'work');
const tmpDir = join(featureDir, 'tmp');
const evidenceDir = join(featureDir, 'evidence');
const serviceEvidenceDir = join(featureDir, 'service-evidence');
const observedPath = join(evidenceDir, 'observed.json');

const input = {
  featureDir,
  tree: join(featureDir, 'tree'),
  baseSha: 'fixture-base',
  headSha: 'fixture-head',
  featureId: 'fixture-feature',
  scenario: 'fixture scenario',
  port: 4321,
  envTemplate: undefined,
  path: 'fixture-bin',
} as const;

const managed = {
  HOME: workdir,
  TMPDIR: tmpDir,
  SVEGA_REPO_ROOT: join(featureDir, 'tree'),
  SVEGA_BASE_SHA: 'fixture-base',
  SVEGA_HEAD_SHA: 'fixture-head',
  SVEGA_FEATURE_ID: 'fixture-feature',
  SVEGA_SCENARIO: 'fixture scenario',
  SVEGA_WORKDIR: workdir,
  SVEGA_TMP_DIR: tmpDir,
  SVEGA_DB_PATH: join(tmpDir, 'state.db'),
  SVEGA_PORT: '4321',
  SVEGA_EVIDENCE_DIR: evidenceDir,
};

test('featureEnvironment derives distinct paths and the three environment maps', () => {
  const env = { PATH: 'fixture-bin', ...managed };

  assert.deepEqual(featureEnvironment(input), {
    workdir,
    tmpDir,
    evidenceDir,
    serviceEvidenceDir,
    observedPath,
    env,
    serviceEnv: { ...env, SVEGA_EVIDENCE_DIR: serviceEvidenceDir },
    exerciseEnv: { ...env, SVEGA_OBSERVED_JSON: observedPath },
  });
  assert.equal(new Set([workdir, tmpDir, evidenceDir, serviceEvidenceDir, observedPath]).size, 5);
});

test('featureEnvironment omits PATH and empties the scenario when both are undefined', () => {
  const { env, serviceEnv, exerciseEnv } = featureEnvironment({ ...input, scenario: undefined, path: undefined });
  const expected = { ...managed, SVEGA_SCENARIO: '' };

  assert.deepEqual(env, expected);
  assert.deepEqual(serviceEnv, { ...expected, SVEGA_EVIDENCE_DIR: serviceEvidenceDir });
  assert.deepEqual(exerciseEnv, { ...expected, SVEGA_OBSERVED_JSON: observedPath });
});

test('featureEnvironment lets a trusted template set PATH and extras but no managed or reserved key', () => {
  const envTemplate = Object.freeze({
    ...Object.fromEntries(Object.keys(managed).map((key) => [key, 'hostile'])),
    PATH: 'template-bin',
    FIXTURE_EXTRA: 'kept',
    SVEGA_OBSERVED_JSON: 'hostile',
    SVEGA_SIGNING_KEY: 'hostile',
    SVEGA_VERIFIER_SIGNING_KEY: 'hostile',
    SVEGA_ROOT_SIGNING_KEY: 'hostile',
    SVEGA_EXPECTED_JSON: 'hostile',
    SVEGA_BEFORE_JSON: 'hostile',
  });
  const env = { PATH: 'template-bin', FIXTURE_EXTRA: 'kept', ...managed };

  for (const path of ['fixture-bin', undefined]) {
    const result = featureEnvironment({ ...input, envTemplate, path });

    assert.deepEqual(result.env, env);
    assert.deepEqual(result.serviceEnv, { ...env, SVEGA_EVIDENCE_DIR: serviceEvidenceDir });
    assert.deepEqual(result.exerciseEnv, { ...env, SVEGA_OBSERVED_JSON: observedPath });
  }
});
