import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import type { VerifyDriverSpec } from '../types.js';
import { featureEnvironment } from './feature-environment.js';

export const baseline = {
  operation: 'baseline' as const,
  oracle: { expected: false, before: { value: null } },
};
export const failure = 'Exercise exited with 1: failed';

export function artifact(path: string, content: string) {
  return { path, sha256: createHash('sha256').update(content).digest('hex') };
}

export async function fixture(t: TestContext, commands: Partial<VerifyDriverSpec> = {}) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await mkdtemp(join(cacheRoot, 'feature session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = join(root, 'tree');
  const environment = featureEnvironment({
    featureDir: root, tree, baseSha: 'base', headSha: 'head', featureId: 'demo',
    scenario: 'example', port: 0, envTemplate: undefined, path: dirname(process.execPath),
  });
  for (const dir of [tree, environment.workdir, environment.tmpDir, environment.evidenceDir, environment.serviceEvidenceDir]) {
    await mkdir(dir, { mode: 0o700 });
  }
  await writeFile(join(tree, 'exercise.cjs'), `
    const fs = require('node:fs');
    const before = process.argv[2] === 'baseline';
    fs.appendFileSync('calls', 'x');
    fs.writeFileSync(process.env.SVEGA_OBSERVED_JSON, before ? 'null' : 'false');
    fs.writeFileSync(require('node:path').join(process.env.SVEGA_EVIDENCE_DIR, 'run.log'), 'exercise');
    if (before) {
      process.stderr.write('failed');
      process.exitCode = 1;
    }
  `);
  const driver: VerifyDriverSpec = {
    id: 'demo', kind: 'cli', exercise: 'node exercise.cjs', evidenceGlob: ['run.log'], ...commands,
  };
  return { tree, environment, driver, operation: 'change' as const, oracle: { expected: false } };
}
