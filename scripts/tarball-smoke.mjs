import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const expectedVersion = pkg.version;
const explicitTarball = process.argv[2] ? resolve(process.argv[2]) : undefined;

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

const temp = mkdtempSync(join(tmpdir(), 'svega-smoke-'));
try {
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

  execFileSync('npm', ['install', '--prefix', 'installed', '--no-audit', '--no-fund', tarballPath], {
    cwd: temp,
    stdio: 'inherit',
  });

  const installed = join(temp, 'installed');
  const cli = join(installed, 'node_modules', '@sendatz', 'vega', 'bin', 'svega');
  const sample = join(temp, 'sample');
  const cache = join(temp, 'cache');
  const home = join(temp, 'home');
  mkdirSync(sample, { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });

  execFileSync('git', ['init', '-q'], { cwd: sample });
  execFileSync('git', ['config', 'user.name', 'Smoke Test'], { cwd: sample });
  execFileSync('git', ['config', 'user.email', 'smoke@example.test'], { cwd: sample });
  writeFileSync(join(sample, 'package.json'), JSON.stringify({ name: 'smoke-app', version: '1.0.0' }));
  writeFileSync(join(sample, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }));
  writeFileSync(join(sample, 'index.ts'), 'export const ok: number = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: sample });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: sample });

  const env = { ...process.env, SVEGA_CACHE_DIR: cache };
  const runCli = (args, options = {}) => execFileSync(process.execPath, [cli, ...args], {
    cwd: installed,
    env,
    encoding: 'utf8',
    ...options,
  });

  const version = runCli(['--version']).trim();
  assert.equal(version, `svega ${expectedVersion}`, `Expected --version svega ${expectedVersion}, got ${version}`);

  const helpText = runCli(['--help']);
  for (const primary of ['init', 'status', 'check', 'pack', 'work', 'trust', 'doctor']) {
    assert.match(helpText, new RegExp(`\\b${primary}\\b`), `Primary command missing from --help: ${primary}`);
  }

  const allHelpText = runCli(['help', '--all']);
  for (const plumbing of ['hook', 'verdict', 'land', 'fleet', 'mission']) {
    assert.match(allHelpText, new RegExp(`\\b${plumbing}\\b`), `Plumbing command missing from help --all: ${plumbing}`);
  }

  const doctorJson = JSON.parse(runCli(['doctor', '--cwd', sample, '--home', home, '--json']));
  assert.ok(Array.isArray(doctorJson.checks), 'doctor --json must return checks');

  runCli(['init', '--cwd', sample, '--home', home]);
  assertNoDanglingSymlinks(home);

  const checkJson = JSON.parse(runCli(['check', '--full', '--cwd', sample, '--home', home, '--json']));
  assert.equal(checkJson.status, 'pass', `Expected check pass, got ${checkJson.status}`);

  const bootstrapJson = JSON.parse(runCli(['pack', 'bootstrap', '--cwd', sample, '--home', home, '--json']));
  assert.ok(bootstrapJson.proposal, 'pack bootstrap --json must return proposal');
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: sample, encoding: 'utf8' });
  assert.equal(dirty, '', 'Sample repository must remain untouched after pack bootstrap');

  const workAdd = JSON.parse(runCli(['work', 'add', 'smoke', '--change', '--cwd', sample, '--home', home, '--json']));
  assert.ok(workAdd.item?.id, 'work add --json must return an item ID');
  const workStatus = JSON.parse(runCli(['work', 'status', '--cwd', sample, '--home', home, '--json']));
  assert.ok(workStatus.items.some((item) => item.title === 'smoke'), 'work status must include added item');

  const sessionOut = runCli(['hook', 'session-start', 'claude', '--cwd', sample, '--home', home], {
    input: '{}',
  });
  const sessionParsed = JSON.parse(sessionOut);
  assert.equal(sessionParsed.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(sessionParsed.hookSpecificOutput?.additionalContext ?? '', /Vega uses built-in checks here/);

  process.stdout.write(`tarball-smoke pass (${expectedVersion})\n`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
