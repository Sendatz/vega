import assert from 'node:assert/strict';
import { execFile, execFileSync, execSync, spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkBoundedCommands } from './bounded-contract.mjs';
import { checkInstalledGit } from './git-contract.mjs';
import { execNpm } from './npm-exec.mjs';
import { superviseSmoke } from './smoke-process.mjs';
import { checkWindowsJobReady } from './windows-job-ready.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const expectedVersion = pkg.version;
const scriptPath = fileURLToPath(import.meta.url);
const workerPath = fileURLToPath(new URL('./smoke-worker.mjs', import.meta.url));

function assertNoDanglingSymlinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) {
      assert.ok(statSync(full, { throwIfNoEntry: false }) !== undefined, `Dangling symlink: ${full}`);
    } else if (info.isDirectory()) {
      assertNoDanglingSymlinks(full);
    }
  }
}

export async function runSmokeChecks(temp, explicitTarball) {
  let tarballPath;
  if (explicitTarball !== undefined) {
    tarballPath = explicitTarball;
  } else {
    const [pack] = JSON.parse(execSync('npm pack --json', {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, npm_config_pack_destination: temp },
    }));
    tarballPath = join(temp, 'package.tgz');
    renameSync(join(temp, pack.filename), tarballPath);
  }

  execNpm(['install', '--prefix', 'installed', '--no-audit', '--no-fund', tarballPath], {
    cwd: temp,
    stdio: 'inherit',
  });

  const installed = join(temp, 'installed');
  const packageRoot = join(installed, 'node_modules', '@sendatz', 'vega');
  await checkInstalledGit(temp, packageRoot);
  if (process.platform === 'win32') await checkBoundedCommands(packageRoot, temp);
  const cli = join(packageRoot, 'bin', 'svega');
  const sample = join(temp, 'sample');
  const cache = join(temp, 'cache');
  const home = join(temp, 'home');
  mkdirSync(sample, { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });

  execFileSync('git', ['init', '-q'], { cwd: sample });
  writeFileSync(join(sample, 'package.json'), JSON.stringify({ name: 'smoke-app', version: '1.0.0' }));
  writeFileSync(join(sample, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, lib: ['es5'], types: [] },
  }));
  writeFileSync(join(sample, 'index.ts'), 'export const ok: number = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: sample });
  execFileSync('git', ['-c', 'user.name=Smoke Test', '-c', 'user.email=smoke@example.test', 'commit', '-q', '-m', 'init'], { cwd: sample });

  const compileCache = join(temp, 'compile-cache');
  mkdirSync(compileCache, { recursive: true });
  const env = { ...process.env, SVEGA_CACHE_DIR: cache, NODE_COMPILE_CACHE: compileCache };
  const runCliAsync = (args, input) => new Promise((res, rej) => {
    const child = execFile(process.execPath, [cli, ...args], { cwd: installed, env, encoding: 'utf8' }, (err, stdout) => {
      if (err) rej(err);
      else res(stdout);
    });
    if (input !== undefined && child.stdin) child.stdin.end(input);
  });

  const version = (await runCliAsync(['--version'])).trim();
  assert.equal(version, `svega ${expectedVersion}`, `Expected --version svega ${expectedVersion}, got ${version}`);

  const [helpText, allHelpText, doctorRaw] = await Promise.all([
    runCliAsync(['--help']),
    runCliAsync(['help', '--all']),
    runCliAsync(['doctor', '--cwd', sample, '--home', home, '--json']),
  ]);
  for (const primary of ['init', 'doctor', 'status', 'check', 'pack', 'trust', 'task']) {
    assert.match(helpText, new RegExp(`\\b${primary}\\b`), `Primary command missing from --help: ${primary}`);
  }
  for (const advanced of ['hook', 'pr', 'parallel-tasks', 'job-run']) {
    assert.match(allHelpText, new RegExp(`\\b${advanced}\\b`), `Advanced command missing from help --all: ${advanced}`);
  }
  const doctorJson = JSON.parse(doctorRaw);
  assert.ok(Array.isArray(doctorJson.checks), 'doctor --json must return checks');

  await runCliAsync(['init', '--cwd', sample, '--home', home]);
  assertNoDanglingSymlinks(home);

  const [statusText, statusRaw, checkRaw, bootstrapRaw, sessionOut] = await Promise.all([
    runCliAsync(['status', '--cwd', sample, '--home', home]),
    runCliAsync(['status', '--cwd', sample, '--home', home, '--json']),
    runCliAsync(['check', '--full', '--cwd', sample, '--home', home, '--json']),
    runCliAsync(['pack', 'generate', '--cwd', sample, '--home', home, '--json']),
    runCliAsync(['hook', 'session-start', 'claude', '--cwd', sample, '--home', home], '{}'),
  ]);
  assert.match(statusText, /Check setup\s+Built-in checks only/, 'status must report Built-in checks only');
  const statusJson = JSON.parse(statusRaw);
  assert.equal(statusJson.readiness?.level, 'built-in-only', 'status --json must report built-in-only');
  const checkJson = JSON.parse(checkRaw);
  assert.equal(checkJson.status, 'pass', `Expected check pass, got ${checkJson.status}`);
  const bootstrapJson = JSON.parse(bootstrapRaw);
  assert.ok(bootstrapJson.proposal, 'pack generate --json must return proposal');
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: sample, encoding: 'utf8' });
  assert.equal(dirty, '', 'Sample repository must remain untouched after pack generate');

  const workAdd = JSON.parse(await runCliAsync(['task', 'add', 'Fix empty search results', '--change', '--cwd', sample, '--home', home, '--json']));
  assert.equal(workAdd.item?.id, 'task-1', 'task add --json must return task-1');
  assert.equal(workAdd.item?.title, 'Fix empty search results', 'task add --json must preserve title');
  const [workStatusText, workStatusRaw] = await Promise.all([
    runCliAsync(['task', 'status', '--cwd', sample, '--home', home]),
    runCliAsync(['task', 'status', '--cwd', sample, '--home', home, '--json']),
  ]);
  assert.match(workStatusText, /task-1/, 'task status text must show task-1');
  assert.match(workStatusText, /Fix empty search results/, 'task status text must show task title');
  const workStatus = JSON.parse(workStatusRaw);
  assert.ok(
    workStatus.items.some((item) => item.id === 'task-1' && item.title === 'Fix empty search results'),
    'task status --json must include task-1 and its title',
  );

  const sessionParsed = JSON.parse(sessionOut);
  assert.equal(sessionParsed.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(sessionParsed.hookSpecificOutput?.additionalContext ?? '', /Vega uses built-in checks here/);

  if (process.platform === 'win32') {
    const router = join(installed, 'node_modules', '@sendatz', 'vega', 'dist', 'core', 'agent-router.js');
    const { resolveCommandLaunch } = await import(pathToFileURL(router).href);
    writeFileSync(join(temp, 'agent.BAT'), `@echo off\r\n"${process.execPath}" -p "JSON.stringify(process.argv.slice(1))" -- %*\r\n`);
    const batchEnv = { ...process.env, PATH: temp, PATHEXT: '.BAT' };
    const args = ['review this', '', 'C:\\work tree\\'];
    const launch = resolveCommandLaunch('agent', args, batchEnv);
    const child = spawnSync(launch.command, launch.args, { env: batchEnv, windowsVerbatimArguments: true, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), args, 'batch launchers must receive arguments unchanged');
    await checkWindowsJobReady(packageRoot, temp);
  }

}

async function main(tarballArgs) {
  const temp = mkdtempSync(join(tmpdir(), 'svega-smoke-'));
  let result;
  try {
    result = await superviseSmoke([workerPath, temp, ...tarballArgs]);
    if (result.status !== 0) {
      process.exitCode = result.status;
      process.stderr.write(`tarball-smoke fail: ${result.failure}\n`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 1_000 });
  }
  if (result.status === 0) process.stdout.write(`tarball-smoke pass (${expectedVersion})\n`);
}

const entry = process.argv[1];
if (entry !== undefined && existsSync(entry) && realpathSync(entry) === realpathSync(scriptPath)) {
  await main(process.argv[2] ? [resolve(process.argv[2])] : []);
}
