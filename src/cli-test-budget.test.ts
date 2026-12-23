import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { detectGateLoosening } from './core/verdict-ledger.js';

async function setupRepo(t: TestContext, files: Readonly<Record<string, string>> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'svega-test-budget-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cache = join(root, 'cache');
  await Promise.all([mkdir(repo), mkdir(home)]);
  initCommittedGitRepo(repo, files, 'Initial commit');
  const baseSha = tryResolveLooseHeadSync(repo);
  assert.ok(baseSha !== undefined);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: cache,
    SVEGA_CACHE_DIR: cache,
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    NODE_TEST_CONTEXT: undefined,
  };
  return { root, repo, home, cache, baseSha, env };
}

test('detectGateLoosening flags testBudget removal, raised ceilings, and weakened assurances while allowing tightening', async (t) => {
  const strictBudget = {
    version: 1,
    enforce: 'locked',
    modes: {
      unit: {
        adapter: 'node-test',
        existingCases: 'nonincreasing',
        require: { spawnAttempts: 'enforced', cases: 'observed' },
        unit: { cases: 32, sourceBytes: 65536, spawnAttempts: 0 },
        suite: { units: 500 },
      },
    },
  };
  const { repo, baseSha } = await setupRepo(t, {
    '.svega.json': JSON.stringify({ testBudget: strictBudget }),
  });

  await writeFile(join(repo, '.svega.json'), JSON.stringify({
    testBudget: {
      version: 1,
      enforce: 'default',
      modes: {
        unit: {
          adapter: 'generic',
          existingCases: 'capped',
          require: { spawnAttempts: 'observed' },
          unit: { cases: 64, spawnAttempts: 1 },
          suite: { units: 800 },
        },
      },
    },
  }));
  const weakenedSha = tryCommitAllLooseSync(repo, { message: 'weaken budget' });
  assert.ok(weakenedSha !== undefined);

  const findings = await detectGateLoosening(repo, baseSha, weakenedSha);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.kind, 'policy-weakened');
  for (const fragment of [
    'Weakened testBudget.enforce',
    'Modified testBudget.modes.unit.adapter',
    'Weakened testBudget.modes.unit.existingCases',
    'Weakened testBudget.modes.unit.require.spawnAttempts',
    'Removed testBudget.modes.unit.require.cases',
    'Raised testBudget.modes.unit.unit.cases',
    'Removed testBudget.modes.unit.unit.sourceBytes',
    'Raised testBudget.modes.unit.unit.spawnAttempts',
    'Raised testBudget.modes.unit.suite.units',
  ]) {
    assert.ok(findings[0]?.detail.includes(fragment), `missing "${fragment}" in ${findings[0]?.detail}`);
  }

  await writeFile(join(repo, '.svega.json'), JSON.stringify({
    testBudget: {
      ...strictBudget,
      modes: {
        unit: {
          ...strictBudget.modes.unit,
          unit: { cases: 16, sourceBytes: 32768, spawnAttempts: 0 },
          suite: { units: 400 },
        },
      },
    },
  }));
  const tightenedSha = tryCommitAllLooseSync(repo, { message: 'tighten budget' });
  assert.ok(tightenedSha !== undefined);
  const tightenedFindings = await detectGateLoosening(repo, baseSha, tightenedSha);
  assert.deepEqual(tightenedFindings.filter((f) => f.kind === 'policy-weakened'), []);
});

test('svega check enforces structural testBudget on new oversized units and over-cap legacy debt without starting tests', async (t) => {
  const legacyBig = `// ${'x'.repeat(2048)}\n`;
  const { repo, baseSha, env } = await setupRepo(t, {
    '.svega.json': JSON.stringify({
      tests: { unit: { command: 'node --test' } },
      testBudget: {
        version: 1,
        modes: {
          unit: {
            adapter: 'node-test',
            unit: { sourceBytes: 1024 },
            suite: { units: 10 },
          },
        },
      },
    }),
    'legacy.test.js': legacyBig,
  });

  const approve = await runCliInProcess(['trust', 'approve', '--json'], { cwd: repo, env });
  assert.equal(approve.status, 0, approve.stderr);

  const cleanRes = await runCliInProcess(['check', '--base', baseSha, '--json'], { cwd: repo, env });
  assert.equal(cleanRes.status, 0, `${cleanRes.stderr}\n${cleanRes.stdout}`);
  const cleanJson = JSON.parse(cleanRes.stdout) as {
    readonly status: string;
    readonly testBudget?: readonly { readonly mode: string; readonly decision: { readonly kind: string; readonly coverage?: string } }[];
    readonly readiness?: { readonly testBudget?: { readonly modes: number } };
  };
  assert.equal(cleanJson.status, 'pass');
  assert.equal(cleanJson.testBudget?.[0]?.decision.kind, 'pass');
  assert.equal(cleanJson.testBudget?.[0]?.decision.coverage, 'structural-only');
  assert.equal(cleanJson.readiness?.testBudget?.modes, 1);

  await writeFile(join(repo, 'oversized-new.test.js'), `// ${'y'.repeat(1200)}\n`);
  const failNew = await runCliInProcess(['check', '--base', baseSha, '--json'], { cwd: repo, env });
  assert.equal(failNew.status, 1);
  assert.match(failNew.stdout, /test-budget\/sourceBytes/);
  assert.match(failNew.stdout, /oversized-new\.test\.js/);
  await rm(join(repo, 'oversized-new.test.js'));

  await writeFile(join(repo, 'legacy.test.js'), `${legacyBig}// extra\n`);
  const failGrow = await runCliInProcess(['check', '--base', baseSha, '--json'], { cwd: repo, env });
  assert.equal(failGrow.status, 1);
  assert.match(failGrow.stdout, /legacy\.test\.js regressed sourceBytes/);

  await writeFile(join(repo, 'legacy.test.js'), `// ${'x'.repeat(1500)}\n`);
  const passShrink = await runCliInProcess(['check', '--base', baseSha, '--json'], { cwd: repo, env });
  assert.equal(passShrink.status, 0, passShrink.stdout);

  const dryTest = await runCliInProcess(['test', '--mode', 'unit', '--dry-run', '--json'], { cwd: repo, env });
  assert.equal(dryTest.status, 0, dryTest.stderr);
  const dryJson = JSON.parse(dryTest.stdout) as { readonly testBudget?: { readonly adapter?: string } };
  assert.equal(dryJson.testBudget?.adapter, 'node-test');
});
