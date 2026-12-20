import assert from 'node:assert/strict';
import * as dns from 'node:dns';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compareBudgetObservations, observationFromStructuralInventory, resolveEffectiveModeBudgets } from '../core/test-budget.js';
import { buildTestInventorySnapshot } from '../core/test-inventory.js';
import { buildSharedObserverRuntimeSource } from './test-budget-preload-source.js';

interface CompiledObserverHelpers {
  readonly cloneBuiltinCallable: (
    orig: unknown,
    label: string,
    invoke: (target: (...a: unknown[]) => unknown, args: unknown[]) => unknown,
    wrapCustom?: (origCustom: (...a: unknown[]) => unknown) => (...a: unknown[]) => unknown,
  ) => (...a: unknown[]) => unknown;
  readonly installFsObserver: (opts: {
    readonly fsMut: Record<string, unknown>;
    readonly fspMut: Record<string, unknown>;
    readonly rawStatSync: typeof fs.statSync;
    readonly preloadMarker: string;
    readonly rootDir: string;
    readonly onFsCharge: (
      metric: 'fsOps' | 'fixtureBytes',
      amount: number,
      detail: string,
      caller: { readonly relPath: string; readonly callerLocation: string },
    ) => void;
  }) => void;
}

function loadObserverHelpersInProcess(): CompiledObserverHelpers {
  const source = buildSharedObserverRuntimeSource();
  const factory = new Function(
    'promisify',
    'relative',
    'fileURLToPath',
    `${source}\nreturn { cloneBuiltinCallable, installFsObserver };`,
  ) as (
    p: typeof promisify,
    r: typeof relative,
    f: typeof fileURLToPath,
  ) => CompiledObserverHelpers;
  return factory(promisify, relative, fileURLToPath);
}

test('cloneBuiltinCallable and installFsObserver preserve descriptors, private symbols, non-constructibility, and exact logical payloads', async (t) => {
  const { cloneBuiltinCallable, installFsObserver } = loadObserverHelpersInProcess();

  const privateSym = Symbol('customPromisifyArgs');
  const mockLookup = Object.assign(
    function lookup(host: string) { return host; },
    { [privateSym]: ['address', 'family'] },
  );
  const wrappedLookup = cloneBuiltinCallable(mockLookup, 'lookup', (target, args) => Reflect.apply(target, undefined, args));
  assert.equal('prototype' in wrappedLookup, false);
  assert.ok(Reflect.ownKeys(wrappedLookup).includes(privateSym));
  assert.deepEqual(Reflect.ownKeys(dns.lookup).every((k) => k === 'prototype' || Reflect.ownKeys(
    cloneBuiltinCallable(dns.lookup, 'lookup', (target, args) => Reflect.apply(target, undefined, args)),
  ).includes(k)), true);

  const fsClone: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(fs)) {
    if (typeof key === 'string') {
      const desc = Object.getOwnPropertyDescriptor(fs, key);
      if (desc !== undefined && 'value' in desc) fsClone[key] = desc.value;
    }
  }
  const fspClone: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(fsp)) {
    if (typeof key === 'string') {
      const desc = Object.getOwnPropertyDescriptor(fsp, key);
      if (desc !== undefined && 'value' in desc) fspClone[key] = desc.value;
    }
  }
  fsClone.promises = fspClone;

  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const charges: { metric: string; amount: number; detail: string; loc: string }[] = [];
  installFsObserver({
    fsMut: fsClone,
    fspMut: fspClone,
    rawStatSync: fs.statSync,
    preloadMarker: '__non_matching_preload_marker__',
    rootDir: repoRoot,
    onFsCharge(metric, amount, detail, caller) {
      charges.push({ metric, amount, detail, loc: caller.callerLocation });
    },
  });

  const wrappedReadFile = fsClone.readFile as typeof fs.readFile;
  const wrappedExists = fsClone.exists as typeof fs.exists;
  const wrappedRealpathSync = fsClone.realpathSync as typeof fs.realpathSync;
  const wrappedMkdirSync = fsClone.mkdirSync as typeof fs.mkdirSync;
  const wrappedWriteFileSync = fsClone.writeFileSync as typeof fs.writeFileSync;
  const wrappedCpSync = fsClone.cpSync as typeof fs.cpSync;
  const wrappedOpen = fspClone.open as typeof fsp.open;

  assert.equal('prototype' in wrappedReadFile, false);
  assert.equal(typeof wrappedRealpathSync.native, 'function');

  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'svega-fs-obs-unit-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  assert.equal(await promisify(wrappedExists)(scratch), true);
  charges.length = 0;

  const dirA = join(scratch, 'a');
  const dirB = join(scratch, 'b');
  const payload = 'こんにちは';
  const expectedBytes = Buffer.byteLength(payload, 'utf8');
  assert.equal(expectedBytes, 15);

  wrappedMkdirSync(dirA);
  wrappedWriteFileSync(join(dirA, 'msg.txt'), payload, 'utf8');
  const readBack = await promisify(wrappedReadFile)(join(dirA, 'msg.txt'), 'utf8');
  assert.equal(readBack, payload);
  wrappedCpSync(dirA, dirB, { recursive: true });
  const fh = await wrappedOpen(join(dirB, 'msg.txt'), 'r');
  const buf = Buffer.alloc(expectedBytes);
  const readRes = await fh.read(buf, 0, expectedBytes, 0);
  assert.equal(readRes.bytesRead, expectedBytes);
  await fh.close();

  const totalOps = charges.filter((c) => c.metric === 'fsOps').reduce((s, c) => s + c.amount, 0);
  const totalBytes = charges.filter((c) => c.metric === 'fixtureBytes').reduce((s, c) => s + c.amount, 0);
  assert.equal(totalOps, 7);
  assert.equal(totalBytes, 45);
});

test('compareBudgetObservations enforces moduleBytes, fsOps, fixtureBytes, per-metric assurance, and unsupported fuel', () => {
  const stdModes = resolveEffectiveModeBudgets({}, 'standard');
  const strictModes = resolveEffectiveModeBudgets({}, 'strict');
  assert.equal(stdModes.unit?.unit?.moduleBytes, 12_582_912);
  assert.equal(strictModes.unit?.unit?.moduleBytes, 8_388_608);

  const baseInv = buildTestInventorySnapshot([]);
  const headInv = buildTestInventorySnapshot([{ path: 'src/heavy.test.ts', family: 'js-ts', blobOid: 'a'.repeat(40), sourceBytes: 1200 }]);
  const baseObs = observationFromStructuralInventory(baseInv);

  const heavyDecision = compareBudgetObservations({
    mode: 'unit',
    budget: {
      unit: { cases: 64, sourceBytes: 131_072, moduleBytes: 8_388_608, fsOps: 2_048, fixtureBytes: 1_048_576, spawnAttempts: 0 },
    },
    scope: 'candidate',
    baseInventory: baseInv,
    headInventory: headInv,
    baseObservation: baseObs,
    headObservation: {
      provisional: false,
      units: [{
        path: 'src/heavy.test.ts',
        blobOid: 'a'.repeat(40),
        metrics: {
          cases: { kind: 'known', assurance: 'observed', value: 4, boundary: 'node-test-reporter-v1' },
          sourceBytes: { kind: 'known', assurance: 'observed', value: 1200, boundary: 'git-blob-bytes' },
          moduleBytes: { kind: 'known', assurance: 'observed', value: 10_500_000, boundary: 'literal-import-closure-v1' },
          fsOps: { kind: 'known', assurance: 'observed', value: 5_000, boundary: 'node-preload-v2' },
          fixtureBytes: { kind: 'known', assurance: 'observed', value: 2_000_000, boundary: 'node-preload-v2' },
          spawnAttempts: { kind: 'known', assurance: 'enforced', value: 0, boundary: 'node-preload-v2' },
        },
      }],
      suiteMetrics: {
        units: { kind: 'known', assurance: 'observed', value: 1, boundary: 'inventory-file-count' },
      },
    },
  });
  assert.equal(heavyDecision.kind, 'violation');
  if (heavyDecision.kind === 'violation') {
    assert.deepEqual(
      heavyDecision.findings.map((f) => f.ruleId),
      ['test-budget/fsOps', 'test-budget/fixtureBytes', 'test-budget/moduleBytes'],
    );
  }

  const weakAssurance = compareBudgetObservations({
    mode: 'unit',
    budget: {
      require: { spawnAttempts: 'enforced', fsOps: 'enforced' },
      unit: { spawnAttempts: 0, fsOps: 2_048 },
    },
    scope: 'candidate',
    baseInventory: baseInv,
    headInventory: headInv,
    baseObservation: baseObs,
    headObservation: {
      provisional: false,
      units: [{
        path: 'src/heavy.test.ts',
        blobOid: 'a'.repeat(40),
        metrics: {
          spawnAttempts: { kind: 'known', assurance: 'enforced', value: 0, boundary: 'node-preload-v2' },
          fsOps: { kind: 'known', assurance: 'observed', value: 10, boundary: 'node-preload-v2' },
        },
      }],
      suiteMetrics: {},
    },
  });
  assert.equal(weakAssurance.kind, 'incomplete');
  if (weakAssurance.kind === 'incomplete') {
    assert.match(weakAssurance.reasons[0] ?? '', /metric "fsOps" assurance "observed" is weaker than required "enforced"/);
  }

  const unsupportedFuel = compareBudgetObservations({
    mode: 'unit',
    budget: { require: { fuel: 'observed' } },
    scope: 'candidate',
    baseInventory: baseInv,
    headInventory: headInv,
    baseObservation: baseObs,
    headObservation: {
      provisional: false,
      units: [{
        path: 'src/heavy.test.ts',
        blobOid: 'a'.repeat(40),
        metrics: {
          fuel: { kind: 'unsupported', reason: 'General cross-architecture deterministic CPU instruction metering is unsupported on V8' },
        },
      }],
      suiteMetrics: {},
    },
  });
  assert.equal(unsupportedFuel.kind, 'incomplete');
  if (unsupportedFuel.kind === 'incomplete') {
    assert.match(unsupportedFuel.reasons[0] ?? '', /missing required metric "fuel".*unsupported on V8/);
  }
});
