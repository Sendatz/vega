import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCommandLaunch } from './core/agent-router.js';

const worktreeAssertion = "assert.ok(require('node:fs').statSync('.git').isFile());";

export const configuredUnitTest = `node --test-reporter=tap -e "
  const assert = require('node:assert/strict');
  require('node:test')('configured unit test', () => {
    ${worktreeAssertion}
  });
"`;

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function hookShellWord(path: string): string {
  if (process.platform === 'win32') return `"${path}"`;
  return /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'"'"'`)}'`;
}

let sharedMissionRunnerShim: string | undefined;

function tapLines(ok: boolean): readonly string[] {
  return [
    'TAP version 13',
    '# Subtest: Built-in test ran',
    `${ok ? 'ok' : 'not ok'} 1 - Built-in test ran`,
    '  ---',
    '  duration_ms: 0.1',
    "  type: 'test'",
    ...(ok ? [] : ["  code: 'ERR_ASSERTION'", "  error: 'ERR_ASSERTION'"]),
    '  ...',
    '1..1',
    '# tests 1',
    '# suites 0',
    `# pass ${ok ? 1 : 0}`,
    `# fail ${ok ? 0 : 1}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 1.0',
  ];
}

function tapOutput(ok: boolean): string {
  return `${tapLines(ok).join('\n')}\n`;
}

function getSharedMissionRunnerShim(): string {
  if (sharedMissionRunnerShim !== undefined) return sharedMissionRunnerShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-mission-runner-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const tapWords = (ok: boolean) => tapLines(ok).map(shellSingleQuote).join(' ');
  const shim = join(dir, 'fixture-runner');
  writeFileSync(
    shim,
    `#!/bin/sh
PATH="/usr/bin:/bin:\${PATH-}"
dir="\${0%/*}"
ok=0
if [ -f "$dir/expected.file" ]; then
  read -r target_file < "$dir/expected.file" || [ -n "$target_file" ]
  cmp -s -- "$target_file" "$dir/expected.txt" && ok=1
else
  [ -f .git ] && ok=1
fi
if [ "$ok" -eq 1 ]; then
  printf '%s\\n' ${tapWords(true)}
  exit 0
fi
printf '%s\\n' ${tapWords(false)}
exit 1
`,
    { mode: 0o755 },
  );
  sharedMissionRunnerShim = shim;
  return shim;
}

const npmShim = [
  '@ECHO off', 'SETLOCAL', 'SET "dp0=%~dp0"', 'SET "_prog=node"', '"%_prog%" "%dp0%\\fixture-runner.cjs" %*', '',
].join('\n');

function windowsMissionRunner(): string {
  return `const { existsSync, readFileSync, statSync } = require('node:fs');
const { join } = require('node:path');
let ok = false;
try {
  const expected = join(__dirname, 'expected.file');
  ok = existsSync(expected)
    ? readFileSync(readFileSync(expected, 'utf8').trimEnd()).equals(readFileSync(join(__dirname, 'expected.txt')))
    : statSync('.git').isFile();
} catch {}
process.stdout.write((ok ? ${JSON.stringify(tapOutput(true))} : ${JSON.stringify(tapOutput(false))}));
process.exitCode = ok ? 0 : 1;
`;
}

export function runMissionTestBinary(binary: string, cwd: string) {
  const env = { PATH: process.env.PATH, ComSpec: process.env.ComSpec };
  const launch = resolveCommandLaunch(binary, [], env, cwd);
  return spawnSync(launch.command, launch.args, {
    cwd, env, encoding: 'utf8', timeout: 5_000, windowsVerbatimArguments: launch.windowsVerbatimArguments ?? false,
  });
}

export function missionTestBinary(root: string, file?: string, text?: string): string {
  const binary = join(root, process.platform === 'win32' ? 'fixture-runner.cmd' : 'fixture-runner');
  if (file !== undefined) {
    writeFileSync(join(root, 'expected.file'), `${file}\n`);
    writeFileSync(join(root, 'expected.txt'), text ?? '');
  } else {
    rmSync(join(root, 'expected.file'), { force: true });
  }
  rmSync(binary, { force: true });
  if (process.platform === 'win32') {
    writeFileSync(join(root, 'fixture-runner.cjs'), windowsMissionRunner());
    writeFileSync(binary, npmShim);
  } else {
    symlinkSync(getSharedMissionRunnerShim(), binary);
  }
  return binary;
}
