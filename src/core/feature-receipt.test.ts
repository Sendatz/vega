import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createFeatureReceipt, hashFeatureArtifacts, verifyFeatureReceipt,
  type FeatureArtifact, type FeatureArtifactBytes, type FeatureFailureObservation, type FeatureObservation, type FeatureReceiptExpectation, type FeatureRecord, type FeatureRequirement,
  type FeatureResult,
} from './feature-receipt.js';

const signingKey = 'receipt-key';
const bytes = (value: string): Uint8Array => Buffer.from(value);
const exportRequirement: FeatureRequirement = {
  featureId: 'export', driverId: 'cli', expected: 'file written', command: 'app export --token s3cret',
};
const exportRecord: FeatureRecord = {
  featureId: 'export',
  driverId: 'cli',
  expected: 'file written',
  observed: 'file written',
  command: 'app export --token s3cret',
  exitCode: 0,
  stdoutSha256: '1'.repeat(64),
  stderrSha256: '2'.repeat(64),
  artifacts: [{ path: 'out/b.csv', bytes: bytes('b') }, { path: 'out/a.csv', bytes: bytes('a') }],
};
const observation = hashFeatureArtifacts<FeatureObservation>(exportRecord);
const revision = {
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  trunkSha: 'c'.repeat(40),
  candidateTreeSha: 'd'.repeat(40),
  policyDigest: 'e'.repeat(64),
  ownerId: 'builder-1',
  verifierId: 'reviewer-1',
};
const input = { ...revision, features: [observation] };
const expected: FeatureReceiptExpectation = {
  ...revision, required: [exportRequirement], records: [exportRecord], unattended: true, signingKey,
};

function withRecords(...records: FeatureRecord[]): FeatureReceiptExpectation {
  return { ...expected, records };
}

function failureOf(candidate: unknown, expectation = expected): string | undefined {
  const result = verifyFeatureReceipt(candidate, expectation);
  return result.valid ? undefined : result.failure;
}

test('a signed receipt verifies after a JSON round trip with reordered keys', () => {
  const receipt = createFeatureReceipt({ ...input, signingKey });
  const stored: unknown = JSON.parse(JSON.stringify({
    proof: receipt.proof, body: Object.fromEntries(Object.entries(receipt.body).reverse()),
  }));
  assert.deepEqual(verifyFeatureReceipt(stored, expected), { valid: true, receipt });
});

test('the receipt holds digests instead of command or result text', () => {
  const serialized = JSON.stringify(createFeatureReceipt({ ...input, signingKey }));
  for (const value of ['s3cret', 'file written', signingKey]) assert.equal(serialized.includes(value), false, value);
});

test('unattended verification rejects absent keys, bad signatures, edits, and malformed input', () => {
  const receipt = createFeatureReceipt({ ...input, signingKey });
  const unsigned = createFeatureReceipt(input);
  const { signingKey: _key, ...keyless } = expected;
  assert.equal(failureOf(receipt, keyless), 'key-missing');
  assert.equal(failureOf(receipt, { ...expected, signingKey: ' ' }), 'key-missing');
  assert.equal(failureOf(unsigned), 'signature-missing');
  assert.equal(failureOf(unsigned, { ...keyless, unattended: false }), undefined);
  assert.equal(failureOf(receipt, { ...expected, signingKey: 'other' }), 'signature-invalid');
  assert.equal(failureOf({ ...receipt, body: { ...receipt.body, candidateTreeSha: 'f'.repeat(40) } }), 'tampered');
  for (const candidate of [null, {}, { proof: receipt.proof }]) assert.equal(failureOf(candidate), 'malformed');
});

test('any single mismatched revision, policy, owner, or verifier binding is rejected', () => {
  const receipt = createFeatureReceipt({ ...input, signingKey });
  const table = [
    ['headSha', 'f'.repeat(40), 'commit-mismatch'],
    ['baseSha', 'f'.repeat(40), 'revision-mismatch'],
    ['trunkSha', 'f'.repeat(40), 'revision-mismatch'],
    ['candidateTreeSha', 'f'.repeat(40), 'revision-mismatch'],
    ['policyDigest', 'f'.repeat(64), 'revision-mismatch'],
    ['ownerId', 'builder-2', 'owner-mismatch'],
    ['verifierId', 'reviewer-2', 'reviewer-mismatch'],
    ['headSha', 'aaaaaaa', 'invalid-expectation'],
    ['policyDigest', '', 'invalid-expectation'],
    ['verifierId', ' ', 'invalid-expectation'],
  ] as const;
  for (const [field, value, failure] of table) {
    assert.equal(failureOf(receipt, { ...expected, [field]: value }), failure, `${field}=${value}`);
  }
  const verifierId = ' Builder-1 ';
  const selfReviewed = createFeatureReceipt({ ...input, verifierId, signingKey });
  assert.equal(failureOf(selfReviewed, { ...expected, verifierId }), 'self-review');
});

const searchRequirement: FeatureRequirement = {
  featureId: 'search', driverId: 'api', scenario: 'empty index', expected: 'no results', command: 'drive search',
};
const searchRecord: FeatureRecord = { ...exportRecord, ...searchRequirement, observed: 'no results', artifacts: [] };
const searchObservation = hashFeatureArtifacts<FeatureObservation>(searchRecord);
const both: FeatureReceiptExpectation = {
  ...expected, required: [searchRequirement, exportRequirement], records: [searchRecord, exportRecord],
};

test('a missing or duplicate feature is rejected and the required set is exact and sorted', () => {
  const receipt = createFeatureReceipt({ ...input, features: [searchObservation, observation], signingKey });
  assert.deepEqual(receipt, createFeatureReceipt({ ...input, features: [observation, searchObservation], signingKey }));
  assert.deepEqual(receipt.body.features.map((feature) => feature.featureId), ['export', 'search']);
  assert.deepEqual(receipt.body.features[0]?.artifacts.map((artifact) => artifact.path), ['out/a.csv', 'out/b.csv']);
  assert.equal(failureOf(receipt, both), undefined);
  assert.equal(failureOf(receipt, { ...both, records: [exportRecord] }), 'missing-feature');
  assert.equal(failureOf(receipt, { ...both, records: [...both.records, exportRecord] }), 'duplicate-feature');
  assert.equal(failureOf(receipt, { ...both, required: [exportRequirement] }), 'unexpected-feature');
  assert.equal(failureOf(receipt, { ...both, required: [] }), 'invalid-expectation');
  assert.equal(failureOf(createFeatureReceipt({ ...input, signingKey }), both), 'feature-mismatch');
  const duplicated = [observation, observation, searchObservation];
  assert.equal(failureOf(createFeatureReceipt({ ...input, features: duplicated, signingKey }), both), 'feature-mismatch');
});

test('independent records must match policy and show a known success', () => {
  const receipt = createFeatureReceipt({ ...input, signingKey });
  const cases: readonly [Partial<FeatureRecord>, string][] = [
    [{ driverId: 'api' }, 'missing-feature'],
    [{ command: 'true' }, 'expectation-mismatch'],
    [{ expected: 'anything' }, 'expectation-mismatch'],
    [{ observed: 'nothing written' }, 'feature-failed'],
    [{ exitCode: 1 }, 'feature-failed'],
    [{ exitCode: Number.NaN }, 'unknown-outcome'],
    [{ observed: '' }, 'unknown-outcome'],
    [{ stdoutSha256: 'unknown' }, 'unknown-outcome'],
    [{ artifacts: [{ path: '../a.csv', bytes: bytes('a') }] }, 'unknown-outcome'],
    [{ artifacts: [{ path: '/tmp/a.csv', bytes: bytes('a') }] }, 'unknown-outcome'],
  ];
  for (const [change, failure] of cases) {
    assert.equal(failureOf(receipt, withRecords({ ...exportRecord, ...change })), failure);
  }
});

test('changed, absent, or added artifacts and changed output are rejected', () => {
  const receipt = createFeatureReceipt({ ...input, signingKey });
  const [first, second] = exportRecord.artifacts;
  assert.ok(first !== undefined && second !== undefined);
  for (const artifacts of [
    [{ ...first, bytes: bytes('changed') }, second],
    [first],
    [first, second, { path: 'out/c.csv', bytes: bytes('c') }],
  ]) {
    assert.equal(failureOf(receipt, withRecords({ ...exportRecord, artifacts })), 'artifact-mismatch');
  }
  assert.equal(failureOf(receipt, withRecords({ ...exportRecord, stderrSha256: '4'.repeat(64) })), 'observation-mismatch');
});

test('rejection reports omit commands, results, and keys', () => {
  const receipt = createFeatureReceipt({ ...input, signingKey });
  const rejected = verifyFeatureReceipt(receipt, withRecords({ ...exportRecord, observed: 's3cret' }));
  assert.equal(rejected.valid, false);
  for (const value of ['s3cret', 'file written', signingKey]) {
    assert.equal(JSON.stringify(rejected).includes(value), false, value);
  }
});

const loginRequirement: FeatureRequirement = {
  featureId: 'login',
  driverId: 'browser',
  scenario: 'expired session',
  expected: 'sign-in page',
  command: 'drive login',
  bug: { failureReason: 'blank page' },
};
const { bug: _bug, ...loginTarget } = loginRequirement;
const beforeRun = {
  ...exportRecord,
  ...loginTarget,
  observed: 'white screen',
  exitCode: 1,
  failureReason: 'blank page',
  artifacts: [{ path: 'shot.png', bytes: bytes('blank') }],
};
const loginRecord: FeatureRecord = {
  ...exportRecord, ...loginTarget, observed: 'sign-in page', artifacts: [], before: beforeRun,
};
const bugExpected: FeatureReceiptExpectation = { ...expected, required: [loginRequirement], records: [loginRecord] };

function bugReceipt() {
  const { before: _before, ...after } = loginRecord;
  const feature = {
    ...hashFeatureArtifacts<FeatureObservation>(after),
    before: hashFeatureArtifacts<FeatureFailureObservation>(beforeRun),
  };
  return createFeatureReceipt({ ...input, features: [feature], signingKey });
}

test('a bug needs a failing before-run with the policy scenario and reason plus an after-success', () => {
  const receipt = bugReceipt();
  assert.equal(failureOf(receipt, bugExpected), undefined);
  assert.equal(JSON.stringify(receipt).includes('blank page'), false);
  const { before: _before, ...withoutBefore } = loginRecord;
  const check = (record: FeatureRecord) => failureOf(receipt, { ...bugExpected, records: [record] });
  assert.equal(check(withoutBefore), 'failure-not-reproduced');
  assert.equal(check({ ...loginRecord, observed: 'white screen' }), 'feature-failed');
  const cases: readonly [Partial<typeof beforeRun>, string][] = [
    [{ failureReason: 'timeout' }, 'expectation-mismatch'],
    [{ scenario: 'fresh session' }, 'expectation-mismatch'],
    [{ exitCode: 0 }, 'failure-not-reproduced'],
    [{ observed: 'sign-in page' }, 'failure-not-reproduced'],
    [{ exitCode: Number.NaN }, 'unknown-outcome'],
    [{ artifacts: [] }, 'artifact-mismatch'],
  ];
  for (const [change, failure] of cases) {
    assert.equal(check({ ...loginRecord, before: { ...beforeRun, ...change } }), failure);
  }
  const stray = { ...exportRecord, before: beforeRun };
  assert.equal(failureOf(receipt, withRecords(stray)), 'expectation-mismatch');
  const { scenario: _scenario, ...unscoped } = loginRequirement;
  assert.equal(failureOf(receipt, { ...bugExpected, required: [unscoped] }), 'invalid-expectation');
});

test('an exit code outside the process status range is an unknown outcome', () => {
  const { before: _before, ...after } = loginRecord;
  const check = (exitCode: number, run: 'before' | 'after') => {
    const before = run === 'before' ? { ...beforeRun, exitCode } : beforeRun;
    const record: FeatureRecord = { ...after, ...(run === 'after' ? { exitCode } : {}), before };
    const feature = {
      ...hashFeatureArtifacts<FeatureObservation>({ ...after, exitCode: record.exitCode }),
      before: hashFeatureArtifacts<FeatureFailureObservation>(before),
    };
    const receipt = createFeatureReceipt({ ...input, features: [feature], signingKey });
    return failureOf(receipt, { ...bugExpected, records: [record] });
  };
  for (const exitCode of [-1, 1.5, 256, Number.MAX_SAFE_INTEGER]) {
    for (const run of ['before', 'after'] as const) {
      assert.equal(check(exitCode, run), 'unknown-outcome', `${run} exitCode=${exitCode}`);
    }
  }
  for (const exitCode of [1, 255]) assert.equal(check(exitCode, 'before'), undefined, `exitCode=${exitCode}`);
});

test('hashing a typed bug record digests the before-run artifacts without mutating the record', () => {
  const result: FeatureResult = hashFeatureArtifacts(loginRecord);
  assert.deepEqual(result.before, hashFeatureArtifacts<FeatureFailureObservation>(beforeRun));
  assert.equal(loginRecord.before, beforeRun);
  assert.ok(beforeRun.artifacts[0]?.bytes instanceof Uint8Array);
  const receipt = createFeatureReceipt({ ...input, features: [result], signingKey });
  assert.equal(failureOf(receipt, bugExpected), undefined);
});

test('explicit generic hashing promises only the hashes it computes for the current and before runs', () => {
  type Promised = FeatureArtifact & FeatureArtifactBytes & { readonly sha256: 'deadbeef' };
  type Narrowed = FeatureObservation & {
    readonly artifacts: readonly Promised[];
    readonly before: FeatureFailureObservation & { readonly artifacts: readonly Promised[] };
  };
  type Returned = ReturnType<typeof hashFeatureArtifacts<Narrowed>>;
  type Current = Returned['artifacts'][number];
  type Prior = NonNullable<Returned['before']>['artifacts'][number];
  type NoBytes<T> = 'bytes' extends keyof T ? false : true;
  type AnyHash<T extends FeatureArtifact> = string extends T['sha256'] ? true : false;
  const promises: [NoBytes<Current>, AnyHash<Current>, NoBytes<Prior>, AnyHash<Prior>] = [true, true, true, true];
  assert.equal(promises.length, 4);

  const failed = hashFeatureArtifacts<FeatureFailureObservation>(beforeRun);
  const reason: string = failed.failureReason;
  assert.equal(reason, 'blank page');

  const hashed = hashFeatureArtifacts<FeatureObservation>({ ...exportRecord, before: beforeRun });
  assert.deepEqual(hashed.artifacts, [
    { path: 'out/b.csv', sha256: '3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d' },
    { path: 'out/a.csv', sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb' },
  ]);
  assert.deepEqual(hashed.before?.artifacts, [
    { path: 'shot.png', sha256: 'ff71cf74abb3ccb005b8b64371725db15edc42c1ad33413bbe561b2da3c85ef9' },
  ]);
});
