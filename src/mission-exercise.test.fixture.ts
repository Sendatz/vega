import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

let sharedMissionRunnerShim: string | undefined;

function getSharedMissionRunnerShim(): string {
  if (sharedMissionRunnerShim !== undefined) return sharedMissionRunnerShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-mission-runner-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const tapLines = (ok: boolean) => [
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
  ].map(shellSingleQuote).join(' ');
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
  printf '%s\\n' ${tapLines(true)}
  exit 0
fi
printf '%s\\n' ${tapLines(false)}
exit 1
`,
    { mode: 0o755 },
  );
  sharedMissionRunnerShim = shim;
  return shim;
}

export function missionTestBinary(root: string, file?: string, text?: string): string {
  const binary = join(root, 'fixture-runner');
  if (file !== undefined) {
    writeFileSync(join(root, 'expected.file'), `${file}\n`);
    writeFileSync(join(root, 'expected.txt'), text ?? '');
  } else {
    rmSync(join(root, 'expected.file'), { force: true });
  }
  rmSync(binary, { force: true });
  symlinkSync(getSharedMissionRunnerShim(), binary);
  return binary;
}
