import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const LIMIT_MS = 20_000;
const CHILD_STATUS = 7;
const CHILD_OUTPUT = 'svega-job-child';
const CHILD_SCRIPT = `import { writeFileSync, writeSync } from 'node:fs';
writeFileSync(new URL('./entered', import.meta.url), process.argv.slice(2).join(' '));
try { writeSync(1, '${CHILD_OUTPUT}'); } catch {}
process.exitCode = ${CHILD_STATUS};
`;

export async function checkInstalledWindowsJob(temp, packageRoot) {
  const { launchWindowsJob } = await import(pathToFileURL(join(packageRoot, 'dist', 'runners', 'windows-job.js')).href);
  const root = mkdtempSync(join(resolve(temp), 'windows-job-contract-'));
  const script = join(root, 'child.mjs');
  const marker = join(root, 'entered');
  writeFileSync(script, CHILD_SCRIPT);

  const errors = [];
  const recordError = (error) => { errors.push(error.code ?? error.name); };
  let stdoutTail = Buffer.alloc(0);
  let stdoutBytes = 0;
  let stdoutExpected = false;
  let stderrBytes = 0;
  let scratch;
  let timedOut = false;
  const started = performance.now();
  const { child } = launchWindowsJob({
    platform: process.platform,
    systemRoot: process.env.SystemRoot,
    node: process.execPath,
    relay: script,
    temp: process.env.TEMP,
    tmp: process.env.TMP,
    makeScratch: () => {
      scratch = mkdtempSync(join(root, 'scratch-'));
      return scratch;
    },
    removeScratch: (path) => {
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch (error) {
        recordError(error);
      }
    },
    spawn: ({ file, args, cwd, env }) => spawn(file, args, {
      cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    }),
  });
  child.on('error', recordError);
  child.stdout.on('error', recordError).on('data', (chunk) => {
    stdoutBytes += chunk.length;
    const sample = Buffer.concat([stdoutTail, chunk]);
    stdoutExpected ||= sample.includes(CHILD_OUTPUT);
    stdoutTail = sample.subarray(1 - CHILD_OUTPUT.length);
  });
  child.stderr.on('error', recordError).on('data', (chunk) => { stderrBytes += chunk.length; });
  await new Promise((done) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, LIMIT_MS);
    child.once('close', () => {
      clearTimeout(timer);
      done();
    });
  });

  const outcome = {
    markerCorrect: existsSync(marker) && readFileSync(marker, 'utf8') === '--serve',
    status: child.exitCode,
    signal: child.signalCode,
    scratchRetired: scratch !== undefined && !existsSync(scratch),
    timedOut,
    errors,
  };
  process.stdout.write(`windows-job-contract ${JSON.stringify({
    ...outcome,
    elapsedMs: Math.round(performance.now() - started),
    stdoutExpected,
    stdoutBytes,
    stderrBytes,
  })}\n`);
  assert.deepEqual(outcome, {
    markerCorrect: true, status: CHILD_STATUS, signal: null, scratchRetired: true, timedOut: false, errors: [],
  }, 'Installed Windows job must run its child without console input and retire its scratch');
}
