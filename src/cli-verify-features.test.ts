import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import { readFile, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { test } from 'node:test';

import type { VerdictRecord } from './types.js';

import { computeVerdictReceiptDigest, signReceiptDigest } from './core/verdict-ledger.js';

import { unattendedDeployment, unattendedDigest } from './cli-feature-settings.js';

import { recordAutomationHold, resolveAutomationHold } from './core/automation-hold.js';

import { checkVerifiedCandidate } from './runners/verified-candidate.js';

import { fixture, signingKey, spawns, type Driver } from './runners/verified-candidate.test.fixture.js';

import { issueReviewedCandidate } from './cli-features.js';

import { bugItem, checkout, hasReceipt, patchFor, reloadRequest, request, reviewedCandidateChecker, reviewer, sha256, signedRecord, workItem, type StoredCandidateReceipt } from './cli-verify-features.test.fixture.js';

async function samePrBugFixture(
  mode: 'missing-candidate-artifact' | 'different-base-failure' | 'baseline-teardown-failure' | 'matching-baseline',
) {
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const script = join(value.parent, `same-pr-bug-${mode}.mjs`);
  const omitFixedArtifact = mode === 'missing-candidate-artifact';
  const differentBaseFailure = mode === 'different-base-failure';
  await writeFile(script, [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'const [log, action] = process.argv.slice(2);',
    "const state = readFileSync(join(process.env.SVEGA_REPO_ROOT, 'src', 'app.txt'), 'utf8').trim();",
    "if (action === 'teardown') process.exit(state === 'broken' ? 7 : 0);",
    "appendFileSync(log, JSON.stringify({ state }) + '\\n');",
    `const observedState = state === 'broken' && ${differentBaseFailure ? 'true' : 'false'} ? 'different' : state;`,
    "writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify({ state: observedState, extra: true }));",
    `if (!(state === 'fixed' && ${omitFixedArtifact ? 'true' : 'false'})) writeFileSync(join(process.env.SVEGA_EVIDENCE_DIR, 'screen.txt'), 'screen: ' + state);`,
    "process.exit(state === 'fixed' ? 0 : 1);",
  ].join('\n'));
  const driver: Driver = {
    ...value.driver,
    exercise: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(value.spawnLog)}`,
    ...(mode === 'baseline-teardown-failure'
      ? { teardown: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(value.spawnLog)} teardown` }
      : {}),
    envTemplate: {
      SVEGA_EXPECTED_JSON: '{"extra":true,"state":"fixed"}',
      SVEGA_BEFORE_JSON: '{"extra":true,"state":"broken"}',
    },
  };
  const options = { ...value.options, drivers: [driver] };
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record, [workItem(value.root, record), bugItem(value.root, record.baseSha)]);
  return { value, options, record, input };
}

test('issues a reviewed work candidate through its actual driver and reloads the receipt', async () => {
  const value = await fixture({ 'src/app.txt': 'fixed\n' });
  await value.commit('main', { 'src/trunk.txt': 'trunk-only\n' });
  const trunkSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: value.root, encoding: 'utf8' }).trim();
  await checkout(value.root, 'reviewed-topic');
  const script = join(value.parent, 'driver-with-trunk.mjs');
  await writeFile(script, [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'const [log] = process.argv.slice(2);',
    "const state = readFileSync(join(process.env.SVEGA_REPO_ROOT, 'src', 'app.txt'), 'utf8').trim();",
    "const trunk = readFileSync(join(process.env.SVEGA_REPO_ROOT, 'src', 'trunk.txt'), 'utf8').trim();",
    "appendFileSync(log, JSON.stringify({ state, trunk }) + '\\n');",
    "writeFileSync(join(process.env.SVEGA_EVIDENCE_DIR, 'screen.txt'), 'screen: ' + state + ' ' + trunk);",
    "writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify({ state, extra: true }));",
    "process.exit(state === 'fixed' && trunk === 'trunk-only' ? 0 : 1);",
  ].join('\n'));
  const driver: Driver = { ...value.driver, exercise: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(value.spawnLog)}` };
  const options = { ...value.options, trunkSha, drivers: [driver] };
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record);
  let loads = 0;
  const result = await issueReviewedCandidate(input, async (selected) => {
    loads += 1;
    assert.equal(selected, record);
    return patchFor(options, selected);
  });
  assert.equal(loads, 1);
  assert.equal(result.valid, true, result.reasons.join('\n'));
  assert.equal(result.coveredFeatures.join(','), 'app');
  assert.ok(result.receiptPath);
  const expectedTree = execFileSync('git', ['merge-tree', '--write-tree', trunkSha, options.headSha], { cwd: value.root, encoding: 'utf8' }).trim();
  assert.equal(result.candidateTreeSha, expectedTree);
  assert.equal((await spawns(value.spawnLog)).length, 1);
  assert.equal((await readFile(value.spawnLog, 'utf8')).includes('trunk-only'), true);
  const deployment = unattendedDeployment(input.env, [reviewer]);
  const policyDigest = unattendedDigest(deployment, 'policy-599');
  const receiptPath = result.receiptPath;
  const stored = JSON.parse(await readFile(receiptPath, 'utf8')) as StoredCandidateReceipt;
  const body = stored.receipt.body;
  assert.equal(body.baseSha, record.baseSha);
  assert.equal(body.headSha, options.headSha);
  assert.equal(body.trunkSha, trunkSha);
  assert.equal(body.candidateTreeSha, expectedTree);
  assert.equal(body.ownerId, record.ownerId);
  assert.equal(body.verifierId, reviewer);
  assert.equal(body.policyDigest, policyDigest);
  const feature = body.features[0];
  const observation = stored.observations[0];
  assert.ok(feature);
  assert.ok(observation);
  assert.equal(feature.featureId, 'app');
  assert.equal(feature.driverId, 'cli');
  assert.equal(observation.featureId, feature.featureId);
  assert.equal(observation.driverId, feature.driverId);
  const directory = join(value.options.cacheRoot, 'verified-candidates', options.headSha);
  assert.equal(await readFile(join(directory, observation.observed), 'utf8'), '{"extra":true,"state":"fixed"}');
  assert.equal(feature.observedSha256, sha256('{"extra":true,"state":"fixed"}'));
  const artifact = feature.artifacts[0];
  const observedArtifact = observation.artifacts[0];
  assert.ok(artifact);
  assert.ok(observedArtifact);
  assert.equal(artifact.path, 'screen.txt');
  assert.equal(observedArtifact.path, artifact.path);
  const artifactBytes = await readFile(join(directory, observedArtifact.ref));
  assert.equal(artifactBytes.toString('utf8'), 'screen: fixed trunk-only');
  assert.equal(artifact.sha256, sha256(artifactBytes));
  const beforeReload = await spawns(value.spawnLog);
  assert.deepEqual(await checkVerifiedCandidate({ ...options, ownerId: record.ownerId, verifierId: record.verifierId, signingKey, policyDigest }), result);
  assert.equal((await spawns(value.spawnLog)).length, beforeReload.length);
  assert.equal((await spawns(value.spawnLog)).length, 1);
});

test('reloads signed reviewed evidence into a low-risk decision without another driver launch', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  const value = await fixture({ 'src/app.txt': 'fixed\n', 'src/app.test.ts': "import './app.js';\n" });
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record);
  const issued = await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
  assert.equal(issued.valid, true, issued.reasons.join('\n'));
  const beforeReload = await spawns(value.spawnLog);
  const result = await checkReviewedCandidate(reloadRequest(input, join(value.parent, 'holds')),
    async (selected) => ({ ...(await patchFor(options, selected)), protectedPaths: [] }));
  assert.equal(result.valid, true, result.reasons.join('\n'));
  assert.equal(result.risk.tier, 'low');
  assert.equal(result.eligible, true, result.reasons.join('\n'));
  assert.deepEqual(result.reasons, []);
  assert.match(result.confirmationDigest, /^[a-f0-9]{64}$/);
  const repeated = await checkReviewedCandidate(reloadRequest(input, join(value.parent, 'holds')),
    async (selected) => ({ ...(await patchFor(options, selected)), protectedPaths: [] }));
  assert.equal(repeated.valid, true);
  assert.equal(repeated.eligible, true);
  assert.equal(repeated.confirmationDigest, result.confirmationDigest);
  const changedReviewDraft = { ...record, summary: 'Different reviewed candidate' };
  const changedReviewDigest = computeVerdictReceiptDigest(changedReviewDraft);
  const changedReview = { ...changedReviewDraft, receiptDigest: changedReviewDigest,
    signature: signReceiptDigest(changedReviewDigest, signingKey) };
  const changedInput = { ...input, records: [changedReview], items: [workItem(options.repoRoot, changedReview)] };
  const changed = await checkReviewedCandidate(reloadRequest(changedInput, join(value.parent, 'holds')),
    async (selected) => ({ ...(await patchFor(options, selected)), protectedPaths: [] }));
  assert.equal(changed.valid, true, changed.reasons.join('\n'));
  assert.equal(changed.eligible, true, changed.reasons.join('\n'));
  assert.notEqual(changed.confirmationDigest, result.confirmationDigest);
  assert.equal((await spawns(value.spawnLog)).length, beforeReload.length);
  assert.equal((await spawns(value.spawnLog)).length, 1);

  const protectedResult = await checkReviewedCandidate(reloadRequest(input, join(value.parent, 'holds')),
    async (selected) => ({ ...(await patchFor(options, selected)), protectedPaths: [{
    id: 'app-source', pattern: 'src/app.txt', matchMode: 'exact', reason: 'Source changes need a review.',
    suggestedCommand: 'review', enforce: 'default', origin: { packId: 'fixture', scope: 'repo' },
  }] }));
  assert.equal(protectedResult.valid, true);
  assert.equal(protectedResult.risk.tier, 'high');
  assert.equal(protectedResult.eligible, false);
  assert.ok(protectedResult.reasons.includes('risk-not-low'));
  assert.equal((await spawns(value.spawnLog)).length, beforeReload.length);
});

test('reviewed candidate reload denies missing evidence and honors a matching feature hold', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  const value = await fixture({ 'src/app.txt': 'fixed\n', 'src/app.test.ts': "import './app.js';\n" });
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record);
  const holdDir = join(value.parent, 'holds');
  const denied = await checkReviewedCandidate(reloadRequest(input, holdDir), async (selected) => ({
    ...(await patchFor(options, selected)), protectedPaths: [],
  }));
  assert.equal(denied.valid, false);
  assert.equal(denied.eligible, false);
  assert.equal(await hasReceipt(options), false);
  assert.equal((await spawns(value.spawnLog)).length, 0);

  await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
  const deployment = unattendedDeployment(input.env, [reviewer]);
  await recordAutomationHold(holdDir, {
    revision: options.headSha, policyDigest: unattendedDigest(deployment, 'policy-599'), featureId: 'app', reason: 'ci',
  });
  const held = await checkReviewedCandidate(reloadRequest(input, holdDir), async (selected) => ({
    ...(await patchFor(options, selected)), protectedPaths: [],
  }));
  assert.equal(held.valid, true);
  assert.equal(held.eligible, false);
  assert.deepEqual(held.reasons, ['feature-held']);
  assert.equal((await spawns(value.spawnLog)).length, 1);
});

test('unrelated resolved holds preserve reviewed candidate eligibility', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  const value = await fixture({ 'src/app.txt': 'fixed\n', 'src/app.test.ts': "import './app.js';\n" });
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record);
  await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
  const unrelated = await recordAutomationHold(input.holdDir, {
    revision: options.headSha, policyDigest: 'a'.repeat(64), featureId: 'docs', reason: 'ci',
  });
  await resolveAutomationHold(input.holdDir, unrelated.id, 'operator', 'unrelated fixture resolution');
  const result = await checkReviewedCandidate(reloadRequest(input), async (selected) => ({
    ...(await patchFor(options, selected)), protectedPaths: [],
  }));
  assert.equal(result.valid, true, result.reasons.join('\n'));
  assert.equal(result.eligible, true, result.reasons.join('\n'));
  assert.equal((await spawns(value.spawnLog)).length, 1);
});

test('matching resolved holds invalidate old receipts until issuance binds their recovery', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  for (const [featureId, nextReason] of [['app', 'ci'], ['*', 'feature'], ['@release', 'release']] as const) {
    const value = await fixture({ 'src/app.txt': 'fixed\n', 'src/app.test.ts': "import './app.js';\n" });
    await checkout(value.root, 'reviewed-topic');
    const options = value.options;
    const record = await signedRecord(value.root, options.baseSha, options.headSha);
    const input = request(options, record);
    const load = async (selected: VerdictRecord) => ({
      ...(await patchFor(options, selected)), protectedPaths: [],
    });
    await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
    const initialSpawns = (await spawns(value.spawnLog)).length;
    const first = await recordAutomationHold(input.holdDir, {
      revision: options.headSha, policyDigest: 'b'.repeat(64), featureId, reason: 'feature',
    });
    const active = await checkReviewedCandidate(reloadRequest(input), load);
    assert.equal(active.valid, true, active.reasons.join('\n'));
    assert.equal(active.eligible, false);
    assert.ok(active.reasons.includes(featureId === '@release' ? 'release-held' : 'feature-held'));
    await resolveAutomationHold(input.holdDir, first.id, 'operator', 'private fixture resolution');
    const stale = await checkReviewedCandidate(reloadRequest(input), load);
    assert.equal(stale.valid, false);
    assert.equal(stale.eligible, false);
    assert.equal((await spawns(value.spawnLog)).length, initialSpawns);

    await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
    const recovered = await checkReviewedCandidate(reloadRequest(input), load);
    assert.equal(recovered.valid, true, recovered.reasons.join('\n'));
    assert.equal(recovered.eligible, true, recovered.reasons.join('\n'));
    const second = await recordAutomationHold(input.holdDir, {
      revision: options.headSha, policyDigest: 'c'.repeat(64), featureId, reason: nextReason,
    });
    const heldAgain = await checkReviewedCandidate(reloadRequest(input), load);
    assert.equal(heldAgain.valid, true, heldAgain.reasons.join('\n'));
    assert.equal(heldAgain.eligible, false);
    assert.ok(heldAgain.reasons.includes(featureId === '@release' ? 'release-held' : 'feature-held'));
    assert.equal(second.featureId, featureId);
    assert.equal((await spawns(value.spawnLog)).length, initialSpawns + 1);
  }
});

test('reviewed candidate reload requires a recheck when a matching hold resolves mid-check', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  const value = await fixture({ 'src/app.txt': 'fixed\n', 'src/app.test.ts': "import './app.js';\n" });
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record);
  await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
  const hold = await recordAutomationHold(input.holdDir, {
    revision: options.headSha, policyDigest: 'f'.repeat(64), featureId: 'app', reason: 'ci',
  });
  await assert.rejects(checkReviewedCandidate(reloadRequest(input), async (selected) => {
    await resolveAutomationHold(input.holdDir, hold.id, 'operator', 'private fixture resolution');
    return { ...(await patchFor(options, selected)), protectedPaths: [] };
  }), /recheck is required/);
  assert.equal((await spawns(value.spawnLog)).length, 1);
});

test('rejects an older signed base without launching a driver', async () => {
  const value = await fixture();
  await value.commit('main', { 'src/trunk.txt': 'trunk-only\n' });
  const trunkSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: value.root, encoding: 'utf8' }).trim();
  await checkout(value.root, 'reviewed-topic');
  execFileSync('git', ['rebase', 'main'], { cwd: value.root, stdio: 'ignore' });
  const rebasedHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: value.root, encoding: 'utf8' }).trim();
  const options = { ...value.options, headSha: rebasedHead, trunkSha };
  const record = await signedRecord(value.root, value.options.baseSha, options.headSha);
  let loads = 0;
  const makeOldBase = async (selected: VerdictRecord) => {
    loads += 1;
    return patchFor(options, selected);
  };
  await assert.rejects(issueReviewedCandidate(request(options, record), makeOldBase));
  assert.equal(loads, 1);
  assert.equal((await spawns(value.spawnLog)).length, 0);
  assert.equal(await hasReceipt(options), false);
});

test('rejects a loader that dirties a clean checkout at the signed merge base without launching a driver', async () => {
  const value = await fixture();
  await value.commit('main', { 'src/trunk.txt': 'trunk-only\n' });
  const trunkSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: value.root, encoding: 'utf8' }).trim();
  await checkout(value.root, 'reviewed-topic');
  execFileSync('git', ['rebase', 'main'], { cwd: value.root, stdio: 'ignore' });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: value.root, encoding: 'utf8' }).trim();
  const options = { ...value.options, baseSha: trunkSha, headSha, trunkSha };
  const record = await signedRecord(value.root, trunkSha, headSha);
  let loads = 0;
  await assert.rejects(issueReviewedCandidate(request(options, record), async (selected) => {
    loads += 1;
    assert.equal(selected, record);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(`${value.root}/dirty.txt`, 'loader dirtied checkout');
    return patchFor(options, selected);
  }), { message: 'The repository root must remain a clean checkout at the expected head before candidate issuance.' });
  assert.equal(loads, 1);
  assert.equal((await spawns(value.spawnLog)).length, 0);
  assert.equal(await hasReceipt(options), false);
});

test('same-PR bug refuses a candidate missing a required artifact after one launch', async () => {
  const { value, options, input, record } = await samePrBugFixture('missing-candidate-artifact');
  const result = await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
  assert.equal(result.valid, false);
  assert.match(result.reasons.join('\n'), /Required artifact is absent: screen\.txt/);
  assert.equal(result.receiptPath, undefined);
  assert.equal((await spawns(value.spawnLog)).length, 1);
  assert.deepEqual((await spawns(value.spawnLog)).map(({ state }) => state), ['fixed']);
  assert.equal(await hasReceipt(options), false);
  assert.equal(record.prRef, 'work:task-599');
});

test('same-PR bug refuses a baseline failure that differs from its approved observation', async () => {
  const { value, options, input } = await samePrBugFixture('different-base-failure');
  const result = await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
  assert.equal(result.valid, false);
  assert.match(result.reasons.join('\n'), /Observed JSON does not match the approved before observation/);
  assert.equal(result.receiptPath, undefined);
  assert.equal((await spawns(value.spawnLog)).length, 2);
  assert.deepEqual((await spawns(value.spawnLog)).map(({ state }) => state), ['fixed', 'broken']);
  assert.equal(await hasReceipt(options), false);
});

test('same-PR bug refuses a matching baseline failure when baseline teardown exits 7', async () => {
  const { value, options, input } = await samePrBugFixture('baseline-teardown-failure');
  const result = await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
  assert.equal(result.valid, false);
  assert.match(result.reasons.join('\n'), /Teardown exited with 7/);
  assert.equal(result.receiptPath, undefined);
  assert.equal((await spawns(value.spawnLog)).length, 2);
  assert.deepEqual((await spawns(value.spawnLog)).map(({ state }) => state), ['fixed', 'broken']);
  assert.equal(await hasReceipt(options), false);
});

test('same-PR bug issues a receipt when the signed approved baseline failure matches and cleanup succeeds', async () => {
  const { value, options, input } = await samePrBugFixture('matching-baseline');
  const result = await issueReviewedCandidate(input, async (selected) => patchFor(options, selected));
  assert.equal(result.valid, true, result.reasons.join('\n'));
  assert.ok(result.receiptPath);
  assert.deepEqual((await spawns(value.spawnLog)).map(({ state }) => state), ['fixed', 'broken']);
  assert.equal((await spawns(value.spawnLog)).length, 2);
  const bundle = JSON.parse(await readFile(result.receiptPath, 'utf8')) as {
    readonly observations: readonly { readonly observed: string; readonly before?: { readonly observed: string } }[];
  };
  const observation = bundle.observations[0];
  assert.ok(observation);
  assert.ok(observation.before);
  const directory = join(options.cacheRoot, 'verified-candidates', options.headSha);
  assert.equal(await readFile(join(directory, observation.observed), 'utf8'), '{"extra":true,"state":"fixed"}');
  assert.equal(await readFile(join(directory, observation.before.observed), 'utf8'), '{"extra":true,"state":"broken"}');
});
