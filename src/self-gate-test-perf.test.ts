import assert from 'node:assert/strict';
import test from 'node:test';

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly fixHint: string;
}

type AuditTestFile = (relPath: string, text: string) => readonly Finding[];

async function loadAuditTestFile(): Promise<AuditTestFile> {
  const mod: unknown = await import(new URL('../scripts/self-gate.mjs', import.meta.url).href);
  const audit = typeof mod === 'object' && mod !== null && 'auditTestFile' in mod ? mod.auditTestFile : undefined;
  assert.equal(typeof audit, 'function');
  return audit as AuditTestFile;
}

const cliPath = ['dist', 'cli.js'].join('/');
const shimMode = ['0o7', '55'].join('');
const chmodName = ['chmod', 'Sync'].join('');

function rules(findings: readonly Finding[]): string[] {
  return findings.map((finding) => finding.rule);
}

test('accepts a fast in-process test file', async () => {
  const audit = await loadAuditTestFile();
  const text = "import test from 'node:test';\ntest('ok', async () => { await new Promise((r) => setTimeout(r, 50)); });\n";
  assert.deepEqual(audit('src/fast.test.ts', text), []);
});

test('blocks spawning the built CLI and points at runCliInProcess', async () => {
  const audit = await loadAuditTestFile();
  const findings = audit('src/new.test.ts', `spawnSync(process.execPath, ['${cliPath}', 'check']);\n`);
  assert.deepEqual(rules(findings), ['self/no-cli-subprocess-in-tests']);
  assert.match(findings[0]?.fixHint ?? '', /runCliInProcess/);
  assert.equal(findings[0]?.line, 1);
});

test('blocks per-test executable shims by mode literal and chmod call', async () => {
  const audit = await loadAuditTestFile();
  const byMode = audit('src/new.test.ts', `writeFileSync(p, body, { mode: ${shimMode} });\n`);
  const byChmod = audit('src/new.test.ts', `${chmodName}(p);\n`);
  assert.deepEqual(rules(byMode), ['self/no-per-test-exec-shims']);
  assert.deepEqual(rules(byChmod), ['self/no-per-test-exec-shims']);
  assert.match(byMode[0]?.fixHint ?? '', /symlinkSync/);
});

test('blocks multi-second real sleeps but allows short ones', async () => {
  const audit = await loadAuditTestFile();
  const long = audit('src/new.test.ts', 'setTimeout(resolve, 2500);\n');
  assert.deepEqual(rules(long), ['self/no-long-sleep-in-tests']);
  assert.deepEqual(audit('src/new.test.ts', 'setTimeout(resolve, 1999);\n'), []);
});
