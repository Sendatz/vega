import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import type { VerifyDriverSpec } from '../types.js';
import type { FeatureDriverOptions, FeatureDriverReport } from './feature-driver.js';

export function setupFeatureDriverCoreEnv(): void {
  for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_ATTR_NOSYSTEM = '1';
  const nodeBin = dirname(process.execPath);
  if (!(process.env.PATH ?? '').startsWith(`${nodeBin}${delimiter}`)) {
    process.env.PATH = [nodeBin, process.env.PATH].join(delimiter);
  }
}

export const entry = { id: 'setting', driverId: 'reader', required: true, scenario: 'read setting', coveredFiles: ['value'] };
export const changedPaths = ['guide.md', 'value'];

export async function fixture(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(await realpath(cacheRoot), 'feature driver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  const calls = join(root, 'calls');
  await execGit(root, ['init', '--template=', '-b', 'main', repoRoot]);
  async function commit(value: string) {
    await writeFile(join(repoRoot, 'value'), value);
    await execGit(repoRoot, ['add', '--all']);
    await execGit(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', value]);
    return (await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim();
  }
  const baseSha = await commit('false');
  await writeFile(join(repoRoot, 'guide.md'), 'unmapped');
  const headSha = await commit('true');
  const driver: VerifyDriverSpec = {
    id: 'reader', kind: 'cli', envTemplate: { CALLS: calls, SVEGA_BEFORE_JSON: 'false' },
    exercise: `
      echo "$SVEGA_FEATURE_ID" >> "$CALLS"
      cat value > "$SVEGA_OBSERVED_JSON"
      test "$(cat value)" = true || { echo disabled >&2; exit 1; }
    `,
    teardown: 'echo "done $SVEGA_FEATURE_ID" >> "$CALLS"',
  };
  const options: FeatureDriverOptions = {
    repoRoot, cacheRoot: join(root, 'run cache'), baseSha: 'main^', headSha: 'main',
    featureMap: [entry], drivers: [driver], expected: { setting: 'true' },
    authorization: { trust: 'trusted', approvedDriverIds: ['reader'] },
  };
  const summary = { baseSha, headSha, changedPaths, uncoveredPaths: ['guide.md'], requiredFeatureIds: ['setting'] };
  return { options, summary, driver, calls };
}

export async function assertBlocked(
  input: Awaited<ReturnType<typeof fixture>>, report: FeatureDriverReport, reason: string,
) {
  const { runDir, ...result } = report;
  assert.ok(runDir);
  assert.equal(dirname(runDir), input.options.cacheRoot);
  assert.deepEqual(result, {
    ...input.summary, status: 'fail', features: [{
      featureId: 'setting', driverId: 'reader', required: true, scenario: 'read setting',
      status: 'blocked', reasons: [reason], steps: {}, artifacts: [],
    }],
  });
  await assert.rejects(readFile(input.calls), { code: 'ENOENT' });
}
