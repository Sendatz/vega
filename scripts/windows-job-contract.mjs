import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

const LIMIT_MS = 20_000;
const CHILD_STATUS = 7;
const CHILD_OUTPUT = 'svega-job-child';
const CHILD_SCRIPT = `import { writeFileSync, writeSync } from 'node:fs';
writeFileSync(new URL('./entered', import.meta.url), process.argv.slice(2).join(' '));
try { writeSync(1, '${CHILD_OUTPUT}'); } catch {}
process.exitCode = ${CHILD_STATUS};
`;

const DIAGNOSTIC_LIMIT_MS = 15_000;
const STAGES = [
  ['entered', '  Add-Type -TypeDefinition'],
  ['compiled', '  [SvegaJob]::Own()'],
  ['owned', '  $env:TEMP = '],
  ['starting', '  $relay = '],
  ['started', '  $relay.WaitForExit()'],
  ['exited', '  exit $relay.ExitCode'],
  ['caught', '  [Console]::Error'],
];
const SAMPLES = [
  { name: 'scrubbed' },
  { name: 'system', system: true },
  { name: 'profile', profile: true },
  { name: 'system-profile', system: true, profile: true },
  { name: 'plain', command: `exit ${CHILD_STATUS}` },
];

function traceCommand(command) {
  return STAGES.reduce((text, [name, anchor], index) => {
    const parts = text.split(anchor);
    assert.equal(parts.length, 2, `Supervisor stage ${name} must have one anchor`);
    return parts.join(`  [System.IO.File]::AppendAllText($env:SVEGA_JOB_TRACE, '${index + 1}')\n${anchor}`);
  }, command);
}

function systemValues(systemRoot) {
  return {
    windir: systemRoot,
    SystemDrive: systemRoot.slice(0, 2),
    ComSpec: win32.join(systemRoot, 'System32', 'cmd.exe'),
  };
}

function profileValues(directory) {
  const profile = join(directory, 'profile');
  const roaming = join(profile, 'AppData', 'Roaming');
  const local = join(profile, 'AppData', 'Local');
  mkdirSync(roaming, { recursive: true });
  mkdirSync(local, { recursive: true });
  return {
    USERPROFILE: profile,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    PSModuleAnalysisCachePath: join(directory, 'module-analysis-cache'),
  };
}

async function runDiagnosticSample(launchWindowsJob, root, sample) {
  const directory = join(root, sample.name);
  mkdirSync(directory);
  const script = join(directory, 'child.mjs');
  const marker = join(directory, 'entered');
  const trace = join(directory, 'trace');
  writeFileSync(script, CHILD_SCRIPT);

  const errors = [];
  const recordError = (error) => { errors.push(error.code ?? error.name); };
  const output = [];
  let stderrBytes = 0;
  let scratch;
  let timedOut = false;
  const started = performance.now();
  const { child } = launchWindowsJob({
    platform: process.platform,
    systemRoot: process.env.SystemRoot,
    node: process.execPath,
    relay: script,
    temp: directory,
    tmp: directory,
    makeScratch: () => {
      scratch = mkdtempSync(join(directory, 'scratch-'));
      return scratch;
    },
    removeScratch: (path) => {
      try {
        rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch (error) {
        recordError(error);
      }
    },
    spawn: ({ file, args, cwd, env }) => spawn(
      file,
      [...args.slice(0, -1), sample.command ?? traceCommand(args.at(-1))],
      {
        cwd,
        env: {
          ...env,
          ...(sample.system ? systemValues(env.SystemRoot) : {}),
          ...(sample.profile ? profileValues(directory) : {}),
          SVEGA_JOB_TRACE: trace,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    ),
  });
  child.on('error', recordError);
  child.stdout.on('error', recordError).on('data', (chunk) => { output.push(chunk); });
  child.stderr.on('error', recordError).on('data', (chunk) => { stderrBytes += chunk.length; });
  await new Promise((done) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      child.stdout.destroy();
      child.stderr.destroy();
    }, DIAGNOSTIC_LIMIT_MS);
    child.once('close', () => {
      clearTimeout(timer);
      done();
    });
  });

  const stdout = Buffer.concat(output);
  const reached = existsSync(trace) ? [...readFileSync(trace, 'utf8')] : [];
  return {
    stages: reached.flatMap((id) => STAGES[Number(id) - 1]?.[0] ?? []),
    timedOut,
    status: child.exitCode,
    signal: child.signalCode,
    markerCorrect: existsSync(marker) && readFileSync(marker, 'utf8') === '--serve',
    scratchRetired: scratch !== undefined && !existsSync(scratch),
    elapsedMs: Math.round(performance.now() - started),
    stdoutExpected: stdout.includes(CHILD_OUTPUT),
    stdoutBytes: stdout.length,
    stderrBytes,
    errors,
  };
}

async function reportTimeoutDiagnostics(launchWindowsJob, root) {
  const results = await Promise.allSettled(
    SAMPLES.map((sample) => runDiagnosticSample(launchWindowsJob, root, sample)),
  );
  for (const [index, result] of results.entries()) {
    const report = result.status === 'fulfilled'
      ? result.value
      : { errors: [result.reason.code ?? result.reason.name] };
    process.stdout.write(`windows-job-diagnostic ${JSON.stringify({ sample: SAMPLES[index].name, ...report })}\n`);
  }
}

export async function checkInstalledWindowsJob(temp, packageRoot) {
  const { launchWindowsJob } = await import(pathToFileURL(join(packageRoot, 'dist', 'runners', 'windows-job.js')).href);
  const root = mkdtempSync(join(resolve(temp), 'windows-job-contract-'));
  const script = join(root, 'child.mjs');
  const marker = join(root, 'entered');
  writeFileSync(script, CHILD_SCRIPT);

  const errors = [];
  const recordError = (error) => { errors.push(error.code ?? error.name); };
  const output = [];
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
  child.stdout.on('error', recordError).on('data', (chunk) => { output.push(chunk); });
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

  const stdout = Buffer.concat(output);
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
    stdoutExpected: stdout.includes(CHILD_OUTPUT),
    stdoutBytes: stdout.length,
    stderrBytes,
  })}\n`);
  if (timedOut && process.platform === 'win32') {
    await reportTimeoutDiagnostics(launchWindowsJob, root);
  }
  assert.deepEqual(outcome, {
    markerCorrect: true, status: CHILD_STATUS, signal: null, scratchRetired: true, timedOut: false, errors: [],
  }, 'Installed Windows job must run its child without console input and retire its scratch');
}
