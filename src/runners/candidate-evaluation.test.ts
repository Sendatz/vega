import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { copyDirSync, ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { withoutReceiptSigningKeys } from '../core/signing-env.js';
import type { PackOrigin } from '../types.js';
import { evaluateCandidate, type VerifiedCandidateOptions } from './candidate-evaluation.js';

for (const name of Object.keys(process.env)) {
  if (name.startsWith('GIT_')) delete process.env[name];
}
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_ATTR_NOSYSTEM = '1';

const trusted: PackOrigin = { packId: 'trusted', scope: 'repo' };
const requiredFeatures = ['flag', 'source', 'destination'];

function feature(id: string, ...coveredFiles: string[]): VerifiedCandidateOptions['featureMap'][number] {
  return { id, coveredFiles, driverId: 'cli', required: true, origin: trusted };
}

function git(cwd: string, ...args: string[]): string {
  const full = [
    '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.attributesFile=/dev/null', ...args,
  ];
  const env = withoutReceiptSigningKeys(process.env);
  return (tryExecGitSyncInProcess(cwd, full, env) ?? execFileSync('git', full, { cwd, encoding: 'utf8', env })).trim();
}

let cachedEvalTpl: {
  readonly dir: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
} | undefined;

function getEvalTemplate() {
  if (cachedEvalTpl === undefined) {
    const tplRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-cand-eval-tpl-')));
    process.once('exit', () => {
      try { rmSync(tplRoot, { recursive: true, force: true }); } catch {}
    });
    const repoRoot = join(tplRoot, 'target');
    git(tplRoot, 'init', '-q', '--template=', '-b', 'main', repoRoot);
    const commit = (message: string): string => {
      git(repoRoot, 'add', '-A');
      git(repoRoot, 'commit', '-qm', message);
      return git(repoRoot, 'rev-parse', 'HEAD');
    };
    writeFileSync(join(repoRoot, 'flag.txt'), 'disabled\n');
    writeFileSync(join(repoRoot, 'old.txt'), 'unchanged content\n');
    const baseSha = commit('base');
    git(repoRoot, 'checkout', '-qb', 'topic');
    git(repoRoot, 'mv', 'old.txt', 'new.txt');
    writeFileSync(join(repoRoot, 'flag.txt'), 'enabled\n');
    const headSha = commit('rename and enable');
    git(repoRoot, 'checkout', '-q', 'main');
    git(repoRoot, 'mv', 'flag.txt', 'live.txt');
    writeFileSync(join(repoRoot, 'trunk-only.txt'), 'trunk\n');
    const trunkSha = commit('move flag');
    const candidateTreeSha = git(repoRoot, 'merge-tree', '--write-tree', trunkSha, headSha);
    cachedEvalTpl = { dir: repoRoot, baseSha, headSha, trunkSha, candidateTreeSha };
  }
  return cachedEvalTpl;
}

async function fixture(t: TestContext) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await realpath(await mkdtemp(join(cache, 'candidate evaluation ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'target');
  const cacheRoot = join(root, 'candidate cache');
  const tpl = getEvalTemplate();
  copyDirSync(tpl.dir, repoRoot);
  const { baseSha, headSha, trunkSha, candidateTreeSha } = tpl;
  const options: VerifiedCandidateOptions = {
    repoRoot, cacheRoot, baseSha, headSha, trunkSha,
    ownerId: 'owner', verifierId: 'reviewer', policyDigest: 'a'.repeat(64), signingKey: 'test-only', bug: false,
    featureMap: [feature('flag', 'flag.txt', 'live.txt'), feature('source', 'old.txt'), feature('destination', 'new.txt')],
    drivers: [{
      id: 'cli', kind: 'cli', exercise: 'exercise-app', origin: trusted, envTemplate: { SVEGA_EXPECTED_JSON: 'true' },
    }],
    isTrusted: (origin) => origin.packId === trusted.packId,
  };
  return { options, candidateTreeSha };
}

test('evaluates the merged checkout once and leaves a dirty caller untouched', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const { repoRoot, cacheRoot } = options;
  await writeFile(join(repoRoot, 'live.txt'), 'local edit\n');
  const before = git(repoRoot, 'status', '--porcelain');
  const index = await readFile(join(repoRoot, '.git', 'index'));
  const receiptPath = join(cacheRoot, 'receipt.json');
  let calls = 0;
  const result = await evaluateCandidate({ ...options, materialize: true }, async (candidate, plan) => {
    calls++;
    assert.deepEqual(plan.reasons, []);
    assert.deepEqual(plan.features.map(({ entry }) => entry.id), requiredFeatures);
    assert.equal(await readFile(join(candidate.repoRoot, 'live.txt'), 'utf8'), 'enabled\n');
    assert.equal(await readFile(join(candidate.repoRoot, 'new.txt'), 'utf8'), 'unchanged content\n');
    assert.equal(await readFile(join(candidate.repoRoot, 'trunk-only.txt'), 'utf8'), 'trunk\n');
    assert.equal(git(candidate.repoRoot, 'diff', '--name-status', '-M', options.trunkSha, candidate.candidateSha),
      'M\tlive.txt\nR100\told.txt\tnew.txt');
    return { reasons: [], receiptPath };
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, {
    valid: true, reasons: [], candidateTreeSha, receiptPath,
    requiredFeatures, coveredFeatures: requiredFeatures, uncoveredPaths: [],
  });
  assert.deepEqual(await readdir(cacheRoot), []);
  assert.deepEqual(await readFile(join(repoRoot, '.git', 'index')), index);
  assert.equal(git(repoRoot, 'status', '--porcelain'), before);
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD'), options.trunkSha);
  assert.equal(await readFile(join(repoRoot, 'live.txt'), 'utf8'), 'local edit\n');
});

test('refuses different feature scopes and reports both names of a rename', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const featureMap = [feature('reviewed', 'flag.txt'), feature('checkout', 'live.txt')];
  let calls = 0;
  const result = await evaluateCandidate({ ...options, featureMap }, async () => {
    calls++;
    return { reasons: [] };
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, {
    valid: false, candidateTreeSha, requiredFeatures: ['reviewed', 'checkout'], coveredFeatures: [],
    uncoveredPaths: ['new.txt', 'old.txt'],
    reasons: [
      'No required feature covers: new.txt, old.txt',
      'Required features differ between the reviewed change and the candidate checkout.',
    ],
  });
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('an untrusted required feature prevents the callback even alongside a trusted feature', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const featureMap = [...options.featureMap, { ...feature('external', 'new.txt'), origin: { ...trusted, packId: 'external' } }];
  let calls = 0;
  const result = await evaluateCandidate({ ...options, featureMap }, async () => {
    calls++;
    return { reasons: [] };
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, {
    valid: false, candidateTreeSha, requiredFeatures: [...requiredFeatures, 'external'], coveredFeatures: [],
    uncoveredPaths: [], reasons: ['Feature external comes from a pack that is not trusted.'],
  });
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('a rejected outcome keeps the plan but discards its receipt and coverage', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const result = await evaluateCandidate(options, async () => ({
    reasons: ['receipt refused'], receiptPath: 'receipt.json',
  }));
  assert.deepEqual(result, {
    valid: false, candidateTreeSha, requiredFeatures, coveredFeatures: [],
    uncoveredPaths: [], reasons: ['receipt refused'],
  });
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('a thrown callback keeps the known tree and plan and removes the checkout', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const result = await evaluateCandidate({ ...options, materialize: true }, async () => {
    throw new Error('observation failed');
  });
  assert.deepEqual(result, {
    valid: false, candidateTreeSha, requiredFeatures, coveredFeatures: [],
    uncoveredPaths: [], reasons: ['observation failed'],
  });
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('a cleanup error invalidates a successful callback', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const result = await evaluateCandidate(options, async () => {
    await rename(options.cacheRoot, options.cacheRoot + '.moved');
    await writeFile(options.cacheRoot, 'replaced directory');
    return { reasons: [], receiptPath: 'receipt.json' };
  });
  const { reasons, ...scope } = result;
  assert.equal(reasons.length, 1);
  assert.match(reasons[0] ?? '', /ENOTDIR/);
  assert.deepEqual(scope, {
    valid: false, candidateTreeSha, requiredFeatures, coveredFeatures: [], uncoveredPaths: [],
  });
});

test('a failure before the snapshot returns empty scope without calling use or creating a cache', async (t) => {
  const { options } = await fixture(t);
  let calls = 0;
  const result = await evaluateCandidate({ ...options, headSha: 'HEAD' }, async () => {
    calls++;
    return { reasons: [] };
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, {
    valid: false, candidateTreeSha: '', requiredFeatures: [], coveredFeatures: [], uncoveredPaths: [],
    reasons: ['Expected a full lowercase commit ID: HEAD'],
  });
  assert.equal(existsSync(options.cacheRoot), false);
});

test('strict evaluation rejects before the snapshot without calling use', async (t) => {
  const { options } = await fixture(t);
  let calls = 0;
  await assert.rejects(
    evaluateCandidate(
      { ...options, headSha: 'HEAD' },
      async () => {
        calls++;
        return { reasons: [], receiptPath: 'receipt.json' };
      },
      'throw',
    ),
    (error: unknown) => error instanceof Error,
  );
  assert.equal(calls, 0);
  assert.equal(existsSync(options.cacheRoot), false);
});

test('strict evaluation propagates Git failures before calling use', async (t) => {
  const { options } = await fixture(t);
  let calls = 0;
  await assert.rejects(
    evaluateCandidate({ ...options, repoRoot: options.cacheRoot }, async () => {
      calls++;
      return { reasons: [], receiptPath: 'receipt.json' };
    }, 'throw'),
    (error: unknown) => error instanceof Error,
  );
  assert.equal(calls, 0);
});

test('strict evaluation preserves callback error identity', async (t) => {
  const { options } = await fixture(t);
  const failure = new Error('callback failed');
  await assert.rejects(
    evaluateCandidate(
      { ...options, materialize: true },
      async () => {
        throw failure;
      },
      'throw',
    ),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(await readdir(options.cacheRoot), []);
});

test('strict evaluation rejects cleanup errors after a valid receipt on a non-empty checkout', async (t) => {
  const { options } = await fixture(t);
  await assert.rejects(
    evaluateCandidate(
      { ...options, materialize: true },
      async (candidate) => {
        assert.equal(await readFile(join(candidate.repoRoot, 'live.txt'), 'utf8'), 'enabled\n');
        await rename(options.cacheRoot, options.cacheRoot + '.moved');
        await writeFile(options.cacheRoot, 'replaced directory');
        return { reasons: [], receiptPath: 'receipt.json' };
      },
      'throw',
    ),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOTDIR',
  );
});

test('strict evaluation keeps plan denials and accepts valid outcomes', async (t) => {
  const { options, candidateTreeSha } = await fixture(t);
  const denied = await evaluateCandidate(
    { ...options, featureMap: [feature('reviewed', 'flag.txt'), feature('checkout', 'live.txt')] },
    async () => ({ reasons: [], receiptPath: 'receipt.json' }),
    'throw',
  );
  assert.deepEqual(denied, {
    valid: false, candidateTreeSha, requiredFeatures: ['reviewed', 'checkout'], coveredFeatures: [],
    uncoveredPaths: ['new.txt', 'old.txt'],
    reasons: [
      'No required feature covers: new.txt, old.txt',
      'Required features differ between the reviewed change and the candidate checkout.',
    ],
  });
  const accepted = await evaluateCandidate(
    options,
    async () => ({ reasons: [], receiptPath: 'receipt.json' }),
    'throw',
  );
  assert.equal(accepted.valid, true);
  assert.deepEqual(accepted.reasons, []);
  assert.equal(accepted.receiptPath, 'receipt.json');
});
