import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { VerifyDriverSpec } from '../types.js';
import { featureEnvironment } from './feature-environment.js';
import { runFeatureSession } from './feature-session.js';

const baseline = {
  operation: 'baseline' as const,
  oracle: { expected: false, before: { value: null } },
};
const failure = 'Exercise exited with 1: failed';

function artifact(path: string, content: string) {
  return { path, sha256: createHash('sha256').update(content).digest('hex') };
}

async function fixture(t: TestContext, commands: Partial<VerifyDriverSpec> = {}) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'feature session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = join(root, 'tree');
  const environment = featureEnvironment({
    featureDir: root, tree, baseSha: 'base', headSha: 'head', featureId: 'demo',
    scenario: 'example', port: 0, envTemplate: undefined, path: dirname(process.execPath),
  });
  for (const dir of [tree, environment.workdir, environment.tmpDir, environment.evidenceDir, environment.serviceEvidenceDir]) {
    await mkdir(dir, { mode: 0o700 });
  }
  await writeFile(join(tree, 'exercise.cjs'), `
    const fs = require('node:fs');
    const before = process.argv[2] === 'baseline';
    fs.appendFileSync('calls', 'x');
    fs.writeFileSync(process.env.SVEGA_OBSERVED_JSON, before ? 'null' : 'false');
    fs.writeFileSync(require('node:path').join(process.env.SVEGA_EVIDENCE_DIR, 'run.log'), 'exercise');
    if (before) {
      process.stderr.write('failed');
      process.exitCode = 1;
    }
  `);
  const driver: VerifyDriverSpec = {
    id: 'demo', kind: 'cli', exercise: 'node exercise.cjs', evidenceGlob: ['run.log'], ...commands,
  };
  return { tree, environment, driver, operation: 'change' as const, oracle: { expected: false } };
}

test('keeps the baseline assessment and compares exercise evidence with the files left by teardown', async (t) => {
  const input = await fixture(t, {
    exercise: 'node exercise.cjs baseline',
    teardown: 'node teardown.cjs',
    evidenceGlob: ['run.log', 'late.log', 'missing.log'],
  });
  await writeFile(join(input.tree, 'teardown.cjs'), `
    const write = (name, value) => require('node:fs').writeFileSync(
      require('node:path').join(process.env.SVEGA_EVIDENCE_DIR, name), value);
    write('observed.json', 'false');
    write('run.log', 'changed');
    write('late.log', 'late');
    process.stderr.write('busy');
    process.exitCode = 3;
  `);

  const result = await runFeatureSession({ ...input, ...baseline });

  assert.equal(result.steps.exercise?.exitCode, 1);
  assert.equal(result.steps.teardown?.exitCode, 3);
  assert.equal(result.observed, null);
  assert.equal(result.matchedBefore, true);
  assert.deepEqual(result.reasons, [
    failure,
    'Teardown exited with 3: busy',
    'Required artifact is absent: missing.log',
    'Required artifact was absent after the exercise: late.log',
    'Required artifact changed after the exercise: run.log',
  ]);
  assert.deepEqual(result.artifacts, [artifact('run.log', 'changed'), artifact('late.log', 'late')]);
});

test('runs a ready change once and keeps all steps, a false observation and the retained digest', async (t) => {
  const input = await fixture(t, {
    start: 'node -e "setInterval(() => {}, 1000)"',
    diagnose: 'node -e "process.exit(0)"',
    teardown: 'node -e "process.exit(0)"',
  });
  const result = await runFeatureSession(input);

  assert.equal(await readFile(join(input.tree, 'calls'), 'utf8'), 'x');
  assert.equal(result.steps.start?.command, input.driver.start);
  assert.equal(result.steps.diagnose?.exitCode, 0);
  assert.equal(result.steps.exercise?.exitCode, 0);
  assert.equal(result.steps.teardown?.exitCode, 0);
  assert.equal(result.observed, false);
  assert.equal(result.matchedBefore, false);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.artifacts, [artifact('run.log', 'exercise')]);
});

test('failed readiness keeps teardown evidence and skips both the exercise and artifact checks', async (t) => {
  const input = await fixture(t, {
    diagnose: "node -e \"process.stderr.write('offline'); process.exitCode = 2\"",
    teardown: "node -e \"process.stderr.write('busy'); process.exitCode = 3\"",
  });
  const result = await runFeatureSession(input);

  await assert.rejects(readFile(join(input.tree, 'calls')), { code: 'ENOENT' });
  assert.equal(result.steps.diagnose?.exitCode, 2);
  assert.equal(result.steps.teardown?.exitCode, 3);
  assert.equal('exercise' in result.steps, false);
  assert.equal('observed' in result, false);
  assert.equal(result.matchedBefore, false);
  assert.deepEqual(result.reasons, ['Diagnose failed: offline', 'Teardown exited with 3: busy']);
  assert.deepEqual(result.artifacts, []);
});

test('a failed final scan keeps the assessment and earlier failures but returns no unverified digest', async (t) => {
  const input = await fixture(t, { exercise: 'node exercise.cjs baseline', teardown: 'node teardown.cjs' });
  await writeFile(join(input.tree, 'teardown.cjs'), `
    const fs = require('node:fs');
    const dir = process.env.SVEGA_EVIDENCE_DIR;
    fs.renameSync(dir, dir + '-saved');
    fs.writeFileSync(dir, 'not a directory');
    process.stderr.write('busy');
    process.exitCode = 3;
  `);
  const result = await runFeatureSession({ ...input, ...baseline });

  assert.equal(result.steps.exercise?.exitCode, 1);
  assert.equal(result.steps.teardown?.exitCode, 3);
  assert.equal(result.observed, null);
  assert.equal(result.matchedBefore, true);
  assert.deepEqual(result.reasons.slice(0, 2), [failure, 'Teardown exited with 3: busy']);
  assert.match(result.reasons[2] ?? '', /^Artifact check failed: ENOTDIR/);
  assert.deepEqual(result.artifacts, []);
});

test('an exercise setup error does not trigger a final scan without an exercise step', async (t) => {
  const input = await fixture(t);
  const environment = { ...input.environment, evidenceDir: join(input.tree, 'missing', 'evidence') };
  const result = await runFeatureSession({ ...input, environment });

  assert.deepEqual(result.steps, {});
  assert.equal(result.reasons.length, 1);
  assert.match(result.reasons[0] ?? '', /^Driver run failed: ENOENT/);
  assert.deepEqual(result.artifacts, []);
  assert.equal('observed' in result, false);
  assert.equal(result.matchedBefore, false);
});
