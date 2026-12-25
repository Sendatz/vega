import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { approvalVariable, evaluateIndependentApproval, independentApprovalError } from './ci-executable-config.mjs';

const apalacheVersion = '0.62.4';
const archiveSha256 = '8ac8488422c30d552735bae11b92a2d014d8e02e8608702acc08f9a2d8a9abb2';
const jarSha256 = 'e5223915507b65cc5f1638bd037ede60f8a4fc1644aff46355779f9b05df9262';
const preparationTimeoutMs = 300_000;
const gateFiles = new Set([
  '.github/workflows/ci.yml',
  '.github/workflows/ci-approval.yml',
  '.github/workflows/ci-approval-required.yml',
  '.github/workflows/release.yml',
  'scripts/ci-approval-contract.mjs',
  'scripts/ci-approval-producer.mjs',
  'scripts/ci-approval-consumer.mjs',
  'scripts/ci-approval-gate.mjs',
  'scripts/ci-executable-config.mjs',
  'scripts/ci-config-digest.mjs',
  'scripts/ci-self-check.mjs',
]);

function changedScope(root, env, args, command) {
  const event = args.event ?? env.GITHUB_EVENT_NAME ?? 'pull_request';
  if (event !== 'pull_request' && event !== 'push') throw new Error(`Unsupported GitHub event: ${event}`);
  const base = args.base ?? (event === 'push' ? env.PUSH_BEFORE_SHA : env.PR_BASE_SHA);
  if (!base || base === '0'.repeat(40)) throw new Error('CI base SHA is missing');

  function git(...argv) {
    const result = command('git', argv, { cwd: root, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.signal || result.status !== 0) {
      throw new Error(`git ${argv.join(' ')} failed: ${result.stderr || result.signal || result.status}`);
    }
    return result.stdout;
  }

  const baseSha = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
  git('merge-base', '--is-ancestor', baseSha, 'HEAD');
  const changed = git('diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', `${baseSha}..HEAD`, '--')
    .split('\0').filter(Boolean);
  const full = event === 'push' || changed.some(file =>
    gateFiles.has(file) || file === 'formal/manifest.json' || (file.startsWith('formal/') && file.endsWith('.qnt')));
  const specs = readSpecs(root);
  const selected = full ? specs : specs.filter(spec => changed.some(file => matchesCoverage(file, spec.coveredFiles)));
  const files = full ? unique([...changed, ...specs.flatMap(spec => spec.coveredFiles)]) : [];
  return { baseSha, full, files, ids: selected.map(spec => spec.id).sort() };
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readSpecs(root) {
  const manifestPath = join(root, 'formal', 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error('formal/manifest.json is missing');
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const list = isRecord(parsed) && 'specs' in parsed ? parsed.specs : parsed;
  if (!Array.isArray(list)) throw new Error('formal/manifest.json must contain a specs array');
  if (list.length === 0) throw new Error('no formal models declared in formal/manifest.json');
  return list.map((item, index) => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id) throw new Error(`formal manifest spec ${index} has no id`);
    if (typeof item.file !== 'string' || !item.file) throw new Error(`formal manifest spec ${item.id} has no file`);
    if (typeof item.witnessTest !== 'string' || !item.witnessTest) throw new Error(`formal manifest spec ${item.id} has no witnessTest`);
    if (!Array.isArray(item.coveredFiles) || item.coveredFiles.length === 0 || item.coveredFiles.some((file) => typeof file !== 'string' || !file)) {
      throw new Error(`formal manifest spec ${item.id} has no coveredFiles mapping`);
    }
    const modelPath = join(root, 'formal', item.file);
    const mutantPath = join(root, 'formal', item.file.replace(/\.qnt$/, '.broken.qnt'));
    if (!existsSync(modelPath)) throw new Error(`formal model is missing: ${item.file}`);
    if (!existsSync(mutantPath)) throw new Error(`broken mutant is missing for ${item.id}`);
    return { id: item.id, coveredFiles: item.coveredFiles };
  });
}

function matchesCoverage(file, coveredFiles) {
  return coveredFiles.some((covered) => file === covered || file.startsWith(`${covered}/`));
}

function unique(values) {
  return [...new Set(values)].sort();
}

function tail(text) {
  const limit = 12000;
  return text.length > limit ? text.slice(-limit) : text;
}

function validateReport(result, ids) {
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`built Vega terminated by signal ${result.signal}`);
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error('built Vega did not produce a JSON gate report');
  }
  const errors = [];
  if (result.status !== 0) errors.push(`built Vega exited with status ${result.status}`);
  if (report?.status !== 'pass') errors.push(`svega report status is ${report?.status}, required pass`);
  const models = report?.models ?? [];
  if (!Array.isArray(models) || models.some(model => !isRecord(model) || typeof model.id !== 'string')) {
    throw new Error('invalid model outcomes');
  }
  const actual = models.map(model => model.id).sort();
  if (actual.length !== ids.length || actual.some((id, index) => id !== ids[index])) {
    errors.push(`expected models [${ids.join(', ')}], received [${actual.join(', ')}]`);
  }
  const required = { solverStatus: 'pass', witnessStatus: 'pass', mutantStatus: 'pass', driftStatus: 'current' };
  for (const model of models) {
    for (const [field, value] of Object.entries(required)) {
      if (model[field] !== value) errors.push(`${model.id} ${field}=${model[field]}, required ${value}`);
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return models;
}

function prepareHome(root, env, input) {
  function outside(path) {
    const rel = relative(root, path);
    if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      throw new Error('CI home must be outside the tested worktree');
    }
    return path;
  }
  const cache = env.RUNNER_TEMP || env.SVEGA_CACHE_DIR || join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'svega');
  const dir = outside(resolve(root, input ?? cache));
  mkdirSync(dir, { recursive: true });
  const canonical = outside(realpathSync(dir));
  if (input !== undefined) return { home: canonical };
  const home = mkdtempSync(join(canonical, 'svega-ci-home-'));
  return { home, created: lstatSync(home, { bigint: true }) };
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function removeCreatedHome(home, created) {
  try {
    const current = lstatSync(home, { bigint: true, throwIfNoEntry: false });
    if (!current) throw new Error('the created directory is no longer at this path');
    if (current.dev !== created.dev || current.ino !== created.ino) {
      throw new Error('another entry replaced the created directory and was left intact');
    }
    rmSync(home, { recursive: true });
    if (lstatSync(home, { throwIfNoEntry: false })) throw new Error('an entry remains after removal');
    return undefined;
  } catch (error) {
    return `CI home cleanup failed for ${home}: ${errorText(error)}`;
  }
}

async function approveExactHash(root, home, configHash) {
  const trust = await import(new URL('../dist/core/trust.js', import.meta.url));
  const path = join(home, '.config', 'svega', 'trust.json');
  const store = await trust.loadTrustStore(path);
  await trust.saveTrustStore(trust.approveRepoTrust(store, root, configHash), path);
}

function preparationFailure(message, result) {
  const detail = [(result.stderr ?? '').trim(), (result.stdout ?? '').trim()].filter(Boolean).join('\n');
  throw new Error(`Apalache preparation failed: ${message}${detail ? `\n${tail(detail)}` : ''}`);
}

async function downloadArchive(url, path) {
  const response = await fetch(url, { signal: AbortSignal.timeout(preparationTimeoutMs) });
  if (!response.ok || !response.body) throw new Error(`Apalache download failed: HTTP ${response.status}`);
  await pipeline(response.body, createWriteStream(path, { flags: 'wx' }));
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifyFile(path, expected, hashFile) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Apalache preparation failed: missing regular file ${path}`);
  }
  const actual = await hashFile(path);
  if (actual !== expected) {
    throw new Error(`Apalache preparation failed: ${basename(path)} SHA-256 mismatch (expected ${expected}, got ${actual})`);
  }
}

async function prepareApalache(home, env, { command, download = downloadArchive, hashFile = sha256File }) {
  const dist = join(env.QUINT_HOME, `apalache-dist-${apalacheVersion}`);
  const executable = process.platform === 'win32' ? 'apalache-mc.bat' : 'apalache-mc';
  const solver = join(dist, 'apalache', 'bin', executable);
  const options = { cwd: home, encoding: 'utf8', env, timeout: preparationTimeoutMs, maxBuffer: 16 * 1024 * 1024 };
  if (!existsSync(solver)) {
    const temp = mkdtempSync(join(home, 'apalache-download-'));
    try {
      const archive = join(temp, 'apalache.tgz');
      await download(`https://github.com/apalache-mc/apalache/releases/download/v${apalacheVersion}/apalache.tgz`, archive);
      await verifyFile(archive, archiveSha256, hashFile);
      mkdirSync(dist, { recursive: true });
      const unpack = command('tar', ['-xzf', archive, '-C', dist], options);
      if (unpack.error) preparationFailure(unpack.error.message, unpack);
      if (unpack.signal || unpack.status !== 0) preparationFailure(`tar failed: ${unpack.signal ?? unpack.status}`, unpack);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (!lstatSync(solver, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Apalache preparation failed: pinned solver ${apalacheVersion} was not installed at ${solver}`);
  }
  await verifyFile(join(dist, 'apalache', 'lib', 'apalache.jar'), jarSha256, hashFile);
  const spec = join(home, 'ci-warmup.qnt');
  writeFileSync(spec, [
    'module CiWarmup {',
    '  var value: int',
    "  action init = value' = 0",
    "  action step = value' = value",
    '  val safetyInvariant = value == 0',
    '}',
    '',
  ].join('\n'));
  const result = command('quint', [
    'verify', spec,
    '--backend', 'apalache',
    '--main', 'CiWarmup',
    '--invariant', 'safetyInvariant',
    '--max-steps', '1',
  ], options);
  if (result.error) preparationFailure(result.error.message, result);
  if (result.signal) preparationFailure(`quint terminated by signal ${result.signal}`, result);
  if (result.status !== 0) preparationFailure(`quint exited with status ${String(result.status)}`, result);
  const output = [result.stderr, result.stdout].filter(Boolean).join('\n');
  if (!/^\[ok\]/m.test(output) && !/No violation found/i.test(output)) {
    preparationFailure('quint exited successfully without a verification proof marker', result);
  }
}

export async function runCiSelfCheck(argv, deps = {}) {
  const { cwd = process.cwd(), env = process.env, command = spawnSync,
    stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text) } = deps;
  try {
    const { values } = parseArgs({ args: argv, options: {
      base: { type: 'string' }, event: { type: 'string' }, home: { type: 'string' },
    } });
    const root = realpathSync(cwd);
    const approval = evaluateIndependentApproval(root, env[approvalVariable]);
    if (approval.decision !== 'approved' && approval.decision !== 'not-needed') {
      throw new Error(independentApprovalError(approval));
    }
    const { baseSha, full, files, ids } = changedScope(root, env, values, command);
    const { home, created } = prepareHome(root, env, values.home);
    const failures = [];
    let models;
    try {
      if (approval.decision === 'approved') {
        await approveExactHash(root, home, approval.configHash);
        stdout(`ci-self-check trust: executable inputs match independently approved digest ${approval.configHash}\n`);
      }
      const solverEnv = { ...env, QUINT_HOME: join(home, 'quint-home') };
      if (ids.length) {
        mkdirSync(solverEnv.QUINT_HOME, { recursive: true });
        await prepareApalache(home, solverEnv, { command, download: deps.download, hashFile: deps.hashFile });
        stdout(`ci-self-check formal: prepared pinned Apalache ${apalacheVersion}\n`);
      }
      const result = command(process.execPath, [
        join(root, 'bin', 'svega'), 'check', '--json', '--home', home, '--base', baseSha,
        ...files.map(file => `--files=${file}`),
      ], { cwd: root, encoding: 'utf8', env: solverEnv, maxBuffer: 32 * 1024 * 1024 });
      try {
        models = validateReport(result, ids);
      } catch (error) {
        if (result.stderr) stderr(`svega stderr:\n${tail(result.stderr)}\n`);
        if (result.stdout) stderr(`svega report tail:\n${tail(result.stdout)}\n`);
        throw error;
      }
    } catch (error) {
      failures.push(errorText(error));
      throw error;
    } finally {
      const cleanupFailure = created && removeCreatedHome(home, created);
      if (cleanupFailure) throw new Error([...failures, cleanupFailure].join('\n'));
    }
    stdout(`ci-self-check pass (mode=${full ? 'full' : 'mapped'}, base=${baseSha}, models=${ids.join(',') || 'none'})\n`);
    for (const model of models) {
      stdout(`${model.id} solver=${model.solverStatus} witness=${model.witnessStatus} mutant=${model.mutantStatus} drift=${model.driftStatus}\n`);
    }
    return 0;
  } catch (error) {
    stderr(`ci-self-check fail: ${errorText(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runCiSelfCheck(process.argv.slice(2));
}
