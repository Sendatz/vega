import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { execGit } from '../core/git.js';
import type { FeatureMapEntry, VerifyDriverSpec } from '../types.js';
import { runFeatureBaseline, type FeatureDriverOptions } from './feature-driver.js';
import { featureDriverFixture } from './feature-driver.test.fixture.js';

const retryFeature: FeatureMapEntry = { id: 'f', coveredFiles: ['src/old'], driverId: 'd', scenario: 'retries five times', required: true };

export const readRetry = `printf '{"retry":%s}' "$(tr -cd 0-9 < "$SVEGA_REPO_ROOT/src/old/pay.ts")" > "$SVEGA_OBSERVED_JSON"`;
export const failRetry = `${readRetry}; grep -q 'retry = 5' "$SVEGA_REPO_ROOT/src/old/pay.ts" || exit 1`;
export const oracle = { SVEGA_BEFORE_JSON: '{ "retry": 3 }' };

export async function retryOptions(
  t: TestContext, driver: Partial<VerifyDriverSpec> = {}, overrides: Partial<FeatureDriverOptions> = {},
): Promise<FeatureDriverOptions> {
  const fixture = await featureDriverFixture(t);
  const { repoRoot, baseSha } = fixture;
  await execGit(repoRoot, ['checkout', '--detach', baseSha]);
  await writeFile(join(repoRoot, 'src', 'old', 'pay.ts'), 'export const retry = 5;\n');
  await execGit(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qam', 'retry five times']);
  const headSha = (await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim();
  return {
    ...fixture, headSha,
    featureMap: [retryFeature],
    drivers: [{ id: 'd', kind: 'custom', timeoutMs: 10_000, exercise: readRetry, ...driver }],
    authorization: { trust: 'trusted', approvedDriverIds: ['d'] },
    expected: { f: '{"retry":5}' },
    ...overrides,
  };
}

export async function baselineOf(
  t: TestContext, driver: Partial<VerifyDriverSpec> = {}, overrides: Partial<FeatureDriverOptions> = {},
) {
  const run = await retryOptions(t, { exercise: failRetry, envTemplate: oracle, ...driver }, overrides);
  const report = await runFeatureBaseline(run);
  return { run, report, evidence: report.features[0] };
}
