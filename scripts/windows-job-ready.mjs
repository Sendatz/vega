import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const LIMIT_MS = 20_000;
const STOP_MS = 2_000;
const READY = Buffer.from('{"type":"ready"}\n');
const COMPILER_FILES = ['cs', 'cmdline', 'out', 'dll'];
const STAGES = [
  [/^ {2}Import-Module .*$/m, 'import-start', 'import-done'],
  [/^ {2}\[SvegaJob\]::Own\(\)$/m, 'compile-done', 'job-owned'],
  [/^ {2}\$relay = .*$/m, 'relay-start', 'relay-started'],
  [/^\} catch \{$/m, undefined, 'catch'],
];

const currentSystem = { platform: process.platform, systemRoot: process.env.SystemRoot, spawn };

const mark = (stage) => `  [IO.File]::AppendAllText($env:SVEGA_JOB_STAGES, '${stage} ')`;

function instrument(script) {
  return STAGES.reduce((text, [line, before, after]) => text.replace(line, (found) => [
    ...(before === undefined ? [] : [mark(before)]), found, mark(after),
  ].join('\n')), script);
}

function minimalCompile(script) {
  const marked = instrument(script);
  return [
    `${marked.slice(0, marked.indexOf('  Add-Type '))}  Add-Type -TypeDefinition 'public class WithNoMembers {}'`,
    mark('compile-done'), '  exit 0', '} catch {', mark('catch'), '  exit 125', '}', '',
  ].join('\n');
}

const withScript = (edit) => (args) => [...args.slice(0, -1), edit(args.at(-1))];

const DIAGNOSTICS = {
  supervisor: withScript(instrument),
  'minimal-compile': withScript(minimalCompile),
  'minimal-compile-default-input': (args) => (
    withScript(minimalCompile)(args.toSpliced(args.indexOf('-InputFormat'), 2))
  ),
};

function report(name, summary) {
  process.stdout.write(`windows-job ${name}: ${JSON.stringify(summary)}\n`);
}

function errorCode(error) {
  return /^[A-Z][A-Z0-9_]*$/.test(error?.code ?? '') ? error.code : 'UNKNOWN';
}

function observe({ child, retireScratch }, trial, note) {
  let head = Buffer.alloc(0);
  return new Promise((resolve) => {
    let grace;
    const deadline = setTimeout(() => {
      trial.timedOut = true;
      child.kill('SIGKILL');
      for (const stream of child.stdio) stream?.destroy();
      grace = setTimeout(() => {
        child.unref();
        resolve();
      }, STOP_MS);
    }, LIMIT_MS);
    const finish = () => {
      clearTimeout(deadline);
      clearTimeout(grace);
      resolve();
    };
    for (const stream of child.stdio) stream?.on('error', note);
    child.stdout.on('data', (chunk) => {
      trial.stdoutBytes += chunk.length;
      head = Buffer.concat([head, chunk]).subarray(0, READY.length);
      if (trial.ready || !head.equals(READY)) return;
      trial.ready = true;
      retireScratch();
      child.stdin?.end();
    });
    child.stderr.on('data', (chunk) => { trial.stderrBytes += chunk.length; });
    child.on('error', (error) => {
      note(error);
      if (child.pid === undefined) finish();
    });
    child.on('close', (status, signal) => {
      Object.assign(trial, { status, signal });
      finish();
    });
  });
}

async function runTrial({ launchWindowsJob, relay, temp, system }, stdin, change = (plan) => plan) {
  const started = performance.now();
  const trial = {
    ready: false, status: null, signal: null, timedOut: false, scratchRetired: false,
    errors: [], stdoutBytes: 0, stderrBytes: 0,
  };
  const note = (error) => { trial.errors.push(errorCode(error)); };
  let scratch;
  let job;
  try {
    job = launchWindowsJob({
      platform: system.platform,
      systemRoot: system.systemRoot,
      node: process.execPath,
      relay,
      temp: process.env.TEMP,
      tmp: process.env.TMP,
      makeScratch: () => {
        scratch = mkdtempSync(join(temp, 'windows-job-'));
        return scratch;
      },
      removeScratch: (path) => {
        try {
          const found = new Set(readdirSync(path).map((name) => extname(name)));
          trial.compilerFiles = Object.fromEntries(COMPILER_FILES.map((kind) => [kind, found.has(`.${kind}`)]));
          rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch (error) {
          note(error);
        }
      },
      spawn: (plan) => {
        const { file, args, cwd, env } = change(plan);
        return system.spawn(file, [...args], { cwd, env, windowsHide: true, stdio: [stdin, 'pipe', 'pipe'] });
      },
    });
    await observe(job, trial, note);
  } catch (error) {
    note(error);
  } finally {
    job?.retireScratch();
  }
  trial.scratchRetired = scratch !== undefined && !existsSync(scratch);
  trial.elapsedMs = Math.round(performance.now() - started);
  return trial;
}

async function diagnose(context) {
  const stages = mkdtempSync(join(context.temp, 'windows-job-stages-'));
  await Promise.all(Object.entries(DIAGNOSTICS).map(async ([name, changeArgs]) => {
    const file = join(stages, name);
    const trial = await runTrial(context, 'ignore', (plan) => ({
      ...plan, args: changeArgs(plan.args), env: { ...plan.env, SVEGA_JOB_STAGES: file },
    }));
    const lastStage = existsSync(file) ? readFileSync(file, 'utf8').trim().split(' ').at(-1) : 'none';
    report(`diagnostic ${name}`, { ...trial, lastStage });
  }));
}

export function stoppedCleanly(trial) {
  return trial.ready && trial.stdoutBytes === READY.length && trial.stderrBytes === 0
    && trial.status === 1 && trial.signal === null
    && !trial.timedOut && trial.scratchRetired && trial.errors.length === 0;
}

export async function checkWindowsJobReady(packageRoot, temp, system = currentSystem) {
  const runners = realpathSync(join(packageRoot, 'dist', 'runners'));
  const { launchWindowsJob } = await import(pathToFileURL(join(runners, 'windows-job.js')).href);
  const context = { launchWindowsJob, relay: join(runners, 'windows-relay.js'), temp, system };
  const trial = await runTrial(context, 'pipe');
  report('ready', trial);
  if (stoppedCleanly(trial)) return;
  try {
    await diagnose(context);
  } catch (error) {
    report('diagnostic', { error: errorCode(error) });
  }
  throw new Error('The installed Windows job did not become ready and stop cleanly');
}
