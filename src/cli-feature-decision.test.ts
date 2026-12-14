import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { automationHoldDir, decideReviewedCandidate } from './cli-feature-decision.js';
import { unattendedDeployment } from './cli-feature-settings.js';
import { recordAutomationHold, resolveAutomationHold } from './core/automation-hold.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

function deployment(features = 'app,search', auditPercent = '0') {
  return unattendedDeployment({ SVEGA_UNATTENDED_FEATURES: features, SVEGA_AUDIT_PERCENT: auditPercent }, ['reviewer']);
}

async function candidate(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const evidenceDir = await mkdtemp(join(cacheRoot, 'feature-decision-'));
  t.after(() => rm(evidenceDir, { recursive: true, force: true }));
  const holdDir = automationHoldDir(evidenceDir);
  assert.equal(holdDir, join(evidenceDir, 'automation'));
  const input = {
    deployment: deployment(),
    holdDir,
    risk: { tier: 'low', decision: 'auto-merge', reasons: [] },
    verification: {
      valid: true, reasons: [], candidateTreeSha: 'a'.repeat(40),
      requiredFeatures: ['app', 'search'], coveredFeatures: ['app', 'search'], uncoveredPaths: [],
    },
  } as const;
  return { evidenceDir, input };
}

test('a fully covered low-risk candidate needs every feature opted in and can be sampled without creating a store', async (t) => {
  const { evidenceDir, input } = await candidate(t);
  assert.deepEqual(await decideReviewedCandidate(input), { eligible: true, reasons: [] });
  assert.deepEqual(await decideReviewedCandidate({ ...input, deployment: deployment('app') }),
    { eligible: false, reasons: ['feature-not-allowed'] });
  assert.deepEqual(await decideReviewedCandidate({ ...input, deployment: deployment('app,search', '100') }),
    { eligible: false, reasons: ['sampled-for-review'] });
  assert.deepEqual(await readdir(evidenceDir), []);
});

test('a candidate needs valid evidence, a full tree ID, complete coverage and a low-risk verdict', async (t) => {
  const { input } = await candidate(t);
  for (const [change, reason] of [
    [{ valid: false }, 'evidence-unverified'],
    [{ candidateTreeSha: 'abc1234' }, 'invalid-tree-sha'],
    [{ coveredFeatures: ['app'] }, 'feature-uncovered'],
    [{ uncoveredPaths: ['src/other.ts'] }, 'path-uncovered'],
  ] as const) {
    const verification = { ...input.verification, ...change };
    assert.deepEqual(await decideReviewedCandidate({ ...input, verification }), { eligible: false, reasons: [reason] });
  }
  const risk = { tier: 'high', decision: 'human-review', reasons: ['protected paths changed'] } as const;
  assert.deepEqual(await decideReviewedCandidate({ ...input, risk }),
    { eligible: false, reasons: ['risk-not-low', 'risk-not-auto-merge'] });
});

test('a selected feature stays held until its last incident is resolved, independent of unrelated holds', async (t) => {
  const { input } = await candidate(t);
  const { holdDir } = input;
  const incident = { revision: 'b'.repeat(40), policyDigest: 'c'.repeat(64) };
  await recordAutomationHold(holdDir, { ...incident, featureId: 'other', reason: 'ci' });
  assert.deepEqual(await decideReviewedCandidate(input), { eligible: true, reasons: [] });

  const ci = await recordAutomationHold(holdDir, { ...incident, featureId: 'search', reason: 'ci' });
  const feature = await recordAutomationHold(holdDir, { ...incident, featureId: 'search', reason: 'feature' });
  assert.deepEqual(await decideReviewedCandidate(input), { eligible: false, reasons: ['feature-held'] });
  await resolveAutomationHold(holdDir, ci.id, 'reviewer', 'CI passed');
  assert.deepEqual(await decideReviewedCandidate(input), { eligible: false, reasons: ['feature-held'] });
  await resolveAutomationHold(holdDir, feature.id, 'reviewer', 'Feature verified');
  assert.deepEqual(await decideReviewedCandidate(input), { eligible: true, reasons: [] });
});

test('a corrupt hold store prevents an unattended decision', async (t) => {
  const { input } = await candidate(t);
  const holds = join(input.holdDir, 'holds');
  await ensureDir(holds);
  await writeFile(join(holds, 'junk.json'), '{}');
  await assert.rejects(decideReviewedCandidate(input), /Corrupt automation hold store/);
});
