import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  discoverModelCatalog,
  inspectFormalDirectoryAssets,
  matchCoveredPaths,
  normalizeRepoRelativePath,
  scanModelHints,
} from './model-catalog.js';

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('discoverModelCatalog unions repository formal/, repositoryModelDirs, and pack formalDirs without executing anything', (t) => {
  const root = makeTempDir(t, 'svega-catalog-union-');
  const repo = join(root, 'repo');
  const packFormal = join(root, 'external-pack', 'formal');
  mkdirSync(join(repo, 'formal'), { recursive: true });
  mkdirSync(join(repo, 'specs', 'quint'), { recursive: true });
  mkdirSync(packFormal, { recursive: true });

  writeFileSync(join(repo, 'formal', 'ledger.qnt'), 'module Ledger {}\n');
  writeFileSync(join(repo, 'formal', 'ledger.broken.qnt'), 'module Ledger {}\n');
  writeFileSync(join(repo, 'formal', 'manifest.json'), JSON.stringify({
    specs: [{
      id: 'ledger-balance',
      file: 'ledger.qnt',
      main: 'Ledger',
      invariant: 'conserved',
      witnessTest: 'transferWitness',
      bounds: '6',
      coveredFiles: ['./src/ledger/', 'src/pay/retry.ts'],
      syncedCommitSha: 'abcdef1234',
    }],
  }));

  writeFileSync(join(repo, 'specs', 'quint', 'queue.qnt'), 'module Queue {}\n');
  writeFileSync(join(packFormal, 'retry.qnt'), 'module Retry {}\n');
  writeFileSync(join(packFormal, 'manifest.json'), JSON.stringify([{
    id: 'retry-once',
    file: './retry.qnt',
    main: 'Retry',
    invariant: 'atMostOnce',
    bounds: '4',
    coveredFiles: ['src/jobs/retry.ts'],
  }]));

  const catalog = discoverModelCatalog({
    worktreeRoot: repo,
    repositoryModelDirs: ['specs/quint', './formal'],
    packFormalDirs: [{ dir: packFormal, packId: 'team-pack', packScope: 'team' }],
  });

  assert.equal(catalog.diagnostics.length, 0);
  assert.equal(catalog.truncated, false);
  assert.equal(catalog.roots.length, 3);
  assert.deepEqual(catalog.entries.map((entry) => entry.id), ['retry-once', 'ledger-balance', 'queue']);

  const packEntry = catalog.entries.find((entry) => entry.id === 'retry-once');
  assert.equal(packEntry?.origin.source, 'pack');
  assert.equal(packEntry?.origin.packId, 'team-pack');
  assert.equal(packEntry?.origin.packScope, 'team');
  assert.deepEqual(packEntry?.coveredFiles, ['src/jobs/retry.ts']);

  const repoEntry = catalog.entries.find((entry) => entry.id === 'ledger-balance');
  assert.equal(repoEntry?.origin.source, 'repository');
  assert.equal(repoEntry?.witnessTest, 'transferWitness');
  assert.equal(repoEntry?.bounds, '6');
  assert.deepEqual(repoEntry?.coveredFiles, ['src/ledger', 'src/pay/retry.ts']);
  assert.ok(repoEntry?.mutantFile?.endsWith('ledger.broken.qnt'));
  assert.deepEqual(repoEntry?.incompleteReasons, []);

  const looseEntry = catalog.entries.find((entry) => entry.id === 'queue');
  assert.ok(looseEntry?.incompleteReasons.includes('loose model (no manifest)'));
  assert.ok(looseEntry?.incompleteReasons.includes('missing invariant'));
});

test('normalizeRepoRelativePath normalizes clean paths and rejects escapes, absolutes, UNC, and wildcards', () => {
  assert.deepEqual(normalizeRepoRelativePath('./src/pay/'), { ok: true, path: 'src/pay' });
  assert.deepEqual(normalizeRepoRelativePath('src\\My Folder\\Retry File.ts'), { ok: true, path: 'src/My Folder/Retry File.ts' });
  assert.deepEqual(normalizeRepoRelativePath('src/C:secret'), { ok: true, path: 'src/C:secret' });

  for (const bad of [
    '',
    '   ',
    '.',
    './',
    '/',
    '/etc/passwd',
    'C:\\Users\\demo\\file.ts',
    'C:secret',
    './C:secret',
    '\\\\server\\share\\file.ts',
    '//server/share/file.ts',
    '../secret.ts',
    'src/../secret.ts',
    'src/*.ts',
    'src/pay?.ts',
    'src/[a-z].ts',
    'src/a//b.ts',
    'src/\0bad.ts',
  ]) {
    const res = normalizeRepoRelativePath(bad);
    assert.equal(res.ok, false, `Expected "${bad}" to be rejected`);
  }
});

test('matchCoveredPaths enforces component-prefix matching and includes model, mutant, and manifest edits', (t) => {
  const repo = makeTempDir(t, 'svega-catalog-match-');
  mkdirSync(join(repo, 'formal'), { recursive: true });
  writeFileSync(join(repo, 'formal', 'pay.qnt'), 'module Pay {}\n');
  writeFileSync(join(repo, 'formal', 'pay.broken.qnt'), 'module Pay {}\n');
  writeFileSync(join(repo, 'formal', 'manifest.json'), JSON.stringify([{
    id: 'pay-safe',
    file: 'pay.qnt',
    invariant: 'noDoubleDebit',
    coveredFiles: ['src/pay', 'src/checkout/order.ts'],
  }]));

  const catalog = discoverModelCatalog({ worktreeRoot: repo });
  const entry = catalog.entries[0];
  assert.ok(entry);

  const matched = matchCoveredPaths(
    entry,
    [
      'src/pay/retry.ts',
      'src/payment.ts',
      'src/checkout/order.ts',
      'src/checkout/order.ts.bak',
      'formal/pay.broken.qnt',
      'formal/manifest.json',
      'README.md',
    ],
    repo,
  );

  assert.deepEqual(matched, [
    'formal/manifest.json',
    'formal/pay.broken.qnt',
    'src/checkout/order.ts',
    'src/pay/retry.ts',
  ]);
});

test('discoverModelCatalog records diagnostics for dangerous args, malformed manifests, and bounded scan truncation', (t) => {
  const repo = makeTempDir(t, 'svega-catalog-diag-');
  mkdirSync(join(repo, 'formal'), { recursive: true });
  mkdirSync(join(repo, 'bad'), { recursive: true });
  mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });

  writeFileSync(join(repo, 'formal', 'a.qnt'), 'module A {}\n');
  writeFileSync(join(repo, 'formal', 'manifest.json'), JSON.stringify([{
    id: 'bad-args',
    file: 'a.qnt',
    args: ['--no-invariant'],
    coveredFiles: ['../escape.ts', 'src/ok.ts'],
  }]));
  writeFileSync(join(repo, 'bad', 'b.qnt'), 'module B {}\n');
  writeFileSync(join(repo, 'bad', 'manifest.json'), '{not-json');
  writeFileSync(join(repo, 'node_modules', 'pkg', 'ignored.qnt'), 'module Ignored {}\n');

  symlinkSync(join(repo, 'formal'), join(repo, 'formal', 'loop'));

  const catalog = discoverModelCatalog({
    worktreeRoot: repo,
    repositoryModelDirs: ['bad'],
    includeBroadRepoScan: true,
  });

  assert.equal(catalog.entries.some((entry) => entry.id === 'ignored'), false);
  const badArgs = catalog.entries.find((entry) => entry.id === 'bad-args');
  assert.ok(badArgs);
  assert.deepEqual(badArgs.coveredFiles, ['src/ok.ts']);
  assert.ok(badArgs.diagnostics.some((diag) => diag.message.includes('--no-invariant')));
  assert.ok(badArgs.diagnostics.some((diag) => diag.message.includes('Parent directory traversal')));
  assert.ok(catalog.diagnostics.some((diag) => diag.message.includes('Malformed manifest JSON')));

  const capped = discoverModelCatalog({
    worktreeRoot: repo,
    includeBroadRepoScan: true,
    maxEntries: 2,
  });
  assert.equal(capped.truncated, true);
  assert.ok(capped.truncatedAt !== undefined);
});

test('inspectFormalDirectoryAssets accepts contained assets and rejects outward symlinks and escaping imports', (t) => {
  const root = makeTempDir(t, 'svega-formal-assets-');
  const packDir = join(root, 'pack');
  const formalDir = join(packDir, 'formal');
  mkdirSync(formalDir, { recursive: true });
  writeFileSync(join(root, 'outside.qnt'), 'module Outside {}\n');
  writeFileSync(join(formalDir, 'helper.qnt'), 'module Helper {}\n');
  writeFileSync(join(formalDir, 'main.qnt'), 'import Helper.* from "./helper"\nmodule Main {}\n');
  writeFileSync(join(formalDir, 'manifest.json'), JSON.stringify([{ id: 'main', file: 'main.qnt' }]));

  inspectFormalDirectoryAssets(packDir, 'formal');

  writeFileSync(join(formalDir, 'main.qnt'), 'import Outside.* from "../../outside"\nmodule Main {}\n');
  assert.throws(() => inspectFormalDirectoryAssets(packDir, 'formal'), /escapes formalDir/);

  writeFileSync(join(formalDir, 'main.qnt'), 'module Main {}\n');
  symlinkSync(join(root, 'outside.qnt'), join(formalDir, 'linked.qnt'));
  assert.throws(() => inspectFormalDirectoryAssets(packDir, 'formal'), /Symlink is not allowed/);
});

test('scanModelHints requires two corroborating signals, caps at 3 areas, and ignores weak/non-source files', (t) => {
  const repo = makeTempDir(t, 'svega-model-hints-');
  mkdirSync(join(repo, 'src', 'payments'), { recursive: true });
  mkdirSync(join(repo, 'src', 'workers'), { recursive: true });
  mkdirSync(join(repo, 'src', 'migrations'), { recursive: true });
  mkdirSync(join(repo, 'src', 'sessions'), { recursive: true });
  mkdirSync(join(repo, 'src', 'auth'), { recursive: true });
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(join(repo, 'src', 'payments', '__tests__'), { recursive: true });

  writeFileSync(
    join(repo, 'src', 'payments', 'deliver.ts'),
    'export function deliver(idempotencyKey: string, attemptCount: number) { return retry(idempotencyKey, attemptCount); }\n',
  );
  writeFileSync(
    join(repo, 'src', 'workers', 'claim.ts'),
    'export function claimJob() { acquireLock(); renewLease(); releaseLock(); }\n',
  );
  writeFileSync(
    join(repo, 'src', 'migrations', 'runner.ts'),
    'export function runBackfill() { backfill(); resumeFrom(checkpoint); }\n',
  );
  writeFileSync(
    join(repo, 'src', 'sessions', 'guard.ts'),
    'export function check() { revokeToken(); return permissionCache.get("k"); }\n',
  );
  writeFileSync(
    join(repo, 'src', 'auth', 'button.tsx'),
    'export const LoginButton = () => "Sign in";\n',
  );
  writeFileSync(
    join(repo, 'docs', 'retry.md'),
    'retry idempotencyKey backfill checkpoint revokeToken permissionCache\n',
  );

  const hints = scanModelHints(repo);
  assert.equal(hints.length, 3);
  assert.deepEqual(hints.map((hint) => hint.area), ['src/migrations', 'src/payments', 'src/sessions']);
  assert.equal(hints.some((hint) => hint.area === 'src/auth'), false);
  assert.equal(hints.some((hint) => hint.area === 'docs'), false);

  mkdirSync(join(repo, 'formal'), { recursive: true });
  writeFileSync(join(repo, 'formal', 'pay.qnt'), 'module Pay {}\n');
  writeFileSync(join(repo, 'formal', 'manifest.json'), JSON.stringify([{
    id: 'pay',
    file: 'pay.qnt',
    coveredFiles: ['src/payments'],
  }]));
  const catalog = discoverModelCatalog({ worktreeRoot: repo });
  const filtered = scanModelHints(repo, catalog);
  assert.deepEqual(filtered.map((hint) => hint.area), ['src/migrations', 'src/sessions', 'src/workers']);

  const weakRepo = makeTempDir(t, 'svega-model-hints-weak-');
  mkdirSync(join(weakRepo, 'src', 'auth'), { recursive: true });
  writeFileSync(join(weakRepo, 'src', 'auth', 'retry.ts'), 'export const label = "Retry login";\n');
  assert.deepEqual(scanModelHints(weakRepo), []);
});

test('discoverModelCatalog rejects symlinked repositoryModelDirs, intermediate symlink escapes, and symlinked formal/', (t) => {
  const repo = makeTempDir(t, 'svega-model-symlink-repo-');
  const outside = makeTempDir(t, 'svega-model-symlink-outside-');
  mkdirSync(join(outside, 'nested'), { recursive: true });
  writeFileSync(join(outside, 'leaked.qnt'), 'module Leaked {}\n');
  writeFileSync(join(outside, 'nested', 'deep.qnt'), 'module Deep {}\n');

  symlinkSync(outside, join(repo, 'formal'), process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(outside, join(repo, 'linked-models'), process.platform === 'win32' ? 'junction' : 'dir');
  mkdirSync(join(repo, 'specs'), { recursive: true });
  symlinkSync(outside, join(repo, 'specs', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

  const catalog = discoverModelCatalog({
    worktreeRoot: repo,
    repositoryModelDirs: ['linked-models', 'specs/linked/nested'],
  });
  assert.deepEqual(catalog.entries, []);
  assert.ok(catalog.diagnostics.some((d) => /must not be a symlink.*formal/i.test(d.message)));
  assert.ok(catalog.diagnostics.some((d) => /must not be a symlink.*linked-models/i.test(d.message)));
  assert.ok(catalog.diagnostics.some((d) => /escapes repository root.*specs\/linked\/nested/i.test(d.message)));
});
