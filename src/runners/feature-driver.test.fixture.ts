import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import type { VerifyDriverSpec } from '../types.js';
import type { FeatureDriverOptions } from './feature-driver.js';

const script = fileURLToPath(new URL('../../scripts/verification/feature-driver-fixture.mjs', import.meta.url));

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function fixtureCommand(mode: 'serve' | 'probe' | 'web' | 'api' | 'cli' | 'teardown'): string {
  return `${quote(process.execPath)} ${quote(script)} ${mode}`;
}

export async function featureDriverFixture(t: TestContext): Promise<FeatureDriverOptions> {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = await mkdtemp(join(await realpath(cache), 'feature driver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'target repo');
  await execGit(root, ['init', '--template=', '-b', 'main', repoRoot]);
  async function commit(message: string): Promise<string> {
    await execGit(repoRoot, ['add', '--all']);
    await execGit(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message]);
    return (await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim();
  }
  const original = join(repoRoot, 'src', 'old', 'pay.ts');
  await mkdir(join(repoRoot, 'src', 'old'), { recursive: true });
  await writeFile(original, 'export const pay = "capture the payment line";\nexport const retry = 3;\n');
  await writeFile(join(repoRoot, 'README.md'), 'readme\n');
  const baseSha = await commit('base');
  await mkdir(join(repoRoot, 'src', 'new'));
  await rename(original, join(repoRoot, 'src', 'new', 'pay.ts'));
  await writeFile(join(repoRoot, 'README.md'), 'readme changed\n');
  const headSha = await commit('head');

  const web: VerifyDriverSpec = {
    id: 'web', kind: 'web', start: fixtureCommand('serve'), diagnose: fixtureCommand('probe'),
    exercise: fixtureCommand('web'), teardown: fixtureCommand('teardown'), evidenceGlob: ['page.html'], timeoutMs: 10_000,
  };
  return {
    repoRoot, cacheRoot: join(root, 'run cache'), baseSha, headSha,
    featureMap: [
      { id: 'pay-web', coveredFiles: ['src/old'], driverId: 'web', scenario: 'checkout page shows paid', required: true },
      { id: 'pay-api', coveredFiles: ['src/new/pay.ts'], driverId: 'api', scenario: 'total is 42' },
      { id: 'pay-cli', coveredFiles: ['src/old/pay.ts'], driverId: 'cli', scenario: 'cli computes answer' },
      { id: 'unrelated', coveredFiles: ['docs'], driverId: 'cli' },
    ],
    drivers: [
      web,
      { ...web, id: 'api', kind: 'api', exercise: fixtureCommand('api'), evidenceGlob: ['api.json'] },
      { id: 'cli', kind: 'cli', exercise: fixtureCommand('cli'), evidenceGlob: ['env.json'], timeoutMs: 10_000 },
    ],
    authorization: { trust: 'trusted', approvedDriverIds: ['web', 'api', 'cli'] },
    expected: {
      'pay-web': '{"status":"paid","title":"Fixture Checkout"}',
      'pay-api': '{"currency":"USD","total":42}',
      'pay-cli': '{"answer":"42"}',
      unrelated: '{"answer":"42"}',
    },
  };
}
