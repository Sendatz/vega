import assert from 'node:assert/strict';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { runSmokeChecks } from './tarball-smoke.mjs';
import { checkInstalledWindowsJob } from './windows-job-contract.mjs';

const [temp, tarball] = process.argv.slice(2);
try {
  assert.ok(temp, 'smoke-worker requires the temporary directory from tarball-smoke');
  await runSmokeChecks(temp, tarball);
  if (process.platform === 'win32') {
    await checkInstalledWindowsJob(temp, join(temp, 'installed', 'node_modules', '@sendatz', 'vega'));
  }
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(`${inspect(error)}\n`);
}
