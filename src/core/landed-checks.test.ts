import assert from 'node:assert/strict';
import test from 'node:test';
import { assessLandedChecks, type LandedChecks, type PostMergeCheckRun } from './post-merge-watch.js';

function completed(name: string, conclusion: string | null): PostMergeCheckRun {
  return { name, status: 'completed', conclusion };
}

function running(name: string, status: 'queued' | 'in_progress' = 'in_progress'): PostMergeCheckRun {
  return { name, status, conclusion: null };
}

function verdict(
  status: LandedChecks['status'], failedChecks: readonly string[] = [], unprovenChecks: readonly string[] = [],
): LandedChecks {
  return { status, failedChecks, unprovenChecks };
}

test('reports CI as not proven and release as not required when there are no runs', () => {
  assert.deepEqual(assessLandedChecks({ checks: [] }), {
    ci: verdict('not-proven'),
    release: verdict('not-required'),
  });
});

test('proves every observed CI name that completed with success or neutral', () => {
  const { ci, release } = assessLandedChecks({ checks: [completed('build', 'success'), completed('lint', 'neutral')] });
  assert.deepEqual(ci, verdict('passed'));
  assert.deepEqual(release, verdict('not-required'));
});

test('keeps a required check unproven unless every run of it proves it', () => {
  const unproven: readonly (readonly PostMergeCheckRun[])[] = [
    [],
    [running('build')],
    [running('build', 'queued')],
    [completed('build', 'skipped')],
    [completed('build', null)],
    [completed('build', 'stale')],
    [{ name: 'build', status: 'in_progress', conclusion: 'success' }],
    [completed('build', 'success'), running('build')],
    [completed('build', 'neutral'), completed('build', 'skipped')],
  ];
  for (const checks of unproven) {
    assert.deepEqual(
      assessLandedChecks({ checks, expectedChecks: ['build'] }).ci,
      verdict('not-proven', [], ['build']),
      JSON.stringify(checks),
    );
  }
});

test('requires observed non-release names when no expected CI check is named', () => {
  for (const expectedChecks of [undefined, [], ['', '  ']]) {
    const { ci } = assessLandedChecks({
      checks: [completed('build', 'success'), completed('docs', 'skipped'), running('publish')],
      releaseChecks: ['publish'],
      ...(expectedChecks === undefined ? {} : { expectedChecks }),
    });
    assert.deepEqual(ci, verdict('not-proven', [], ['docs']));
  }
});

test('ignores a pending run that is not among the expected checks', () => {
  const { ci } = assessLandedChecks({
    checks: [completed('build', 'success'), running('optional')],
    expectedChecks: ['build'],
  });
  assert.deepEqual(ci, verdict('passed'));
});

test('lets a failed CI check outrank pending ones', () => {
  for (const conclusion of ['failure', 'timed_out', 'action_required', 'startup_failure', 'cancelled']) {
    const { ci } = assessLandedChecks({ checks: [completed('unit', conclusion), running('unit'), running('e2e')] });
    assert.deepEqual(ci, verdict('failed', ['unit'], ['e2e']), conclusion);
  }
});

test('fails CI for a failed run outside the expected checks', () => {
  const { ci } = assessLandedChecks({
    checks: [completed('build', 'success'), completed('extra', 'failure')],
    expectedChecks: ['build'],
  });
  assert.deepEqual(ci, verdict('failed', ['extra']));
});

test('assesses a failed release separately from CI', () => {
  assert.deepEqual(
    assessLandedChecks({
      checks: [completed('build', 'success'), completed('publish', 'failure')],
      releaseChecks: ['publish'],
    }),
    { ci: verdict('passed'), release: verdict('failed', ['publish']) },
  );
});

test('leaves CI unproven when only the named release check ran', () => {
  assert.deepEqual(
    assessLandedChecks({ checks: [completed('publish', 'success')], releaseChecks: ['publish'] }),
    { ci: verdict('not-proven'), release: verdict('passed') },
  );
  assert.deepEqual(
    assessLandedChecks({ checks: [completed('publish', 'failure')], releaseChecks: ['publish'] }),
    { ci: verdict('not-proven'), release: verdict('failed', ['publish']) },
  );
});

test('keeps a missing or skipped release check unproven', () => {
  const { release } = assessLandedChecks({
    checks: [completed('publish', 'skipped')],
    releaseChecks: ['publish', 'deploy'],
  });
  assert.deepEqual(release, verdict('not-proven', [], ['deploy', 'publish']));
});

test('sorts and deduplicates failed and unproven names without mutating the input', () => {
  const input = {
    checks: Object.freeze([
      completed('zeta', 'failure'),
      running('yak'),
      completed('alpha', 'cancelled'),
      completed('zeta', 'timed_out'),
      completed('beta', 'skipped'),
      completed('ship', 'failure'),
      completed('ship', 'failure'),
    ].map((run) => Object.freeze(run))),
    expectedChecks: Object.freeze(['yak', 'missing', 'beta', 'yak', 'zeta']),
    releaseChecks: Object.freeze(['upload', 'ship', 'notes', 'upload']),
  };
  const before = structuredClone(input);
  assert.deepEqual(assessLandedChecks(input), {
    ci: verdict('failed', ['alpha', 'zeta'], ['beta', 'missing', 'yak']),
    release: verdict('failed', ['ship'], ['notes', 'upload']),
  });
  assert.deepEqual(input, before);
});

test('rejects a name required as both an expected and a release check', () => {
  for (const checks of [[], [completed('build', 'success')], [completed('build', 'failure')]]) {
    assert.throws(
      () => assessLandedChecks({ checks, expectedChecks: ['lint', 'build'], releaseChecks: ['build'] }),
      { name: 'Error', message: /both|also/i },
      JSON.stringify(checks),
    );
  }
});

test('ignores whitespace-only release names', () => {
  for (const releaseChecks of [[''], ['  ', '\t\n']]) {
    assert.deepEqual(
      assessLandedChecks({ checks: [completed('build', 'success')], releaseChecks }),
      { ci: verdict('passed'), release: verdict('not-required') },
      JSON.stringify(releaseChecks),
    );
  }
  assert.deepEqual(
    assessLandedChecks({ checks: [completed('publish', 'success')], releaseChecks: [' ', 'publish'] }).release,
    verdict('passed'),
  );
});

test('does not treat whitespace-only entries in both lists as a shared name', () => {
  assert.deepEqual(
    assessLandedChecks({
      checks: [completed('build', 'success')], expectedChecks: ['  ', 'build'], releaseChecks: ['  '],
    }),
    { ci: verdict('passed'), release: verdict('not-required') },
  );
});

test('matches required names exactly, including case and spaces', () => {
  assert.deepEqual(
    assessLandedChecks({
      checks: [completed('unit tests', 'success'), completed('Publish', 'success')],
      expectedChecks: ['unit tests', 'Unit Tests', ' unit tests '],
      releaseChecks: ['publish'],
    }),
    { ci: verdict('not-proven', [], [' unit tests ', 'Unit Tests']), release: verdict('not-proven', [], ['publish']) },
  );
});
