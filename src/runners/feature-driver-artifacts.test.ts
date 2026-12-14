import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { VerifyDriverSpec } from '../types.js';
import { runFeatureDrivers } from './feature-driver.js';
import { featureDriverFixture } from './feature-driver.test.fixture.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';

const posixOnly = { skip: process.platform === 'win32' };
const digest = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function artifactRunner(t: TestContext) {
  const options = await featureDriverFixture(t);
  const entry = options.featureMap.find(({ id }) => id === 'pay-cli');
  const cli = options.drivers.find(({ id }) => id === 'cli');
  assert.ok(entry && cli);
  return async (driver: Partial<VerifyDriverSpec>, expected = '{"answer":"42"}') => {
    const report = await runFeatureDrivers({
      ...options, featureMap: [{ ...entry, required: true }], drivers: [{ ...cli, ...driver }],
      expected: { [entry.id]: expected },
    });
    assert.equal(report.features.length, 1);
    const [evidence] = report.features;
    assert.ok(evidence?.workdir, JSON.stringify(evidence?.reasons));
    assert.equal(evidence.status, report.status);
    assert.equal(evidence.status, evidence.reasons.length === 0 ? 'pass' : 'fail');
    assert.equal(evidence.steps.exercise?.exitCode, 0);
    if (driver.teardown !== undefined) assert.equal(evidence.steps.teardown?.exitCode, 0);
    for (const { path, sha256 } of evidence.artifacts) {
      assert.equal(sha256, digest(await readFile(join(evidence.workdir, 'evidence', path))), path);
    }
    return evidence;
  };
}

test('an absent required artifact fails an otherwise matching run', async (t) => {
  const artifacts = await artifactRunner(t);
  const evidence = await artifacts({ evidenceGlob: ['env.json', 'screens/*.png'] });
  assert.equal(evidence.status, 'fail');
  assert.deepEqual(evidence.reasons, ['Required artifact is absent: screens/*.png']);
  assert.deepEqual(evidence.observed, { answer: '42' });
  assert.deepEqual(evidence.artifacts.map(({ path }) => path), ['env.json']);
});

test('artifact globs support ranges, negation, and anchored directories without following links', async (t) => {
  const artifacts = await artifactRunner(t);
  const exercise = [
    'cd "$SVEGA_EVIDENCE_DIR"', 'mkdir -p shots/deep', 'echo 1 > page-1.html', 'echo a > page-a.html',
    'echo x > shots/deep/s1.png', "echo r > 'report[1].json'", 'echo o > "$SVEGA_TMP_DIR/outside.txt"',
    'ln -s "$SVEGA_TMP_DIR/outside.txt" link-1.txt', 'ln -s "$SVEGA_TMP_DIR" linked',
    `printf 'true' > "$SVEGA_OBSERVED_JSON"`,
  ].join(' && ');
  const run = (evidenceGlob: readonly string[]) => artifacts({ kind: 'custom', exercise, evidenceGlob }, 'true');
  const matched: readonly (readonly [string, readonly string[]])[] = [
    ['page-[0-9].html', ['page-1.html']],
    ['page-[!0-9].html', ['page-a.html']],
    ['page-?.html', ['page-1.html', 'page-a.html']],
    ['**/s[0-9].png', ['shots/deep/s1.png']],
    ['report[1].json', ['report[1].json']],
  ];
  for (const [glob, paths] of matched) {
    const evidence = await run([glob]);
    assert.equal(evidence.status, 'pass', `${glob} ${JSON.stringify(evidence.reasons)}`);
    assert.deepEqual(evidence.artifacts.map(({ path }) => path).sort(), paths, glob);
  }
  const unmatched = [
    'page-[2-9].html', 'page-[9-0].html', 's1.png', '*.png', 'deep/s1.png',
    '../tmp/outside.txt', 'link-[0-9].txt', 'linked/*.txt',
  ];
  const evidence = await run(unmatched);
  assert.deepEqual(evidence.reasons, unmatched.map((glob) => `Required artifact is absent: ${glob}`));
  assert.deepEqual(evidence.artifacts, []);
});

test('a literal backslash in a POSIX filename never stands in for a directory', posixOnly, async (t) => {
  const artifacts = await artifactRunner(t);
  const exercise = [
    'cd "$SVEGA_EVIDENCE_DIR"', `echo f > 'shots\\page-1.html'`, `mkdir 'a\\b'`, `echo n > 'a\\b/page-2.html'`,
    `printf 'true' > "$SVEGA_OBSERVED_JSON"`,
  ].join(' && ');
  const run = (evidenceGlob: readonly string[], script = exercise) =>
    artifacts({ kind: 'custom', exercise: script, evidenceGlob }, 'true');
  const unmatched = [
    'shots/page-1.html', 'shots/page-[0-9].html', 'a/b/page-2.html', 'a/b/page-?.html',
    '**/page-2.html/x', 'b/page-2.html',
  ];
  const flat = await run(unmatched);
  assert.deepEqual(flat.reasons, unmatched.map((glob) => `Required artifact is absent: ${glob}`));
  assert.deepEqual(flat.artifacts, []);
  const literal = await run(['shots\\page-1.html', 'a\\b/page-2.html']);
  assert.equal(literal.status, 'pass', JSON.stringify(literal.reasons));
  assert.deepEqual(literal.artifacts.map(({ path }) => path).sort(), ['a\\b/page-2.html', 'shots\\page-1.html']);
  const inPlace = await run(['*.html', '**/page-2.html']);
  assert.equal(inPlace.status, 'pass', JSON.stringify(inPlace.reasons));
  assert.deepEqual(inPlace.artifacts.map(({ path }) => path).sort(), ['a\\b/page-2.html', 'shots\\page-1.html']);
  const nested = await run(
    ['shots/page-1.html', 'shots/page-[0-9].html'],
    `mkdir "$SVEGA_EVIDENCE_DIR/shots" && echo t > "$SVEGA_EVIDENCE_DIR/shots/page-1.html" && ${exercise}`,
  );
  assert.equal(nested.status, 'pass', JSON.stringify(nested.reasons));
  assert.deepEqual(nested.artifacts.map(({ path }) => path), ['shots/page-1.html']);
});

test('artifact globs treat evidence paths as root-relative with literal backslashes', posixOnly, async (t) => {
  const artifacts = await artifactRunner(t);
  const flat = `echo f > "$SVEGA_EVIDENCE_DIR"/'shots\\page-1.html'`;
  const nested = 'mkdir "$SVEGA_EVIDENCE_DIR/shots" && echo n > "$SVEGA_EVIDENCE_DIR/shots/page-1.html"';
  const driveLike = 'mkdir -p "$SVEGA_EVIDENCE_DIR/C:/shots" && echo d > "$SVEGA_EVIDENCE_DIR/C:/shots/page-1.html"';
  const run = (writes: readonly string[], glob: string) => {
    const exercise = [...writes, `printf 'true' > "$SVEGA_OBSERVED_JSON"`].join(' && ');
    return artifacts({ kind: 'custom', exercise, evidenceGlob: [glob] }, 'true');
  };
  const matched: readonly (readonly [readonly string[], string, string])[] = [
    [[flat, nested], 'shots\\page-1.html', 'shots\\page-1.html'],
    [[flat, nested], 'shots/page-[0-9].html', 'shots/page-1.html'],
    [[flat], 'shots\\page-[0-9].html', 'shots\\page-1.html'],
    [[flat], 'shots\\page-?.html', 'shots\\page-1.html'],
    [[flat], 'shots[\\]page-1.html', 'shots\\page-1.html'],
    [[flat], './shots*.html', 'shots\\page-1.html'],
    [[driveLike], '**/page-[0-9].html', 'C:/shots/page-1.html'],
    [[driveLike], 'C:/shots/page-[0-9].html', 'C:/shots/page-1.html'],
  ];
  for (const [writes, glob, path] of matched) {
    const evidence = await run(writes, glob);
    assert.equal(evidence.status, 'pass', `${glob} ${JSON.stringify(evidence.reasons)}`);
    assert.deepEqual(evidence.artifacts.map((artifact) => artifact.path), [path], glob);
  }
  const unmatched: readonly (readonly [readonly string[], string])[] = [
    [[nested], 'shots\\page-1.html'],
    [[nested], 'shots\\page-[0-9].html'],
    [[flat], 'shots/page-[0-9].html'],
    [[driveLike], 'page-[0-9].html'],
    [[driveLike], 'shots/page-[0-9].html'],
    [[flat], 'shots\\page-[\\-z].html'],
  ];
  for (const [writes, glob] of unmatched) {
    const evidence = await run(writes, glob);
    assert.deepEqual(evidence.reasons, [`Required artifact is absent: ${glob}`], glob);
    assert.deepEqual(evidence.artifacts, [], glob);
  }
});

test('required artifacts must survive teardown unchanged', async (t) => {
  const artifacts = await artifactRunner(t);
  const run = (teardown: string, expected?: string) => artifacts({ teardown }, expected);
  const moved = await run('mv "$SVEGA_EVIDENCE_DIR/env.json" "$SVEGA_TMP_DIR/archived.json"');
  assert.equal(moved.status, 'fail');
  assert.deepEqual(moved.reasons, [
    'Required artifact is absent: env.json', 'Required artifact was removed after the exercise: env.json',
  ]);
  assert.deepEqual(moved.artifacts, []);
  const damaged = await run('echo tampered >> "$SVEGA_EVIDENCE_DIR/env.json"');
  assert.deepEqual(damaged.reasons, ['Required artifact changed after the exercise: env.json']);
  assert.deepEqual(damaged.artifacts.map(({ path }) => path), ['env.json']);
  const removed = await run('rm -rf "$SVEGA_EVIDENCE_DIR"', '{"answer":"0"}');
  assert.deepEqual(removed.artifacts, []);
  assert.deepEqual(removed.reasons, [
    'Observed JSON does not match the expected value.', 'Required artifact is absent: env.json',
    'Required artifact was removed after the exercise: env.json',
  ]);
});

test('teardown alone cannot satisfy a required artifact glob', async (t) => {
  const run = await artifactRunner(t);
  const evidence = await run({
    evidenceGlob: ['screens/*.png'],
    teardown: 'mkdir "$SVEGA_EVIDENCE_DIR/screens" && printf late > "$SVEGA_EVIDENCE_DIR/screens/final.png"',
  });
  assert.equal(evidence.status, 'fail');
  assert.deepEqual(evidence.observed, { answer: '42' });
  assert.deepEqual(evidence.reasons, ['Required artifact was absent after the exercise: screens/*.png']);
  assert.deepEqual(evidence.artifacts, [{ path: 'screens/final.png', sha256: digest('late') }]);
});
