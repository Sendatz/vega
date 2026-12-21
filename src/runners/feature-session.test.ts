import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { runFeatureSession } from './feature-session.js';
import { artifact, baseline, failure, fixture } from './feature-session.test.fixture.js';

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
