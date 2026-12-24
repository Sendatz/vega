import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { readCommittedSources } from '../core/committed-sources.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess, tryReadLooseCommitTreeSync } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';
import type { GateProof, ReproProof } from '../types.js';
import { prepareReproSnapshot } from './repro-snapshot.js';

type Input = Parameters<typeof prepareReproSnapshot>[0];
type Target = Input['target'];
type Sources = Readonly<Record<string, string | undefined>>;

const IMPLEMENTATION = 'calc.mjs';
const HELPER = 'spec/helper.mjs';
const REGRESSION = 'spec/calc.test.mjs';
const ACCEPTANCE = 'spec/signed.test.mjs';
const broken = 'export const add = (a, b) => a - b;\n';
const fixed = '\ufeffexport const add = (a, b) => a + b;\r\n\r\n';
const helper = 'export const pair = [1, 2];\n';
const regression = 'import "./helper.mjs"; // adds 😀\n';
const acceptance = 'import "../calc.mjs";\n\n';
const base = { [IMPLEMENTATION]: broken, [HELPER]: helper, [REGRESSION]: regression };
const head = {
  [IMPLEMENTATION]: fixed,
  [HELPER]: 'export const pair = [0, 0];\n',
  [REGRESSION]: '// weakened\n',
  [ACCEPTANCE]: '// candidate copy\n',
};
const target: Target = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  treeSha: 'c'.repeat(40),
  command: ['node', '--test', REGRESSION],
  isolated: true,
};
const ranAt = '2026-01-01T00:00:00.000Z';

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const ready = { kind: 'ready', baseImplementation: broken, implementation: fixed, regression, helper, acceptance };

function manifestFor({ baseSha, headSha, command, isolated }: Target) {
  return {
    version: 1, baseSha, headSha, command, isolated,
    implementation: { path: IMPLEMENTATION, sha256: sha256(fixed) },
    helper: { path: HELPER, sha256: sha256(helper) },
    regression: { path: REGRESSION, sha256: sha256(regression), name: 'adds numbers' },
    acceptance: { path: ACCEPTANCE, sha256: sha256(acceptance), name: 'adds signed numbers' },
  };
}

function approve(manifest: object): Pick<Input, 'manifest' | 'approvedSha256'> {
  const raw = Buffer.from(JSON.stringify(manifest));
  return { manifest: raw, approvedSha256: sha256(raw) };
}

function failedRun({ baseSha, command, isolated }: Target): ReproProof {
  return {
    command, exitCode: 1, stdoutDigest: sha256('not ok'), stderrDigest: sha256(''),
    baseSha, expectation: 'fail', isolated, durationMs: 1, ranAt,
  };
}

function gateWithoutRerun({ baseSha, headSha, treeSha }: Target): GateProof {
  return { baseSha, headSha, treeSha, policyHash: 'policy', summary: 'pass', checks: [], ranAt };
}

const rerun = { exitCode: 0, stdoutDigest: sha256('ok'), stderrDigest: sha256('') } satisfies GateProof['reproRerun'];

function inputFor(bound: Target, read: Input['read']): Input {
  return {
    ...approve(manifestFor(bound)),
    target: bound,
    repro: failedRun(bound),
    gate: { ...gateWithoutRerun(bound), reproRerun: rerun },
    acceptanceSource: acceptance,
    read,
  };
}

function recorder(baseFiles: Sources = base, headFiles: Sources = head) {
  const requests: (readonly [string, readonly string[]])[] = [];
  const read: Input['read'] = async (sha, paths) => {
    requests.push([sha, [...paths]]);
    const files = sha === target.baseSha ? baseFiles : headFiles;
    const found = new Map<string, string>();
    for (const path of paths) {
      const text = files[path];
      if (text !== undefined) found.set(path, text);
    }
    return found;
  };
  return { read, requests };
}

async function holdsUnread(reason: string, changes: readonly Partial<Input>[]): Promise<void> {
  for (const change of changes) {
    const { read, requests } = recorder();
    const result = await prepareReproSnapshot({ ...inputFor(target, read), ...change });
    assert.deepEqual(result, { kind: 'hold', reason });
    assert.deepEqual(requests, []);
  }
}

async function holdsAfter(reads: number, reason: string, baseFiles: Sources, headFiles: Sources, manifest: object = manifestFor(target)) {
  const { read, requests } = recorder(baseFiles, headFiles);
  const result = await prepareReproSnapshot({ ...inputFor(target, read), ...approve(manifest) });
  assert.deepEqual(result, { kind: 'hold', reason });
  assert.equal(requests.length, reads);
}

test('takes tests from the base and only the implementation from the candidate', async () => {
  const { read, requests } = recorder();
  const input = inputFor(target, read);
  const expected = { ...ready, plan: manifestFor(target) };
  assert.deepEqual(await prepareReproSnapshot(input), expected);
  const once = [
    [target.baseSha, [IMPLEMENTATION, REGRESSION, HELPER]],
    [target.headSha, [IMPLEMENTATION]],
  ];
  assert.deepEqual(requests, once);
  assert.deepEqual(await prepareReproSnapshot(input), expected);
  assert.deepEqual(requests, [...once, ...once]);
});

test('holds without an approved plan before any read', async () => {
  await holdsUnread('approval-missing', [{ approvedSha256: undefined }]);
  await holdsUnread('approval-mismatch', [{ approvedSha256: '0'.repeat(64) }]);
  await holdsUnread('identity-mismatch', [{ target: { ...target, headSha: 'd'.repeat(40) } }]);
  await holdsUnread('command-mismatch', [{ target: { ...target, command: ['node', '--test'] } }]);
  await holdsUnread('isolation-mismatch', [{ target: { ...target, isolated: false } }]);
});

test('requires a tree id in the same format as the commits', async () => {
  for (const treeSha of ['', '0'.repeat(40), 'C'.repeat(40), 'c'.repeat(39), 'c'.repeat(64)]) {
    const bound = { ...target, treeSha };
    await holdsUnread('tree-invalid', [{ target: bound, gate: { ...gateWithoutRerun(bound), reproRerun: rerun } }]);
  }
});

test('requires the recorded base failure for this exact command', async () => {
  const run = failedRun(target);
  const variants = (changes: readonly Partial<ReproProof>[]) => changes.map((change) => ({ repro: { ...run, ...change } }));
  await holdsUnread('repro-missing', [{ repro: undefined }]);
  await holdsUnread('repro-stale', variants([
    { baseSha: target.headSha }, { isolated: false }, { command: [] },
    { command: [...target.command, ''] }, { command: ['node', '--test', HELPER] },
  ]));
  await holdsUnread('repro-not-failing', variants([
    { expectation: 'pass' }, ...[0, -1, 1.5, Number.NaN, 126, 127].map((exitCode) => ({ exitCode })),
  ]));
  await holdsUnread('repro-output-invalid', variants([
    { stdoutDigest: '' }, { stderrDigest: 'F'.repeat(64) }, { stderrDigest: 'f'.repeat(63) },
  ]));
});

test('requires a passed gate with a complete rerun for this exact revision', async () => {
  const gate = gateWithoutRerun(target);
  const nonzero = { ...rerun };
  Reflect.set(nonzero, 'exitCode', 1);
  await holdsUnread('gate-missing', [{ gate: undefined }]);
  await holdsUnread('gate-stale', ['baseSha', 'headSha', 'treeSha'].map((key) => (
    { gate: { ...gate, reproRerun: rerun, [key]: 'd'.repeat(40) } }
  )));
  await holdsUnread('gate-rerun-invalid', [
    { gate },
    { gate: { ...gate, reproRerun: nonzero } },
    { gate: { ...gate, reproRerun: { ...rerun, stdoutDigest: '' } } },
    { gate: { ...gate, reproRerun: { ...rerun, stderrDigest: 'F'.repeat(64) } } },
  ]);
});

test('requires the approved external acceptance source before any read', async () => {
  await holdsUnread('acceptance-missing', [{ acceptanceSource: undefined }]);
  await holdsUnread('acceptance-mismatch', [
    { acceptanceSource: acceptance.trim() }, { acceptanceSource: regression }, { acceptanceSource: head[ACCEPTANCE] },
  ]);
  const plan = manifestFor(target);
  await holdsUnread('acceptance-text-invalid', ['', 'a\0b', 'a\ud800b', '\udc00'].map((text) => (
    { acceptanceSource: text, ...approve({ ...plan, acceptance: { ...plan.acceptance, sha256: sha256(text) } }) }
  )));
});

test('holds on missing, altered or misplaced sources', async () => {
  for (const path of [IMPLEMENTATION, HELPER, REGRESSION]) {
    await holdsAfter(1, 'base-files-unexpected', { ...base, [path]: undefined }, head);
  }
  await holdsAfter(1, 'regression-mismatch', { ...base, [REGRESSION]: head[REGRESSION] }, head);
  await holdsAfter(1, 'regression-mismatch', { ...base, [REGRESSION]: helper, [HELPER]: regression }, head);
  await holdsAfter(1, 'helper-mismatch', { ...base, [HELPER]: head[HELPER] }, head);
  await holdsAfter(2, 'head-files-unexpected', base, { ...head, [IMPLEMENTATION]: undefined });
  await holdsAfter(2, 'implementation-mismatch', base, base);
  await holdsAfter(2, 'implementation-mismatch', base, { ...head, [IMPLEMENTATION]: fixed.trim() });
});

test('holds on empty or inexact text even when its digest was approved', async () => {
  const plan = manifestFor(target);
  for (const text of ['', 'a\0b', 'a\ud800b']) {
    const digest = sha256(text);
    await holdsAfter(1, 'base-text-invalid', { ...base, [IMPLEMENTATION]: text }, head);
    await holdsAfter(1, 'base-text-invalid', { ...base, [HELPER]: text }, head, { ...plan, helper: { ...plan.helper, sha256: digest } });
    await holdsAfter(1, 'base-text-invalid', { ...base, [REGRESSION]: text }, head, { ...plan, regression: { ...plan.regression, sha256: digest } });
    await holdsAfter(2, 'head-text-invalid', base, { ...head, [IMPLEMENTATION]: text }, { ...plan, implementation: { ...plan.implementation, sha256: digest } });
  }
});

test('holds on extra files and failed reads without exposing the error', async () => {
  for (const [sha, origin] of [[target.baseSha, 'base'], [target.headSha, 'head']]) {
    const { read } = recorder();
    const extra: Input['read'] = async (commit, paths) => {
      const found = await read(commit, paths);
      return commit === sha ? new Map([...found, ['extra.mjs', 'extra']]) : found;
    };
    const rejected: Input['read'] = async (commit, paths) => {
      if (commit === sha) throw new Error('private location');
      return read(commit, paths);
    };
    const thrown: Input['read'] = (commit, paths) => {
      if (commit === sha) throw new Error('private location');
      return read(commit, paths);
    };
    assert.deepEqual(await prepareReproSnapshot(inputFor(target, extra)), { kind: 'hold', reason: `${origin}-files-unexpected` });
    for (const failing of [rejected, thrown]) {
      assert.deepEqual(await prepareReproSnapshot(inputFor(target, failing)), { kind: 'hold', reason: `${origin}-unreadable` });
    }
  }
});

test('ignores changes the reader makes to earlier inputs and results', async () => {
  const { read } = recorder();
  const command = [...target.command];
  const shared = new Map<string, string>(Object.entries(base));
  const input: Input = inputFor({ ...target, command }, async (sha, paths) => {
    command.length = 0;
    input.manifest.fill(0);
    if (sha === target.baseSha) return shared;
    shared.clear();
    return read(sha, paths);
  });
  assert.deepEqual(await prepareReproSnapshot(input), { ...ready, plan: manifestFor(target) });
});

for (const format of ['sha1', 'sha256']) {
  test(`reads pinned commits from an isolated ${format} repository`, async (t) => {
    const env: NodeJS.ProcessEnv = {
      PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
    };
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'svega-repro-snapshot-test-')));
    t.after(() => rm(repo, { recursive: true, force: true }));
    assert.notEqual(tryExecGitSyncInProcess(repo, ['init', '-q', '-b', 'main', `--object-format=${format}`], env), undefined);
    await mkdir(join(repo, 'spec'));
    const write = async (files: Readonly<Record<string, string>>): Promise<void> => {
      for (const [path, text] of Object.entries(files)) await writeFile(join(repo, path), text);
    };
    const commit = async (files: Readonly<Record<string, string>>): Promise<string> => {
      await write(files);
      const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'c', authorName: 't', authorEmail: 't@example.invalid' }));
      assert.ok(sha !== undefined);
      return sha;
    };
    const baseSha = await commit(base);
    const headSha = await commit(head);
    const treeSha = withAmbientEnv(env, () => tryReadLooseCommitTreeSync(repo, headSha));
    assert.ok(treeSha !== undefined);
    await write({ [IMPLEMENTATION]: '// dirty\n', [HELPER]: '// dirty\n' });

    const bound = { ...target, baseSha, headSha, treeSha };
    const read: Input['read'] = (sha, paths) => withAmbientEnv(env, () => readCommittedSources(repo, sha, paths));
    assert.deepEqual(await prepareReproSnapshot(inputFor(bound, read)), { ...ready, plan: manifestFor(bound) });
    const swapped = { ...bound, baseSha: headSha, headSha: baseSha };
    assert.deepEqual(await prepareReproSnapshot(inputFor(swapped, read)), { kind: 'hold', reason: 'regression-mismatch' });
  });
}
