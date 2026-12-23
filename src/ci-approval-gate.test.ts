import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initEmptyMainGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

interface ScriptResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

type DigestRunner = (input: { readonly argv: readonly string[] }) => ScriptResult;
type ApprovalGateRunner = (input: { readonly argv: readonly string[]; readonly env: NodeJS.ProcessEnv }) => ScriptResult;

const cacheRoot = resolveCacheRoot();
await ensureDir(cacheRoot);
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

const digestMod: unknown = await import(pathToFileURL(digestScript).href);
const gateMod: unknown = await import(pathToFileURL(approvalGateScript).href);
if (!isRecord(digestMod) || typeof digestMod.runCiConfigDigest !== 'function') {
  throw new Error('runCiConfigDigest export missing');
}
if (!isRecord(gateMod) || typeof gateMod.runCiApprovalGate !== 'function') {
  throw new Error('runCiApprovalGate export missing');
}
const runCiConfigDigest = digestMod.runCiConfigDigest as DigestRunner;
const runCiApprovalGate = gateMod.runCiApprovalGate as ApprovalGateRunner;

function candidateFixture(t: TestContext, files: ReadonlyMap<string, string>) {
  const outer = mkdtempSync(join(cacheRoot, 'svega-approval-enforcement-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, 'candidate');
  const home = join(outer, 'home');
  mkdirSync(root);
  mkdirSync(home);
  for (const [path, content] of files) writeFileSync(join(root, path), content);
  const env: NodeJS.ProcessEnv = {
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
    HOME: home,
    TMPDIR: outer,
    XDG_CONFIG_HOME: join(home, '.config'),
    SVEGA_CACHE_DIR: join(outer, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  };
  return { outer, root, home, env };
}

type Fixture = ReturnType<typeof candidateFixture>;

function runDigest({ root }: Fixture): ScriptResult {
  return runCiConfigDigest({ argv: ['--root', root] });
}

function executableConfigDigest(fixture: Fixture): string {
  const result = runDigest(fixture);
  assert.equal(result.status, 0, result.stderr);
  const parsed: unknown = JSON.parse(result.stdout);
  assert.ok(isRecord(parsed) && typeof parsed.configHash === 'string');
  assert.match(parsed.configHash, /^[a-f0-9]{64}$/);
  assert.equal(parsed.trustConfigHash, parsed.configHash);
  return parsed.configHash;
}

function runApprovalGate(fixture: Fixture, outputPath: string, approvedDigest?: string): ScriptResult {
  const env = { ...fixture.env };
  if (approvedDigest !== undefined) env[approvalVariable] = approvedDigest;
  return runCiApprovalGate({
    argv: ['--root', fixture.root, '--output', outputPath, '--report', join(fixture.outer, 'report.json')],
    env,
  });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function overlayWithProtectedCommand(command: string): string {
  return JSON.stringify({ checks: [{ id: 'protected', command }] }, null, 2) + '\n';
}

async function vegaTrustDigest(t: TestContext, files: ReadonlyMap<string, string>): Promise<string> {
  const { root, home, env } = candidateFixture(t, files);
  initEmptyMainGitRepo(root);
  const result = await runCliInProcess(['trust', 'status', '--cwd', root, '--home', home, '--json'], { cwd: root, env });
  assert.equal(result.code, 0, result.stderr);
  const parsed: unknown = JSON.parse(result.stdout);
  assert.ok(isRecord(parsed) && typeof parsed.currentHash === 'string');
  return parsed.currentHash;
}

test('local enforcement digest matches the Vega trust digest for overlay and dependency-cruiser inputs', async (t) => {
  const fixture = candidateFixture(t, executableFiles);

  assert.equal(executableConfigDigest(fixture), await vegaTrustDigest(t, executableFiles));
});

test('approval gate accepts the Vega trust digest for a dependency-cruiser config alone', async (t) => {
  const files = new Map([['.dependency-cruiser.cjs', cruiserText]]);
  const fixture = candidateFixture(t, files);
  const digest = await vegaTrustDigest(t, files);
  assert.equal(executableConfigDigest(fixture), digest);

  const outputPath = join(fixture.outer, 'github-output');
  const approved = runApprovalGate(fixture, outputPath, digest);
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(readFileSync(outputPath, 'utf8'), `digest=${digest}\ndecision=approved\n`);
});

test('one extra newline in the dependency-cruiser config invalidates its approval', async (t) => {
  const path = '.dependency-cruiser.cjs';
  const approvedDigest = await vegaTrustDigest(t, new Map([[path, cruiserText]]));
  const files = new Map([[path, cruiserText + '\n']]);
  const fixture = candidateFixture(t, files);
  const changedDigest = await vegaTrustDigest(t, files);
  assert.notEqual(changedDigest, approvedDigest);
  assert.equal(executableConfigDigest(fixture), changedDigest);

  const outputPath = join(fixture.outer, 'github-output');
  const mismatch = runApprovalGate(fixture, outputPath, approvedDigest);
  assert.equal(mismatch.status, 1);
  assert.equal(existsSync(outputPath), false);
  const report: unknown = JSON.parse(readFileSync(join(fixture.outer, 'report.json'), 'utf8'));
  assert.ok(isRecord(report));
  assert.equal(report.decision, 'mismatch');
  assert.equal(report.configHash, changedDigest);
  assert.equal(report.approvedDigest, approvedDigest);
});

test('approval gate passes only an exact independently approved digest without executing the checkout', (t) => {
  const files = new Map(executableFiles);
  const fixture = candidateFixture(t, files);
  const sentinel = join(fixture.outer, 'approval-gate-sentinel');
  files.set('.svega.json', overlayWithProtectedCommand(`printf approved > ${shellQuote(sentinel)}`));
  writeFileSync(join(fixture.root, '.svega.json'), files.get('.svega.json') ?? '');
  const approvedDigest = executableConfigDigest(fixture);
  const outputPath = join(fixture.outer, 'github-output');

  const missing = runApprovalGate(fixture, outputPath);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /requires independent approval/i);
  assert.equal(existsSync(outputPath), false);

  const approved = runApprovalGate(fixture, outputPath, approvedDigest);
  assert.equal(approved.status, 0, approved.stderr);
  assert.match(approved.stdout, /approved digest/);
  assert.match(readFileSync(outputPath, 'utf8'), new RegExp(`digest=${approvedDigest}\\n`));
  assert.match(readFileSync(outputPath, 'utf8'), /decision=approved\n/);
  assert.equal(existsSync(sentinel), false);

  files.set('.svega.json', overlayWithProtectedCommand(`printf changed > ${shellQuote(sentinel)}`));
  writeFileSync(join(fixture.root, '.svega.json'), files.get('.svega.json') ?? '');
  rmSync(outputPath, { force: true });
  const mismatch = runApprovalGate(fixture, outputPath, approvedDigest);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /does not match independently approved digest/i);
  assert.equal(existsSync(outputPath), false);
  assert.equal(existsSync(sentinel), false);
});

test('approval gate releases a revision with no executable-config input without approval', (t) => {
  const fixture = candidateFixture(t, new Map());
  const outputPath = join(fixture.outer, 'github-output');

  const result = runApprovalGate(fixture, outputPath);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no executable configuration/);
  assert.match(readFileSync(outputPath, 'utf8'), /decision=not-required\n/);
});

test('executable digest input rejects a symlinked overlay before reading outside the candidate', (t) => {
  const fixture = candidateFixture(t, new Map());
  const outside = join(fixture.outer, 'outside.svega.json');
  writeFileSync(outside, overlayWithProtectedCommand('printf escaped > escaped-marker'));
  symlinkSync(outside, join(fixture.root, '.svega.json'));

  const result = runDigest(fixture);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /regular file|symlink/i);
});
