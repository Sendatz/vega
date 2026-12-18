import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { ReproProof } from '../types.js';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { isNodeTestRepro, matchesNodeRepro } from './repro-node-match.js';
import { runReproCommand, writeReproArtifacts } from './work.js';

const imports = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";
const twoRed = imports + "test('first assertion', () => assert.equal(1, 2));\ntest('second assertion', () => assert.deepEqual({ a: 1 }, { a: 2 }));\n";
const twoGreen = imports + "test('first assertion', () => assert.equal(1, 1));\ntest('second assertion', () => assert.deepEqual({ a: 1 }, { a: 1 }));\ntest('extra coverage', () => assert.ok(true));\n";
const partialGreen = imports + "test('first assertion', () => assert.equal(1, 1));\ntest('second assertion', () => assert.deepEqual({ a: 1 }, { a: 2 }));\n";
const skippedGreen = imports + "test('first assertion', () => assert.equal(1, 1));\ntest.skip('second assertion', () => {});\ntest('other', () => {});\n";
const differentGreen = imports + "test('different target', () => assert.equal(1, 1));\n";

type Reporter = 'tap' | 'spec';

let root = '';
let sequence = 0;

test.before(async () => {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  root = await mkdtemp(join(cacheRoot, 'repro-node-match-'));
});

test.after(() => rm(root, { recursive: true, force: true }));

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function newDirectory(): Promise<string> {
  sequence += 1;
  const directory = join(root, `case-${sequence}`);
  await mkdir(directory);
  return directory;
}

async function execute(directory: string, source: string, reporter: Reporter) {
  await writeFile(join(directory, 'case.test.mjs'), source);
  const rerun = await runReproCommand({
    argv: [process.execPath, '--test', `--test-reporter=${reporter}`, 'case.test.mjs'],
    cwd: directory,
    env: process.env,
    timeoutMs: 10_000,
    scratchRoot: join(directory, 'scratch'),
    baseSha: 'a'.repeat(40),
    isolated: false,
  });
  return rerun;
}

async function recordRed(directory: string, source: string, reporter: Reporter, attempt: number) {
  const rerun = await execute(directory, source, reporter);
  const artifactsDir = join(directory, 'artifacts');
  await writeReproArtifacts(artifactsDir, attempt, rerun);
  const recorded: ReproProof = {
    command: rerun.run.command,
    exitCode: rerun.run.exitCode ?? -1,
    stdoutDigest: rerun.run.stdoutDigest,
    stderrDigest: rerun.run.stderrDigest,
    baseSha: rerun.run.baseSha,
    expectation: 'fail',
    isolated: rerun.run.isolated,
    durationMs: rerun.run.durationMs,
    ranAt: '2026-01-01T00:00:00.000Z',
    ...(rerun.run.workspaceDigest === undefined ? {} : { workspaceDigest: rerun.run.workspaceDigest }),
  };
  return { recorded, artifactsDir, rerun, cwd: directory, attempt };
}

async function prepare() {
  const [tapDirectory, specDirectory, missingDirectory, syntaxDirectory, otherDirectory, partialDirectory, skippedDirectory, differentDirectory] = await Promise.all(
    Array.from({ length: 8 }, newDirectory),
  );
  assert.ok(tapDirectory && specDirectory && missingDirectory && syntaxDirectory && otherDirectory && partialDirectory && skippedDirectory && differentDirectory);
  const [tapRed, specRed, missing, syntax, specOther] = await Promise.all([
    recordRed(tapDirectory, twoRed, 'tap', 1),
    recordRed(specDirectory, twoRed, 'spec', 1),
    recordRed(missingDirectory, "import 'missing-module-for-repro';\n" + imports + "test('never', () => {});\n", 'tap', 1),
    recordRed(syntaxDirectory, "import test from 'node:test';\ntest('broken', => {});\n", 'tap', 1),
    execute(otherDirectory, twoGreen, 'spec'),
  ]);
  const [tapGreen, specGreen, partial, skipped, different] = await Promise.all([
    execute(tapDirectory, twoGreen, 'tap'),
    execute(specDirectory, twoGreen, 'spec'),
    execute(partialDirectory, partialGreen, 'tap'),
    execute(skippedDirectory, skippedGreen, 'tap'),
    execute(differentDirectory, differentGreen, 'tap'),
  ]);
  return { tapRed, specRed, missing, syntax, specOther, tapGreen, specGreen, partial, skipped, different, specDirectory };
}

let preparing: ReturnType<typeof prepare> | undefined;

function shared(): ReturnType<typeof prepare> {
  preparing ??= prepare();
  return preparing;
}

test('accepts Node TAP and spec reruns that pass every recorded assertion', async () => {
  const { tapRed, specRed, tapGreen, specGreen } = await shared();
  assert.equal(tapRed.recorded.exitCode, 1);
  assert.equal(specRed.recorded.exitCode, 1);
  assert.equal(await matchesNodeRepro({ ...tapRed, rerun: tapGreen }), true);
  assert.equal(await matchesNodeRepro({ ...specRed, rerun: specGreen }), true);
});

test('requires the canonical baseline digest and accepts spec recovery in another canonical directory', async () => {
  const { specRed, specOther, specGreen, specDirectory } = await shared();
  assert.equal(specRed.recorded.workspaceDigest, digest(Buffer.from(await realpath(specDirectory))));
  assert.notEqual(specRed.recorded.workspaceDigest, specOther.run.workspaceDigest);
  assert.equal(specRed.recorded.workspaceDigest, specGreen.run.workspaceDigest);
  assert.equal(await matchesNodeRepro({ ...specRed, rerun: specOther }), true);
  const { workspaceDigest: _missing, ...withoutDigest } = specRed.recorded;
  assert.equal(await matchesNodeRepro({ ...specRed, recorded: withoutDigest, rerun: specOther }), false);
  assert.equal(await matchesNodeRepro({
    ...specRed,
    recorded: { ...specRed.recorded, workspaceDigest: '0'.repeat(64) },
    rerun: specOther,
  }), false);
});

test('requires every failed leaf to pass and ignores skips as evidence', async () => {
  const { tapRed, partial, skipped, different } = await shared();
  assert.equal(await matchesNodeRepro({ ...tapRed, rerun: partial }), false);
  assert.equal(await matchesNodeRepro({ ...tapRed, rerun: skipped }), false);
  assert.equal(await matchesNodeRepro({ ...tapRed, rerun: different }), false);
});

test('rejects non-test commands, missing modules, syntax failures, and exit-only failures', async () => {
  const { tapRed, tapGreen, missing, syntax } = await shared();
  assert.equal(isNodeTestRepro([process.execPath, '--test', 'case.test.mjs']), true);
  assert.equal(isNodeTestRepro(['C:\\node.exe', '--test', 'case.test.mjs']), true);
  assert.equal(isNodeTestRepro([process.execPath, 'case.mjs']), false);
  assert.equal(isNodeTestRepro([process.execPath, '--check', 'case.mjs', '--test']), false);
  assert.equal(isNodeTestRepro(['npm', 'test']), false);
  const exitOnly = {
    ...tapRed,
    artifactsDir: join(root, 'exit-only-artifacts'),
    rerun: { ...tapRed.rerun, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), run: { ...tapRed.rerun.run, stdoutDigest: digest(Buffer.alloc(0)), stderrDigest: digest(Buffer.alloc(0)) } },
  };
  await writeReproArtifacts(exitOnly.artifactsDir, exitOnly.attempt, exitOnly.rerun);
  const exitOnlyRecorded = { ...tapRed.recorded, stdoutDigest: exitOnly.rerun.run.stdoutDigest, stderrDigest: exitOnly.rerun.run.stderrDigest };
  for (const failed of [missing, syntax]) {
    assert.equal(await matchesNodeRepro(failed), false);
    assert.equal(await matchesNodeRepro({ ...failed, rerun: tapGreen }), false);
  }
  assert.equal(await matchesNodeRepro({ ...exitOnly, recorded: exitOnlyRecorded, rerun: tapGreen }), false);
});

test('rejects proof, argv, isolation, truncation, and changed artifacts', async () => {
  const { tapRed, tapGreen } = await shared();
  const red = tapRed;
  const green = tapGreen;
  assert.equal(await matchesNodeRepro({ ...red, rerun: green }), true);
  assert.equal(await matchesNodeRepro({ ...red, rerun: green, recorded: { ...red.recorded, stdoutDigest: '0'.repeat(64) } }), false);
  assert.equal(await matchesNodeRepro({ ...red, rerun: green, recorded: { ...red.recorded, exitCode: 126 } }), false);
  assert.equal(await matchesNodeRepro({ ...red, rerun: green, recorded: { ...red.recorded, exitCode: 127 } }), false);
  assert.equal(await matchesNodeRepro({ ...red, rerun: green, recorded: { ...red.recorded, command: ['node', 'other.js'] } }), false);
  assert.equal(await matchesNodeRepro({ ...red, rerun: green, recorded: { ...red.recorded, expectation: 'pass' } }), false);
  assert.equal(await matchesNodeRepro({ ...red, rerun: green, recorded: { ...red.recorded, isolated: true } }), false);
  assert.equal(await matchesNodeRepro({ ...red, rerun: { ...green, run: { ...green.run, command: ['node', 'different.js'] } } }), false);
  assert.equal(await matchesNodeRepro({ ...red, rerun: { ...green, stdoutTruncated: true } }), false);
  const malformed = Buffer.from(`${green.stdout.toString('utf8')}malformed\n`);
  assert.equal(await matchesNodeRepro({ ...red, rerun: { ...green, stdout: malformed, run: { ...green.run, stdoutDigest: digest(malformed) } } }), false);
  await rm(join(red.artifactsDir, 'repro-1.stderr'));
  assert.equal(await matchesNodeRepro({ ...red, rerun: green }), false);
  await writeReproArtifacts(red.artifactsDir, red.attempt, red.rerun);
  await writeFile(join(red.artifactsDir, 'repro-1.stdout'), await readFile(join(red.artifactsDir, 'repro-1.stdout')).then((bytes) => Buffer.concat([bytes, Buffer.from('changed')])));
  assert.equal(await matchesNodeRepro({ ...red, rerun: green }), false);
});
