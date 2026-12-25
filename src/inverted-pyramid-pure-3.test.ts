import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveCachePaths } from './core/cache.js';
import { defaultFleetStorePath, loadFleetStore, saveFleetStore } from './core/fleet.js';
import { mergePolicyPacks } from './core/policy-pack.js';
import { computeWorktreeId } from './core/stack-detector.js';
import { computeConfigHash } from './core/trust.js';
import { computeDeltaFingerprint, computeGitPatchId, defaultVerdictLedgerPath, recordVerdict } from './core/verdict-ledger.js';
import { previewLanding } from './inverted-pyramid-preview.test.fixture.js';
import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';

test('the shared stores import legacy records from each linked checkout and preserve signed verdicts', async (t) => {
  const main = fixture(t);
  const policy = { policyPreset: 'strict' } as const;
  const baseSha = main.commit('.svega.json', JSON.stringify(policy), 'Configure repository policy');
  const a = main.checkout(join(main.root, 'legacy-a'));
  const b = main.checkout(join(main.root, 'legacy-b'));
  main.git('worktree', 'add', '-qb', 'legacy-a', a.cwd);
  main.git('worktree', 'add', '-qb', 'legacy-b', b.cwd);
  const key = 'legacy-verifier-key';
  main.env.SVEGA_VERIFIER_SIGNING_KEY = key;
  await main.json(['fleet', 'add', '--id', 'existing', '--title', 'Existing shared item', '--branch', 'main', '--owner', 'builder']);
  main.git('switch', '-qc', 'shared-topic');
  main.commit('shared.txt', 'Shared\n', 'Shared change');
  const sharedVerdict = await main.json(recordArgs('#43'));
  const records = new Map<string, unknown>([['#43', sharedVerdict]]);
  for (const [checkout, id, prRef] of [[a, 'legacy-a', '41'], [b, 'legacy-b', '42']] as const) {
    const headSha = checkout.commit(`${id}.txt`, `${id}\n`, `Change ${id}`);
    const root = realpathSync(checkout.cwd);
    const cache = resolveCachePaths('generic', computeWorktreeId(root), main.env);
    const path = defaultFleetStorePath(cache);
    const store = await loadFleetStore(path, root);
    const item = {
      id, title: id, branch: id, prNumber: Number(prRef), ownerId: 'builder', stage: 'verify',
      startedAt: store.updatedAt, stuckAfterMs: 1000, attempts: 1, rebasedCount: 0,
    } as const;
    await saveFleetStore(path, { ...store, items: [item, { ...item, id: 'existing', title: 'Legacy duplicate' }] });
    const policyHash = computeConfigHash(mergePolicyPacks([{
      manifest: { ...policy, version: 1, id: 'repo', name: 'Repository overlay', scope: 'project' },
      source: 'repo:overlay', layer: 'repo', packDir: root,
    }]));
    const verdict = await recordVerdict(defaultVerdictLedgerPath(cache), {
      prRef, baseSha, headSha, policyHash, patchId: await computeGitPatchId(root, baseSha, headSha),
      deltaFingerprint: await computeDeltaFingerprint(root, baseSha, headSha), ownerId: 'builder', verifierId: 'reviewer',
      decision: 'pass', summary: `Reviewed ${id}`, liveEvidence: ['test run'], gateSummary: 'Passed', gateLoosening: [],
    }, { verifierSigningKey: key });
    records.set(prRef, verdict);
    const { receiptDigest: _digest, signature: _signature, ...input } = verdict;
    await recordVerdict(defaultVerdictLedgerPath(cache), { ...input, prRef: '43' }, { verifierSigningKey: key });
  }

  assert.partialDeepStrictEqual(await main.json(['fleet', 'list']), [
    { id: 'existing', title: 'Existing shared item' }, { id: 'legacy-a' }, { id: 'legacy-b' },
  ]);
  const listing = await main.json(['verdict', 'list']);
  assert.ok(Array.isArray(listing));
  assert.deepEqual(new Map(listing.map((record) => [record.prRef, record])), records);
  assert.partialDeepStrictEqual(await a.json(['verdict', 'check', '--pr', '41']), { valid: true });
  assert.partialDeepStrictEqual(await previewLanding(main, b, '42'), { action: 'merge' });
  main.git('switch', '-q', '--detach', 'legacy-a');
  assert.partialDeepStrictEqual(await main.json(['verdict', 'check', '--pr', '41']), { valid: true });
  await a.json(['fleet', 'update', '--id', 'legacy-a', '--stage', 'land']);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'list']), [{ id: 'existing' }, { id: 'legacy-a', stage: 'land' }, { id: 'legacy-b' }]);
  main.git('worktree', 'remove', a.cwd);
  assert.deepEqual(await main.json(['verdict', 'list']), listing);
  assert.partialDeepStrictEqual(await main.json(['verdict', 'check', '--pr', '41']), { valid: true });
  assert.partialDeepStrictEqual(await previewLanding(main, main, '41'), { action: 'merge' });
});
