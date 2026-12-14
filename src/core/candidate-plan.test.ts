import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackOrigin } from '../types.js';
import { planCandidateFeatures, type CandidatePlanOptions } from './candidate-plan.js';

type Entry = CandidatePlanOptions['featureMap'][number];
type Driver = CandidatePlanOptions['drivers'][number];

const trusted: PackOrigin = { packId: 'trusted', scope: 'repo' };
const untrusted: PackOrigin = { packId: 'untrusted', scope: 'repo' };

const driver: Driver = {
  id: 'cli', kind: 'cli', exercise: 'exercise-app', origin: trusted,
  envTemplate: { SVEGA_EXPECTED_JSON: '{"state":"fixed"}' },
};

function feature(id: string, coveredFiles: readonly string[], overrides: Partial<Entry> = {}): Entry {
  return { id, coveredFiles: [...coveredFiles], driverId: 'cli', required: true, origin: trusted, ...overrides };
}

const app = feature('app', ['src']);
const signingKey = 'signing-key-must-stay-private';

function options(overrides: Partial<CandidatePlanOptions> = {}): CandidatePlanOptions {
  return {
    featureMap: [app], drivers: [driver], isTrusted: (origin) => origin.packId === 'trusted', bug: false,
    ownerId: 'owner', verifierId: 'verifier', signingKey, policyDigest: 'a'.repeat(64), ...overrides,
  };
}

function planned(entry: Entry): unknown {
  return {
    entry, driver,
    requirement: { featureId: entry.id, driverId: 'cli', expected: '{"state":"fixed"}', command: 'exercise-app' },
  };
}

const keyReason = 'A signing key is required.';
const identityReason = 'Owner and verifier must be two named identities.';
const digestReason = 'A SHA-256 policy digest is required.';
const mapReason = 'No feature map is defined.';
const pathsReason = 'The candidate changes no paths.';
const mismatchReason = 'Required features differ between the reviewed change and the candidate checkout.';
const duplicateReason = 'A required feature id is listed more than once.';

test('accepts a change that one required feature covers on both sides', () => {
  assert.deepEqual(planCandidateFeatures(['src/a.ts'], ['src/b.ts'], options()), {
    features: [planned(app)], requiredFeatures: ['app'], uncoveredPaths: [], reasons: [],
  });
});

test('refuses an empty map and no change', () => {
  assert.deepEqual(planCandidateFeatures([], [], options({ featureMap: [] })), {
    features: [], requiredFeatures: [], uncoveredPaths: [], reasons: [mapReason, pathsReason],
  });
});

test('refuses a feature touched only by the candidate checkout', () => {
  assert.deepEqual(planCandidateFeatures(['src/a.ts'], [], options()), {
    features: [planned(app)], requiredFeatures: ['app'], uncoveredPaths: [], reasons: [mismatchReason],
  });
});

test('refuses a feature touched only by the reviewed change', () => {
  assert.deepEqual(planCandidateFeatures([], ['src/a.ts'], options()), {
    features: [planned(app)], requiredFeatures: ['app'], uncoveredPaths: [], reasons: [mismatchReason],
  });
});

test('lists uncovered paths once and sorted when only an optional feature maps them', () => {
  const optional = [feature('docs', ['docs'], { required: false }), { id: 'z', coveredFiles: ['z'], driverId: 'cli', origin: trusted }];
  assert.deepEqual(
    planCandidateFeatures(['z/last', 'docs/b c.md', 'docs/a.md'], ['docs/a.md', 'z/last'], options({ featureMap: optional })),
    {
      features: [], requiredFeatures: [], uncoveredPaths: ['docs/a.md', 'docs/b c.md', 'z/last'],
      reasons: ['No required feature covers: docs/a.md, docs/b c.md, z/last'],
    },
  );
});

test('reports only the path outside every required feature', () => {
  const plan = planCandidateFeatures(['src/a.ts', 'srcx/a.ts'], ['src/a.ts'], options());
  assert.deepEqual(plan.uncoveredPaths, ['srcx/a.ts']);
  assert.deepEqual(plan.reasons, ['No required feature covers: srcx/a.ts']);
});

test('plans every required feature that shares a driver, in map order', () => {
  const second = feature('second', ['lib']);
  const first = feature('first', ['src']);
  const idle = feature('idle', ['other']);
  const paths = ['src/a.ts', 'lib/a.ts'];
  assert.deepEqual(planCandidateFeatures(paths, paths, options({ featureMap: [second, idle, first] })), {
    features: [planned(second), planned(first)], requiredFeatures: ['second', 'first'], uncoveredPaths: [], reasons: [],
  });
});

test('refuses a selected feature id that is listed twice', () => {
  const featureMap = [app, feature('app', ['lib'])];
  const paths = ['src/a.ts', 'lib/a.ts'];
  assert.deepEqual(planCandidateFeatures(paths, paths, options({ featureMap })).reasons, [duplicateReason]);
  assert.deepEqual(planCandidateFeatures(['src/a.ts'], ['src/a.ts'], options({ featureMap })).reasons, []);
});

test('requires two named identities', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['', 'verifier'], ['owner', ''], ['   ', 'verifier'], ['owner', '\t'], ['Sam', 'Sam'], [' Sam ', 'sAM'],
  ];
  for (const [ownerId, verifierId] of cases) {
    assert.deepEqual(
      planCandidateFeatures(['src/a'], ['src/a'], options({ ownerId, verifierId })).reasons, [identityReason],
      JSON.stringify([ownerId, verifierId]),
    );
  }
});

test('requires a signing key', () => {
  const { signingKey: _omitted, ...absent } = options();
  for (const input of [absent, options({ signingKey: '' }), options({ signingKey: '  ' })]) {
    assert.deepEqual(planCandidateFeatures(['src/a'], ['src/a'], input).reasons, [keyReason]);
  }
});

test('requires a lowercase SHA-256 policy digest', () => {
  for (const policyDigest of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), `${'a'.repeat(64)}\n`]) {
    assert.deepEqual(
      planCandidateFeatures(['src/a'], ['src/a'], options({ policyDigest })).reasons, [digestReason],
      JSON.stringify(policyDigest),
    );
  }
});

test('leaves a failing feature out of the plan and keeps it required', () => {
  const foreign = feature('foreign', ['src'], { origin: untrusted });
  const lost = feature('lost', ['src'], { driverId: 'gone' });
  const paths = ['src/a'];
  assert.deepEqual(planCandidateFeatures(paths, paths, options({ featureMap: [foreign, app, lost] })), {
    features: [planned(app)], requiredFeatures: ['foreign', 'app', 'lost'], uncoveredPaths: [],
    reasons: ['Feature foreign comes from a pack that is not trusted.', 'Feature lost needs exactly one driver named gone.'],
  });
  assert.deepEqual(
    planCandidateFeatures(paths, paths, options({ drivers: [{ ...driver, origin: untrusted }] })).reasons,
    ['Driver cli is not trusted.'],
  );
});

test('orders every reason and never returns the signing key', () => {
  const foreign = feature('app', ['src'], { origin: untrusted });
  const featureMap = [foreign, feature('app', ['lib'], { origin: untrusted })];
  const bad = { ownerId: 'x', verifierId: 'X', policyDigest: 'bad', featureMap };
  const plan = planCandidateFeatures(['src/a', 'loose'], ['lib/a'], options(bad));
  const notTrusted = 'Feature app comes from a pack that is not trusted.';
  assert.deepEqual(plan.reasons, [
    identityReason, digestReason, 'No required feature covers: loose', mismatchReason, duplicateReason,
    notTrusted, notTrusted,
  ]);
  assert.equal(JSON.stringify(plan).includes(signingKey), false);
  assert.equal(JSON.stringify(planCandidateFeatures(['src/a'], ['src/a'], options())).includes(signingKey), false);
  const { signingKey: _omitted, ...absent } = options(bad);
  assert.deepEqual(planCandidateFeatures([], [], { ...absent, featureMap: [] }).reasons, [
    keyReason, identityReason, digestReason, mapReason, pathsReason,
  ]);
});
