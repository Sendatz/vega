import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { withAmbientEnv } from '../core/signing-env.js';
import { fixture } from './specialized-runners.test.fixture.js';
import { runUiVerify } from './verify.js';

const reserved = [
  'SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY',
  'SVEGA_EXPECTED_JSON', 'SVEGA_BEFORE_JSON',
];
const synthetic = (prefix: string) => Object.fromEntries(reserved.map((key) => [key, prefix + key]));

for (const kind of ['playwright', 'custom'] as const) {
  test(`UI verification keeps receipt secrets and comparison data out of the ${kind} process`, async (t) => {
    const { worktreeRoot, cachePaths } = await fixture(t);
    const configPath = join(worktreeRoot, 'playwright.config.ts');
    await writeFile(configPath, 'export default {};');
    let seen: NodeJS.ProcessEnv = {};
    const report = await withAmbientEnv(
      { ...synthetic('ambient-'), AMBIENT_ONLY: 'kept', OVERRIDDEN: 'ambient' },
      () => runUiVerify({
        worktreeRoot, cachePaths, configPath, trustStatus: 'trusted',
        packConfig: {
          ...(kind === 'custom' ? { command: 'synthetic' } : {}),
          env: { ...synthetic('pack-'), OVERRIDDEN: 'pack', SVEGA_REPORT_PATH: join(worktreeRoot, 'unsafe.json') },
        },
        executor: async (_command, _args, _cwd, env) => {
          seen = env;
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }),
    );
    assert.equal(report.status, 'pass');
    assert.deepEqual(reserved.filter((key) => key in seen), []);
    assert.equal(seen['AMBIENT_ONLY'], 'kept');
    assert.equal(seen['OVERRIDDEN'], 'pack');
    assert.equal(seen['SVEGA_VERIFY_CONFIG'], configPath);
    assert.equal(seen['SVEGA_REPORT_PATH'], report.reportPath);
    assert.equal(seen['SVEGA_ARTIFACT_DIR'], join(dirname(report.reportPath ?? ''), 'artifacts'));
    assert.equal(seen['SVEGA_EVIDENCE_DIR'], dirname(report.reportPath ?? ''));
  });
}
