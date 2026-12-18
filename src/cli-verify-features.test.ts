import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ResolvedPolicySet, VerdictRecord, WorkItem } from './types.js';
import { computeDeltaFingerprint, computeGitPatchId, computeVerdictReceiptDigest, signReceiptDigest } from './core/verdict-ledger.js';
import { unattendedDeployment, unattendedDigest } from './cli-feature-settings.js';
import { recordAutomationHold, resolveAutomationHold } from './core/automation-hold.js';
import { checkVerifiedCandidate, type VerifiedCandidateResult } from './runners/verified-candidate.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';
import { fixture, signingKey, spawns, untrusted, type Driver, type Feature } from './runners/verified-candidate.test.fixture.js';
import { issueReviewedCandidate, type FeaturePatch, type IssueRequest } from './cli-features.js';

type ReviewedReload = (input: Omit<IssueRequest, 'caller'>, loadPatch: (
  record: VerdictRecord,
) => Promise<FeaturePatch & { readonly protectedPaths: ResolvedPolicySet['protectedPaths'] }>) => Promise<
  VerifiedCandidateResult & { readonly risk: LandingRiskVerdict; readonly eligible: boolean; readonly confirmationDigest: string }
>;

async function reviewedCandidateChecker(): Promise<ReviewedReload> {
  const features = await import('./cli-features.js');
  const check = Reflect.get(features, 'checkReviewedCandidate');
  assert.equal(typeof check, 'function', 'checkReviewedCandidate is not exported');
  return check as ReviewedReload;
}

const reviewer = 'Reviewer';
const prNumber = 599;

async function signedRecord(repoRoot: string, baseSha: string, headSha: string, prRef = 'work:task-599'): Promise<VerdictRecord> {
  const patchId = await computeGitPatchId(repoRoot, baseSha, headSha);
  const deltaFingerprint = await computeDeltaFingerprint(repoRoot, baseSha, headSha);
  const record: VerdictRecord = {
    prRef, headSha, baseSha, patchId, deltaFingerprint, policyHash: 'policy-599', ownerId: 'Owner',
    verifierId: reviewer, decision: 'pass', summary: 'Reviewed synthetic patch', liveEvidence: ['synthetic'],
    gateSummary: 'synthetic pass', gateLoosening: [], recordedAt: '2026-12-15T00:00:00.000Z',
  };
  const receiptDigest = computeVerdictReceiptDigest(record);
  return { ...record, receiptDigest, signature: signReceiptDigest(receiptDigest, signingKey) };
}

function workItem(root: string, verdict: VerdictRecord): WorkItem {
  return {
    id: 'task-599', title: 'synthetic reviewed issue', kind: 'change', stage: 'review-passed', ownerId: 'Owner',
    binding: { ownership: 'external', worktreeRoot: root, branch: 'reviewed-topic', baseRef: 'main', baseSha: verdict.baseSha },
    pr: prNumber, rebases: 0, failedVerdicts: 0, reproAttempts: 0,
    gate: { headSha: verdict.headSha, treeSha: 'tree', baseSha: verdict.baseSha, policyHash: 'policy', summary: 'passed', checks: [], ranAt: verdict.recordedAt },
    createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', history: [],
    verdict: {
      prRef: verdict.prRef, verifierId: verdict.verifierId, decision: 'pass', headSha: verdict.headSha,
      patchId: verdict.patchId, recordedAt: verdict.recordedAt,
    },
  };
}

function bugItem(root: string, baseSha: string): WorkItem {
  return {
    id: 'same-pr-bug', title: 'synthetic same PR bug', kind: 'bug', stage: 'created', ownerId: 'Owner',
    binding: { ownership: 'external', worktreeRoot: root, branch: 'reviewed-topic', baseRef: 'main', baseSha },
    pr: prNumber, rebases: 0, failedVerdicts: 0, reproAttempts: 0,
    createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', history: [],
  };
}

function request(options: Awaited<ReturnType<typeof fixture>>['options'], record: VerdictRecord, items = [workItem(options.repoRoot, record)]): IssueRequest {
  return {
    repoRoot: options.repoRoot, cacheRoot: options.cacheRoot, trunkSha: options.trunkSha,
    holdDir: join(options.cacheRoot, '..', 'holds'),
    env: {
      SVEGA_PR_NUMBER: String(prNumber), SVEGA_PR_HEAD_SHA: options.headSha,
      SVEGA_VERIFIER_SIGNING_KEY: signingKey, SVEGA_AUTHORIZED_VERIFIERS: reviewer,
      SVEGA_UNATTENDED_FEATURES: 'app', SVEGA_AUDIT_PERCENT: '0',
    },
    prNumber, caller: reviewer, headSha: options.headSha, records: [record], items,
  };
}

function reloadRequest(input: IssueRequest, holdDir = input.holdDir): Omit<IssueRequest, 'caller'> {
  const { repoRoot, env, prNumber, headSha, records, items, cacheRoot, trunkSha } = input;
  return { repoRoot, env, prNumber, headSha, records, items, cacheRoot, trunkSha, holdDir };
}

async function patchFor(options: Awaited<ReturnType<typeof fixture>>['options'], record: VerdictRecord): Promise<FeaturePatch> {
  return {
    baseSha: record.baseSha, headSha: record.headSha, patchId: record.patchId,
    deltaFingerprint: record.deltaFingerprint ?? '', policyHash: record.policyHash ?? '',
    gateLoosening: record.gateLoosening, authPolicy: { requireSignedReceipts: true },
    featureMap: options.featureMap, drivers: options.drivers, isTrusted: options.isTrusted,
  };
}

async function checkout(root: string, branch: string): Promise<void> {
  execFileSync('git', ['checkout', '-q', branch], { cwd: root });
}

async function hasReceipt(options: Awaited<ReturnType<typeof fixture>>['options']): Promise<boolean> {
  try {
    await access(join(options.cacheRoot, 'verified-candidates', options.headSha, 'receipt.json'));
    return true;
  } catch {
    return false;
  }
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

interface StoredCandidateReceipt {
  readonly receipt: {
    readonly body: {
      readonly headSha: string;
      readonly baseSha: string;
      readonly trunkSha: string;
      readonly candidateTreeSha: string;
      readonly ownerId: string;
      readonly verifierId: string;
      readonly policyDigest: string;
      readonly features: readonly {
        readonly featureId: string;
        readonly driverId: string;
        readonly observedSha256: string;
        readonly artifacts: readonly { readonly path: string; readonly sha256: string }[];
      }[];
    };
  };
  readonly observations: readonly {
    readonly featureId: string;
    readonly driverId: string;
    readonly observed: string;
    readonly artifacts: readonly { readonly path: string; readonly ref: string }[];
  }[];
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

test('reviewed candidate reload rejects a corrupt hold store', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record);
  const hold = await recordAutomationHold(input.holdDir, {
    revision: options.headSha, policyDigest: 'd'.repeat(64), featureId: 'app', reason: 'ci',
  });
  await resolveAutomationHold(input.holdDir, hold.id, 'operator', 'private fixture resolution');
  await writeFile(join(input.holdDir, 'resolutions', `${hold.id}.json`), '{');
  await assert.rejects(checkReviewedCandidate(reloadRequest(input), async (selected) => ({
    ...(await patchFor(options, selected)), protectedPaths: [],
  })));
  assert.equal((await spawns(value.spawnLog)).length, 0);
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

test('reviewed candidate reload throws on dirty or ambiguous reviews before loading and propagates loader failures', async () => {
  const checkReviewedCandidate = await reviewedCandidateChecker();
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const input = request(options, record);
  let loads = 0;
  const load = async (selected: VerdictRecord) => {
    loads += 1;
    return { ...(await patchFor(options, selected)), protectedPaths: [] };
  };
  await writeFile(join(value.root, 'dirty.txt'), 'dirty');
  await assert.rejects(checkReviewedCandidate(reloadRequest(input, join(value.parent, 'holds')), load), /clean checkout/);
  await rm(join(value.root, 'dirty.txt'));
  const ambiguous = { ...record, verifierId: 'Different Reviewer' };
  await assert.rejects(checkReviewedCandidate(reloadRequest({ ...input, records: [record, ambiguous] }, join(value.parent, 'holds')), load), /No unambiguous current review candidate/);
  assert.equal(loads, 0);
  let dirtyLoads = 0;
  await assert.rejects(checkReviewedCandidate(reloadRequest(input, join(value.parent, 'holds')), async (selected) => {
    dirtyLoads += 1;
    await writeFile(join(value.root, 'dirty.txt'), 'loader dirtied checkout');
    return { ...(await patchFor(options, selected)), protectedPaths: [] };
  }), /remain a clean checkout/);
  assert.equal(dirtyLoads, 1);
  await rm(join(value.root, 'dirty.txt'));
  await assert.rejects(checkReviewedCandidate(reloadRequest(input, join(value.parent, 'holds')), async () => {
    throw new Error('loader failed');
  }), /loader failed/);
  assert.equal(loads, 0);
});

test('rejects invalid source and unauthorized caller before loading a patch', async () => {
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  let loads = 0;
  const load = async (selected: VerdictRecord) => { loads += 1; return patchFor(options, selected); };
  await assert.rejects(issueReviewedCandidate({ ...request(options, record), env: { ...request(options, record).env, SVEGA_PR_HEAD_SHA: '0'.repeat(40) } }, load));
  await assert.rejects(issueReviewedCandidate({ ...request(options, record), caller: 'Intruder' }, load));
  assert.equal(loads, 0);
  assert.equal(await hasReceipt(options), false);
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

test('rejects an invalid signature, untrusted driver, and same-PR bug without before evidence', async () => {
  const value = await fixture();
  await checkout(value.root, 'reviewed-topic');
  const options = value.options;
  const record = await signedRecord(value.root, options.baseSha, options.headSha);
  const badSignature = { ...record, signature: '0'.repeat(64) };
  let loads = 0;
  const load = async (selected: VerdictRecord) => { loads += 1; return patchFor(options, selected); };
  await assert.rejects(issueReviewedCandidate(request(options, badSignature), load));
  const untrustedFeature: Feature = { ...value.feature, origin: untrusted };
  const untrustedOptions = { ...options, featureMap: [untrustedFeature] };
  const untrustedResult = await issueReviewedCandidate(request(untrustedOptions, record), async (selected) => patchFor(untrustedOptions, selected));
  assert.equal(untrustedResult.valid, false);
  assert.equal(untrustedResult.receiptPath, undefined);
  assert.equal((await spawns(value.spawnLog)).length, 0);
  const untrustedDriverOptions = { ...options, drivers: [{ ...value.driver, origin: untrusted }] };
  const untrustedDriverResult = await issueReviewedCandidate(request(untrustedDriverOptions, record), async (selected) => patchFor(untrustedDriverOptions, selected));
  assert.equal(untrustedDriverResult.valid, false);
  assert.equal(untrustedDriverResult.receiptPath, undefined);
  const bugOptions = { ...options, drivers: [value.driver] };
  const bugResult = await issueReviewedCandidate(request(bugOptions, record, [workItem(value.root, record), bugItem(value.root, record.baseSha)]), async (selected) => patchFor(bugOptions, selected));
  assert.equal(bugResult.valid, false);
  assert.equal(bugResult.receiptPath, undefined);
  assert.equal(loads, 1);
  assert.equal((await spawns(value.spawnLog)).length, 0);
  assert.equal(await hasReceipt(options), false);
});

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
