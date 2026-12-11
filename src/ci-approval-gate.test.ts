import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const digestScript = join(project, 'scripts', 'ci-config-digest.mjs');
const approvalGateScript = join(project, 'scripts', 'ci-approval-gate.mjs');
const approvalVariable = 'SVEGA_APPROVED_CONFIG_SHA256';
const overlayText = '{"checks":[{"id":"protected","command":"printf protected"}]}\n';
const cruiserText = 'module.exports = { forbidden: [] };\n';
const executableFiles: ReadonlyMap<string, string> = new Map([
  ['.svega.json', overlayText],
  ['.dependency-cruiser.cjs', cruiserText],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function candidateFixture(t: TestContext, files: ReadonlyMap<string, string>) {
  const outer = mkdtempSync(join(tmpdir(), 'svega-approval-enforcement-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, 'candidate');
  mkdirSync(root, { recursive: true });
  for (const [path, content] of files) writeFileSync(join(root, path), content);
  return { outer, root };
}

function executableConfigDigest(root: string): string {
  const result = spawnSync(process.execPath, [digestScript, '--root', root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const parsed: unknown = JSON.parse(result.stdout);
  assert.ok(isRecord(parsed) && typeof parsed.configHash === 'string');
  assert.match(parsed.configHash, /^[a-f0-9]{64}$/);
  return parsed.configHash;
}

function runApprovalGate(root: string, outputPath: string, approvedDigest?: string) {
  const env = { ...process.env };
  delete env[approvalVariable];
  if (approvedDigest !== undefined) env[approvalVariable] = approvedDigest;
  return spawnSync(process.execPath, [approvalGateScript, '--root', root, '--output', outputPath], { encoding: 'utf8', env });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function overlayWithProtectedCommand(command: string): string {
  return JSON.stringify({ checks: [{ id: 'protected', command }] }, null, 2) + '\n';
}

function vegaTrustDigest(t: TestContext, files: ReadonlyMap<string, string>): string {
  const outer = mkdtempSync(join(tmpdir(), 'svega-approval-vega-digest-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, 'repo');
  const home = join(outer, 'home');
  mkdirSync(root);
  mkdirSync(home);
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [path, content] of files) writeFileSync(join(root, path), content);
  const result = spawnSync(process.execPath, [
    join(project, 'bin', 'svega'), 'trust', 'status', '--cwd', root, '--home', home, '--json',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const parsed: unknown = JSON.parse(result.stdout);
  assert.ok(isRecord(parsed) && typeof parsed.currentHash === 'string');
  return parsed.currentHash;
}

test('local enforcement digest matches the Vega trust digest for overlay and dependency-cruiser inputs', (t) => {
  const fixture = candidateFixture(t, executableFiles);

  assert.equal(executableConfigDigest(fixture.root), vegaTrustDigest(t, executableFiles));
});

test('approval gate passes only an exact independently approved digest without executing the checkout', (t) => {
  const files = new Map(executableFiles);
  const fixture = candidateFixture(t, files);
  const sentinel = join(fixture.outer, 'approval-gate-sentinel');
  files.set('.svega.json', overlayWithProtectedCommand(`printf approved > ${shellQuote(sentinel)}`));
  writeFileSync(join(fixture.root, '.svega.json'), files.get('.svega.json') ?? '');
  const approvedDigest = executableConfigDigest(fixture.root);
  const outputPath = join(fixture.outer, 'github-output');

  const missing = runApprovalGate(fixture.root, outputPath);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /requires independent approval/i);
  assert.equal(existsSync(outputPath), false);

  const approved = runApprovalGate(fixture.root, outputPath, approvedDigest);
  assert.equal(approved.status, 0, approved.stderr);
  assert.match(approved.stdout, /approved digest/);
  assert.match(readFileSync(outputPath, 'utf8'), new RegExp(`digest=${approvedDigest}\\n`));
  assert.match(readFileSync(outputPath, 'utf8'), /decision=approved\n/);
  assert.equal(existsSync(sentinel), false);

  files.set('.svega.json', overlayWithProtectedCommand(`printf changed > ${shellQuote(sentinel)}`));
  writeFileSync(join(fixture.root, '.svega.json'), files.get('.svega.json') ?? '');
  rmSync(outputPath, { force: true });
  const mismatch = runApprovalGate(fixture.root, outputPath, approvedDigest);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /does not match independently approved digest/i);
  assert.equal(existsSync(outputPath), false);
  assert.equal(existsSync(sentinel), false);
});

test('approval gate releases a revision with no executable-config input without approval', (t) => {
  const fixture = candidateFixture(t, new Map());
  const outputPath = join(fixture.outer, 'github-output');

  const result = runApprovalGate(fixture.root, outputPath);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no executable configuration/);
  assert.match(readFileSync(outputPath, 'utf8'), /decision=not-required\n/);
});

test('executable digest input rejects a symlinked overlay before reading outside the candidate', (t) => {
  const fixture = candidateFixture(t, new Map());
  const outside = join(fixture.outer, 'outside.svega.json');
  writeFileSync(outside, overlayWithProtectedCommand('printf escaped > escaped-marker'));
  symlinkSync(outside, join(fixture.root, '.svega.json'));

  const result = spawnSync(process.execPath, [digestScript, '--root', fixture.root], { encoding: 'utf8' });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /regular file|symlink/i);
});
