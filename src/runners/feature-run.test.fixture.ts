import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import type { FeatureMapEntry, VerifyDriverSpec } from '../types.js';

export function setupFeatureRunEnv(): void {
  for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_ATTR_NOSYSTEM = '1';
  const nodeBin = dirname(process.execPath);
  if (!(process.env.PATH ?? '').startsWith(`${nodeBin}${delimiter}`)) {
    process.env.PATH = [nodeBin, process.env.PATH].join(delimiter);
  }
}

export const entry: FeatureMapEntry = {
  id: 'setting', driverId: 'reader', coveredFiles: ['value'], required: true, scenario: 'read setting',
};
export const exitReason = 'Exercise exited with 1: unset';

async function commit(repo: string, value: string): Promise<string> {
  await writeFile(join(repo, 'value'), value);
  await execGit(repo, ['add', 'value', 'exercise.cjs']);
  await execGit(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', value]);
  return (await execGit(repo, ['rev-parse', 'HEAD'])).trim();
}

export async function fixture(t: TestContext, commands: Partial<VerifyDriverSpec> = {}) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'feature run-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  const calls = join(root, 'calls');
  await mkdir(repoRoot);
  await execGit(repoRoot, ['init', '--template=', '-b', 'main']);
  await writeFile(join(repoRoot, 'exercise.cjs'), `
    const fs = require('node:fs');
    const env = process.env;
    const value = fs.readFileSync('value', 'utf8');
    fs.appendFileSync(env.CALLS, JSON.stringify([
      value, env.SVEGA_BASE_SHA, env.SVEGA_HEAD_SHA, env.SVEGA_FEATURE_ID,
      env.SVEGA_SCENARIO, env.SVEGA_WORKDIR, env.SVEGA_PORT, env.PATH,
    ]) + '\\n');
    fs.writeFileSync(env.SVEGA_OBSERVED_JSON, value);
    if (value === 'null' && process.argv[2] !== 'accept') {
      process.stderr.write('unset');
      process.exitCode = 1;
    }
  `);
  const baseSha = await commit(repoRoot, 'null');
  const headSha = await commit(repoRoot, 'false');
  const driver: VerifyDriverSpec = {
    id: entry.driverId, kind: 'cli', exercise: 'node exercise.cjs',
    envTemplate: { CALLS: calls }, evidenceGlob: ['observed.json'], ...commands,
  };
  return {
    repoRoot, runDir: join(root, 'runs'), calls, baseSha, headSha, entry, driver,
    operation: 'baseline' as const, oracle: { expected: false, before: { value: null } },
  };
}
