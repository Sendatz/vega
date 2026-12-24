import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { runSmokeChecks } from './tarball-smoke.mjs';

const [temp, tarball] = process.argv.slice(2);
try {
  assert.ok(temp, 'smoke-worker requires the temporary directory from tarball-smoke');
  await runSmokeChecks(temp, tarball);
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(`${inspect(error)}\n`);
}
