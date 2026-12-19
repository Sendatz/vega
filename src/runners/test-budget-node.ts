import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureDir } from '../core/cache.js';
import { withoutReceiptSigningKeys } from '../core/signing-env.js';
import {
  compareBudgetObservations, observationFromStructuralInventory,
  type SuiteBudgetObservation, type UnitBudgetObservation,
} from '../core/test-budget.js';
import {
  buildTestInventorySnapshot, classifyRecognizedTestPath, collectRevisionTestInventory, collectWorkingTreeTestInventory,
  type TestInventorySnapshot, type TestUnitInventoryEntry,
} from '../core/test-inventory.js';
import type {
  Assurance, BudgetDecision, CostMetric, MetricReading, ModeBudget, TestBudgetFirstEffect, TestBudgetPlan,
  TestBudgetRunReport, TestExecutionEvidence,
} from '../types.js';

export interface ObservedNodeTestInput {
  readonly worktreeRoot: string;
  readonly scratchDir: string;
  readonly executable: string;
  readonly nodeArgs: readonly string[];
  readonly explicitFiles: readonly string[];
  readonly stdoutReporter: 'tap' | 'spec';
  readonly env: NodeJS.ProcessEnv;
  readonly plan: TestBudgetPlan;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
}

export interface ObservedNodeTestOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly execution: TestExecutionEvidence;
  readonly budget: TestBudgetRunReport;
}

export interface ObservedNodeTreeInput {
  readonly worktreeRoot: string;
  readonly scratchDir: string;
  readonly executable: string;
  readonly nodeArgs: readonly string[];
  readonly explicitFiles: readonly string[];
  readonly stdoutReporter: 'tap' | 'spec';
  readonly env: NodeJS.ProcessEnv;
  readonly mode: string;
  readonly budget: ModeBudget;
  readonly baselineMode?: boolean;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
}

export interface ObservedNodeTreeResult {
  readonly inventory: TestInventorySnapshot;
  readonly plannedUnits: readonly TestUnitInventoryEntry[];
  readonly observation: SuiteBudgetObservation;
  readonly execution: TestExecutionEvidence;
  readonly anyChildFailed: boolean;
  readonly streamErrors: readonly string[];
  readonly firstEffects: Readonly<Record<string, readonly TestBudgetFirstEffect[]>>;
  readonly totalCases: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface PreloadEventRecord {
  readonly v: 1;
  readonly nonce: string;
  readonly unitId: string;
  readonly pid: number;
  readonly seq: number;
  readonly kind: 'start' | 'effect' | 'exit';
  readonly descendant?: boolean;
  readonly metric?: CostMetric;
  readonly amount?: number;
  readonly detail?: string;
  readonly callerLocation?: string;
  readonly code?: number;
}

interface ReporterEventRecord {
  readonly v: 1;
  readonly nonce: string;
  readonly unitId: string;
  readonly seq: number;
  readonly kind: 'start' | 'case' | 'summary' | 'end';
  readonly key?: string;
  readonly disposition?: 'pass' | 'fail' | 'skip' | 'todo' | 'cancelled';
  readonly counts?: {
    readonly tests: number;
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
    readonly todo: number;
    readonly cancelled: number;
  };
}

function buildPreloadModuleSource(): string {
  return [
    'import * as childProcess from "node:child_process";',
    'import * as dgram from "node:dgram";',
    'import * as dns from "node:dns";',
    'import { appendFileSync, readFileSync } from "node:fs";',
    'import * as http from "node:http";',
    'import * as https from "node:https";',
    'import * as nodeModule from "node:module";',
    'import * as net from "node:net";',
    'import { relative } from "node:path";',
    'import * as timers from "node:timers";',
    'import * as timersPromises from "node:timers/promises";',
    'import { fileURLToPath } from "node:url";',
    'import { promisify } from "node:util";',
    'import * as workerThreads from "node:worker_threads";',
    '',
    'const primaryCfgPath = process.env.SVEGA_BUDGET_UNIT_CONFIG;',
    'const descendantCfgPath = process.env.SVEGA_BUDGET_DESCENDANT_CONFIG;',
    'delete process.env.SVEGA_BUDGET_UNIT_CONFIG;',
    'delete process.env.SVEGA_BUDGET_DESCENDANT_CONFIG;',
    'if (process.env.NODE_OPTIONS && process.env.NODE_OPTIONS.includes("vega-budget-preload.mjs")) {',
    '  const cleaned = process.env.NODE_OPTIONS.replace(/--import\\s+\\S*vega-budget-preload\\.mjs/g, "").trim();',
    '  if (cleaned === "") delete process.env.NODE_OPTIONS;',
    '  else process.env.NODE_OPTIONS = cleaned;',
    '}',
    'const cfgPath = primaryCfgPath || descendantCfgPath;',
    'if (cfgPath) {',
    '  const isDescendant = !primaryCfgPath && Boolean(descendantCfgPath);',
    '  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));',
    '  let seq = 0;',
    '  const writeEvent = (payload) => {',
    '    appendFileSync(cfg.preloadLogPath, JSON.stringify({ v: 1, nonce: cfg.nonce, unitId: cfg.unitId, pid: process.pid, seq: ++seq, ...(isDescendant ? { descendant: true } : {}), ...payload }) + "\\n");',
    '  };',
    '  writeEvent({ kind: "start" });',
    '  process.on("exit", (code) => {',
    '    try { writeEvent({ kind: "exit", code: typeof code === "number" ? code : 0 }); } catch {}',
    '  });',
    '',
    '  const extractCaller = () => {',
    '    const lines = (new Error().stack || "").split("\\n").slice(2);',
    '    for (const raw of lines) {',
    '      const trimmed = raw.trim();',
    '      if (trimmed.includes("node:") || trimmed.includes("vega-budget-preload.mjs")) continue;',
    '      const m = /(?:\\(|at\\s+)(file:\\/\\/[^):]+|\\/.*[^):]):(\\d+):(\\d+)/.exec(trimmed);',
    '      if (!m) continue;',
    '      let p = m[1];',
    '      if (p.startsWith("file://")) { try { p = fileURLToPath(p); } catch {} }',
    '      const rel = relative(cfg.worktreeRoot, p).replaceAll("\\\\", "/");',
    '      if (!rel.startsWith("..")) return `${rel}:${m[2]}`;',
    '    }',
    '    return undefined;',
    '  };',
    '',
    '  const recordEffect = (metric, amount, detail) => {',
    '    const callerLocation = extractCaller();',
    '    writeEvent({ kind: "effect", metric, amount, detail, ...(callerLocation ? { callerLocation } : {}) });',
    '    if (cfg.enforcedZero && cfg.enforcedZero[metric] === true && amount > 0) {',
    '      const err = new Error(`test-budget denied ${metric} (${detail})${callerLocation ? " at " + callerLocation : ""}`);',
    '      err.code = "ERR_SVEGA_BUDGET_DENIED";',
    '      throw err;',
    '    }',
    '  };',
    '',
    '  const injectDescendantEnv = (envInput) => {',
    '    const base = envInput ? { ...envInput } : { ...process.env };',
    '    base.SVEGA_BUDGET_DESCENDANT_CONFIG = cfgPath;',
    '    const flag = `--import ${cfg.preloadUrl}`;',
    '    base.NODE_OPTIONS = base.NODE_OPTIONS ? `${base.NODE_OPTIONS} ${flag}` : flag;',
    '    return base;',
    '  };',
    '',
    '  const customPromisify = promisify.custom;',
    '  let inSpawn = false;',
    '  const wrapSpawnFn = (orig, label, envPatcher) => {',
    '    const fn = function(...args) {',
    '      if (inSpawn) return orig.apply(this, args);',
    '      inSpawn = true;',
    '      try {',
    '        const cmd = typeof args[0] === "string" ? args[0] : label;',
    '        recordEffect("spawnAttempts", 1, `${label}:${String(cmd).slice(0, 64)}`);',
    '        const patchedArgs = envPatcher ? envPatcher(args) : args;',
    '        return orig.apply(this, patchedArgs);',
    '      } finally {',
    '        inSpawn = false;',
    '      }',
    '    };',
    '    if (orig && typeof orig[customPromisify] === "function") {',
    '      const origCustom = orig[customPromisify];',
    '      Object.defineProperty(fn, customPromisify, {',
    '        configurable: true,',
    '        value: function(...args) {',
    '          if (inSpawn) return origCustom.apply(this, args);',
    '          inSpawn = true;',
    '          try {',
    '            const cmd = typeof args[0] === "string" ? args[0] : label;',
    '            recordEffect("spawnAttempts", 1, `${label}:${String(cmd).slice(0, 64)}`);',
    '            const patchedArgs = envPatcher ? envPatcher(args) : args;',
    '            return origCustom.apply(this, patchedArgs);',
    '          } finally {',
    '            inSpawn = false;',
    '          }',
    '        },',
    '      });',
    '    }',
    '    return fn;',
    '  };',
    '',
    '  const patchLastOpts = (args, optIdx) => {',
    '    const copy = [...args];',
    '    const cur = copy[optIdx];',
    '    if (cur && typeof cur === "object" && !Array.isArray(cur)) {',
    '      copy[optIdx] = { ...cur, env: injectDescendantEnv(cur.env) };',
    '    } else if (cur === undefined) {',
    '      copy[optIdx] = { env: injectDescendantEnv(undefined) };',
    '    }',
    '    return copy;',
    '  };',
    '',
    '  const patchVarOpts = (args) => {',
    '    const copy = [...args];',
    '    if (Array.isArray(copy[1])) {',
    '      const cur = copy[2];',
    '      if (!cur || typeof cur === "function") {',
    '        copy.splice(2, 0, { env: injectDescendantEnv(undefined) });',
    '      } else if (typeof cur === "object") {',
    '        copy[2] = { ...cur, env: injectDescendantEnv(cur.env) };',
    '      }',
    '    } else if (!copy[1] || typeof copy[1] === "function") {',
    '      copy.splice(1, 0, { env: injectDescendantEnv(undefined) });',
    '    } else if (typeof copy[1] === "object") {',
    '      copy[1] = { ...copy[1], env: injectDescendantEnv(copy[1].env) };',
    '    }',
    '    return copy;',
    '  };',
    '',
    '  const cpMut = nodeModule.createRequire(import.meta.url)("node:child_process");',
    '  cpMut.spawn = wrapSpawnFn(cpMut.spawn, "spawn", (a) => Array.isArray(a[1]) ? patchLastOpts(a, 2) : patchLastOpts(a, 1));',
    '  cpMut.spawnSync = wrapSpawnFn(cpMut.spawnSync, "spawnSync", (a) => Array.isArray(a[1]) ? patchLastOpts(a, 2) : patchLastOpts(a, 1));',
    '  cpMut.exec = wrapSpawnFn(cpMut.exec, "exec", patchVarOpts);',
    '  cpMut.execSync = wrapSpawnFn(cpMut.execSync, "execSync", (a) => patchLastOpts(a, 1));',
    '  cpMut.execFile = wrapSpawnFn(cpMut.execFile, "execFile", patchVarOpts);',
    '  cpMut.execFileSync = wrapSpawnFn(cpMut.execFileSync, "execFileSync", (a) => Array.isArray(a[1]) ? patchLastOpts(a, 2) : patchLastOpts(a, 1));',
    '  cpMut.fork = wrapSpawnFn(cpMut.fork, "fork", patchVarOpts);',
    '',
    '  const wtMut = nodeModule.createRequire(import.meta.url)("node:worker_threads");',
    '  const OrigWorker = wtMut.Worker;',
    '  class BudgetedWorker extends OrigWorker {',
    '    constructor(filename, options) {',
    '      recordEffect("workerStarts", 1, `Worker:${String(filename).slice(0, 64)}`);',
    '      super(filename, options);',
    '    }',
    '  }',
    '  wtMut.Worker = BudgetedWorker;',
    '',
    '  let inTimer = false;',
    '  const chargeTimer = (label, rawDelay) => {',
    '    if (inTimer) return;',
    '    inTimer = true;',
    '    try {',
    '      const num = Number(rawDelay);',
    '      const delayMs = Number.isFinite(num) && num > 0 ? Math.ceil(num) : 0;',
    '      recordEffect("realTimerRequests", 1, `${label}(${delayMs}ms)`);',
    '      if (delayMs > 0) recordEffect("requestedDelayMs", delayMs, `${label}(${delayMs}ms)`);',
    '    } finally {',
    '      inTimer = false;',
    '    }',
    '  };',
    '',
    '  const tmMut = nodeModule.createRequire(import.meta.url)("node:timers");',
    '  const origSetTimeout = globalThis.setTimeout;',
    '  const origSetInterval = globalThis.setInterval;',
    '  const wrappedSetTimeout = function(fn, delay, ...rest) {',
    '    chargeTimer("setTimeout", delay);',
    '    return origSetTimeout.call(this, fn, delay, ...rest);',
    '  };',
    '  Object.assign(wrappedSetTimeout, origSetTimeout);',
    '  if (origSetTimeout && typeof origSetTimeout[customPromisify] === "function") {',
    '    const origCustomTimeout = origSetTimeout[customPromisify];',
    '    Object.defineProperty(wrappedSetTimeout, customPromisify, {',
    '      configurable: true,',
    '      value: function(delay, ...rest) {',
    '        chargeTimer("promisify(setTimeout)", delay);',
    '        return origCustomTimeout.call(this, delay, ...rest);',
    '      },',
    '    });',
    '  }',
    '  const wrappedSetInterval = function(fn, delay, ...rest) {',
    '    chargeTimer("setInterval", delay);',
    '    return origSetInterval.call(this, fn, delay, ...rest);',
    '  };',
    '  Object.assign(wrappedSetInterval, origSetInterval);',
    '  globalThis.setTimeout = wrappedSetTimeout;',
    '  globalThis.setInterval = wrappedSetInterval;',
    '  tmMut.setTimeout = wrappedSetTimeout;',
    '  tmMut.setInterval = wrappedSetInterval;',
    '',
    '  const tmpMut = nodeModule.createRequire(import.meta.url)("node:timers/promises");',
    '  const origPSetTimeout = tmpMut.setTimeout;',
    '  const origPSetInterval = tmpMut.setInterval;',
    '  tmpMut.setTimeout = function(delay, ...rest) {',
    '    chargeTimer("timers/promises.setTimeout", delay);',
    '    return origPSetTimeout.call(this, delay, ...rest);',
    '  };',
    '  tmpMut.setInterval = function(delay, ...rest) {',
    '    chargeTimer("timers/promises.setInterval", delay);',
    '    return origPSetInterval.call(this, delay, ...rest);',
    '  };',
    '  if (tmpMut.scheduler && typeof tmpMut.scheduler.wait === "function") {',
    '    const origWait = tmpMut.scheduler.wait.bind(tmpMut.scheduler);',
    '    tmpMut.scheduler.wait = function(delay, ...rest) {',
    '      chargeTimer("scheduler.wait", delay);',
    '      return origWait(delay, ...rest);',
    '    };',
    '  }',
    '',
    '  const origAtomicsWait = Atomics.wait;',
    '  Atomics.wait = function(typedArray, index, value, timeout) {',
    '    const ms = timeout === undefined ? 1 : (Number.isFinite(Number(timeout)) && Number(timeout) > 0 ? Math.ceil(Number(timeout)) : 0);',
    '    recordEffect("blockingWaits", 1, `Atomics.wait(${timeout ?? "unbounded"})`);',
    '    if (ms > 0) recordEffect("requestedDelayMs", ms, `Atomics.wait(${ms}ms)`);',
    '    return origAtomicsWait.call(Atomics, typedArray, index, value, timeout);',
    '  };',
    '  if (typeof Atomics.waitAsync === "function") {',
    '    const origWaitAsync = Atomics.waitAsync;',
    '    Atomics.waitAsync = function(typedArray, index, value, timeout) {',
    '      const ms = timeout === undefined ? 1 : (Number.isFinite(Number(timeout)) && Number(timeout) > 0 ? Math.ceil(Number(timeout)) : 0);',
    '      recordEffect("blockingWaits", 1, `Atomics.waitAsync(${timeout ?? "unbounded"})`);',
    '      if (ms > 0) recordEffect("requestedDelayMs", ms, `Atomics.waitAsync(${ms}ms)`);',
    '      return origWaitAsync.call(Atomics, typedArray, index, value, timeout);',
    '    };',
    '  }',
    '',
    '  let inNet = false;',
    '  const chargeNet = (label) => {',
    '    if (inNet) return;',
    '    inNet = true;',
    '    try { recordEffect("networkAttempts", 1, label); } finally { inNet = false; }',
    '  };',
    '  const netMut = nodeModule.createRequire(import.meta.url)("node:net");',
    '  const origSocketConnect = netMut.Socket.prototype.connect;',
    '  netMut.Socket.prototype.connect = function(...args) {',
    '    chargeNet("net.Socket.connect");',
    '    return origSocketConnect.apply(this, args);',
    '  };',
    '  const httpMut = nodeModule.createRequire(import.meta.url)("node:http");',
    '  const origHttpReq = httpMut.request;',
    '  httpMut.request = function(...args) { chargeNet("http.request"); return origHttpReq.apply(this, args); };',
    '  const httpsMut = nodeModule.createRequire(import.meta.url)("node:https");',
    '  const origHttpsReq = httpsMut.request;',
    '  httpsMut.request = function(...args) { chargeNet("https.request"); return origHttpsReq.apply(this, args); };',
    '  const dnsMut = nodeModule.createRequire(import.meta.url)("node:dns");',
    '  const origLookup = dnsMut.lookup;',
    '  const wrappedLookup = function(...args) {',
    '    chargeNet("dns.lookup");',
    '    return origLookup.apply(this, args);',
    '  };',
    '  if (origLookup && typeof origLookup[customPromisify] === "function") {',
    '    const origCustomLookup = origLookup[customPromisify];',
    '    Object.defineProperty(wrappedLookup, customPromisify, {',
    '      configurable: true,',
    '      value: function(...args) { chargeNet("dns.lookup"); return origCustomLookup.apply(this, args); },',
    '    });',
    '  }',
    '  dnsMut.lookup = wrappedLookup;',
    '  const dgramMut = nodeModule.createRequire(import.meta.url)("node:dgram");',
    '  const origDgramSend = dgramMut.Socket.prototype.send;',
    '  dgramMut.Socket.prototype.send = function(...args) { chargeNet("dgram.send"); return origDgramSend.apply(this, args); };',
    '  if (typeof globalThis.fetch === "function") {',
    '    const origFetch = globalThis.fetch;',
    '    globalThis.fetch = function(...args) { chargeNet("fetch"); return origFetch.apply(this, args); };',
    '  }',
    '',
    '  nodeModule.syncBuiltinESMExports();',
    '  void childProcess; void dgram; void dns; void http; void https; void net; void timers; void timersPromises; void workerThreads;',
    '}',
    '',
  ].join('\n');
}

function buildReporterModuleSource(): string {
  return [
    'import { readFileSync } from "node:fs";',
    '',
    'const cfgPath = process.env.SVEGA_BUDGET_REPORTER_CONFIG;',
    'delete process.env.SVEGA_BUDGET_REPORTER_CONFIG;',
    'const cfg = cfgPath ? JSON.parse(readFileSync(cfgPath, "utf8")) : undefined;',
    '',
    'export default async function* vegaBudgetReporter(source) {',
    '  if (!cfg) return;',
    '  let seq = 0;',
    '  const emit = (payload) => JSON.stringify({ v: 1, nonce: cfg.nonce, unitId: cfg.unitId, seq: ++seq, ...payload }) + "\\n";',
    '  yield emit({ kind: "start" });',
    '  for await (const event of source) {',
    '    const d = event.data || {};',
    '    if ((event.type === "test:pass" || event.type === "test:fail") && d.details?.type !== "suite") {',
    '      if (d.file !== undefined && d.line !== undefined) {',
    '        const key = `${d.file}:${d.line}:${d.column ?? 0}:${d.nesting ?? 0}:${d.name ?? ""}`;',
    '        const disposition = event.type === "test:fail"',
    '          ? (d.details?.error?.failureType === "cancelledByParent" ? "cancelled" : "fail")',
    '          : d.skip ? "skip" : d.todo ? "todo" : "pass";',
    '        yield emit({ kind: "case", key, disposition });',
    '      }',
    '    } else if (event.type === "test:summary") {',
    '      const c = d.counts || {};',
    '      yield emit({',
    '        kind: "summary",',
    '        counts: {',
    '          tests: Number(c.tests || 0),',
    '          passed: Number(c.passed || 0),',
    '          failed: Number(c.failed || 0),',
    '          skipped: Number(c.skipped || 0),',
    '          todo: Number(c.todo || 0),',
    '          cancelled: Number(c.cancelled || 0),',
    '        },',
    '      });',
    '    }',
    '  }',
    '  yield emit({ kind: "end" });',
    '}',
    '',
  ].join('\n');
}

function parseJsonLines<T>(raw: string): readonly T[] | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return [];
  const out: T[] = [];
  for (const line of trimmed.split('\n')) {
    if (line.trim() === '') continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      return undefined;
    }
  }
  return out;
}

interface PlannedUnitTarget {
  readonly unit: TestUnitInventoryEntry;
  readonly runnablePath: string;
}

function compiledCounterpartRelativePath(srcRel: string): string | undefined {
  const match = /^(?:(.+)\/)?src\/(.+\.(?:test|spec))\.([cm]?)tsx?$/i.exec(srcRel);
  if (match === null) return undefined;
  const prefix = match[1] !== undefined ? `${match[1]}/` : '';
  const stem = match[2];
  const extPrefix = (match[3] ?? '').toLowerCase();
  if (stem === undefined) return undefined;
  return `${prefix}dist/${stem}.${extPrefix}js`;
}

function sourceCounterpartCandidates(distRel: string): readonly string[] {
  const match = /^(?:(.+)\/)?dist\/(.+\.(?:test|spec))\.([cm]?)js$/i.exec(distRel);
  if (match === null) return [];
  const prefix = match[1] !== undefined ? `${match[1]}/` : '';
  const stem = match[2];
  const extPrefix = (match[3] ?? '').toLowerCase();
  if (stem === undefined) return [];
  return extPrefix === ''
    ? [`${prefix}src/${stem}.ts`, `${prefix}src/${stem}.tsx`, `${prefix}src/${stem}.js`]
    : [`${prefix}src/${stem}.${extPrefix}ts`, `${prefix}src/${stem}.${extPrefix}js`];
}

async function resolveDefaultRunnablePath(worktreeRoot: string, unitPath: string): Promise<string> {
  const srcAbs = resolve(worktreeRoot, unitPath);
  const compiledRel = compiledCounterpartRelativePath(unitPath);
  if (compiledRel === undefined) return srcAbs;
  const compiledAbs = resolve(worktreeRoot, compiledRel);
  const [srcSt, compiledSt] = await Promise.all([
    lstat(srcAbs).catch(() => undefined),
    lstat(compiledAbs).catch(() => undefined),
  ]);
  if (compiledSt?.isFile() && !compiledSt.isSymbolicLink() && (srcSt === undefined || compiledSt.mtimeMs + 1 >= srcSt.mtimeMs)) {
    return compiledAbs;
  }
  return srcAbs;
}

async function resolvePlannedUnitTargets(
  worktreeRoot: string,
  explicitFiles: readonly string[],
  headInventory: TestInventorySnapshot,
): Promise<readonly PlannedUnitTarget[]> {
  if (explicitFiles.length === 0) {
    return Promise.all(headInventory.units.map(async (unit) => ({
      unit,
      runnablePath: await resolveDefaultRunnablePath(worktreeRoot, unit.path),
    })));
  }
  const byRel = new Map(headInventory.units.map((u) => [u.path, u]));
  const selected: PlannedUnitTarget[] = [];
  const seenUnits = new Set<string>();
  for (const rawFile of explicitFiles) {
    const abs = isAbsolute(rawFile) ? resolve(rawFile) : resolve(worktreeRoot, rawFile);
    const rel = relative(worktreeRoot, abs).replaceAll('\\', '/');
    const existing = byRel.get(rel);
    if (existing !== undefined) {
      if (!seenUnits.has(existing.path)) {
        seenUnits.add(existing.path);
        selected.push({
          unit: existing,
          runnablePath: await resolveDefaultRunnablePath(worktreeRoot, existing.path),
        });
      }
      continue;
    }
    const st = await lstat(abs).catch(() => undefined);
    if (st?.isFile() && !st.isSymbolicLink()) {
      const mappedSrc = sourceCounterpartCandidates(rel)
        .map((candidate) => byRel.get(candidate))
        .find((entry): entry is TestUnitInventoryEntry => entry !== undefined);
      if (mappedSrc !== undefined) {
        if (!seenUnits.has(mappedSrc.path)) {
          seenUnits.add(mappedSrc.path);
          selected.push({ unit: mappedSrc, runnablePath: abs });
        }
        continue;
      }
      if (!seenUnits.has(rel)) {
        seenUnits.add(rel);
        const bytes = await readFile(abs);
        const blobOid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        selected.push({
          unit: {
            path: rel,
            family: classifyRecognizedTestPath(rel) ?? 'js-ts',
            blobOid,
            sourceBytes: bytes.length,
          },
          runnablePath: abs,
        });
      }
    }
  }
  return selected;
}

function runSingleNodeChild(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ readonly exitCode: number; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }> {
  return new Promise((resolveChild) => {
    const child = spawn(executable, [...args], {
      cwd,
      env: withoutReceiptSigningKeys(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    const watchdog = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    watchdog.unref();
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', (err) => {
      clearTimeout(watchdog);
      resolveChild({
        exitCode: 1,
        signal: null,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: `${Buffer.concat(errChunks).toString('utf8')}\n${err.message}`.trim(),
        timedOut,
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(watchdog);
      resolveChild({
        exitCode: code ?? 1,
        signal,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
      });
    });
  });
}

function buildEnforcedZeroMap(budget: ModeBudget): Readonly<Partial<Record<CostMetric, boolean>>> {
  const req = budget.require ?? {};
  const lim = budget.unit ?? {};
  const out: Partial<Record<CostMetric, boolean>> = {};
  for (const metric of ['spawnAttempts', 'workerStarts', 'realTimerRequests', 'requestedDelayMs', 'blockingWaits', 'networkAttempts'] as const) {
    if (req[metric] === 'enforced' && lim[metric] === 0) {
      out[metric] = true;
    }
  }
  return out;
}

export async function observeNodeTestTree(input: ObservedNodeTreeInput): Promise<ObservedNodeTreeResult> {
  const { worktreeRoot, scratchDir, executable, nodeArgs, explicitFiles, stdoutReporter, env, mode, budget } = input;
  const timeoutMs = input.timeoutMs ?? 60_000;
  const headInventory = await collectWorkingTreeTestInventory(worktreeRoot);
  const plannedTargets = await resolvePlannedUnitTargets(worktreeRoot, explicitFiles, headInventory);
  const plannedUnits = plannedTargets.map((target) => target.unit);
  const enforcedZero = input.baselineMode === true ? {} : buildEnforcedZeroMap(budget);

  if (plannedUnits.length === 0) {
    const emptyObservation: SuiteBudgetObservation = {
      units: [],
      suiteMetrics: {
        units: { kind: 'known', assurance: 'observed', value: 0, boundary: 'inventory-file-count' },
        cases: { kind: 'known', assurance: 'observed', value: 0, boundary: 'node-test-reporter-v1' },
        sourceBytes: { kind: 'known', assurance: 'observed', value: 0, boundary: 'git-blob-bytes' },
        spawnAttempts: { kind: 'known', assurance: enforcedZero.spawnAttempts ? 'enforced' : 'observed', value: 0, boundary: 'node-preload-v1' },
        workerStarts: { kind: 'known', assurance: enforcedZero.workerStarts ? 'enforced' : 'observed', value: 0, boundary: 'node-preload-v1' },
        realTimerRequests: { kind: 'known', assurance: enforcedZero.realTimerRequests ? 'enforced' : 'observed', value: 0, boundary: 'node-preload-v1' },
        requestedDelayMs: { kind: 'known', assurance: enforcedZero.requestedDelayMs ? 'enforced' : 'observed', value: 0, boundary: 'node-preload-v1' },
        blockingWaits: { kind: 'known', assurance: enforcedZero.blockingWaits ? 'enforced' : 'observed', value: 0, boundary: 'node-preload-v1' },
        networkAttempts: { kind: 'known', assurance: enforcedZero.networkAttempts ? 'enforced' : 'observed', value: 0, boundary: 'node-preload-v1' },
      },
      provisional: headInventory.provisional,
    };
    return {
      inventory: headInventory,
      plannedUnits: [],
      observation: emptyObservation,
      execution: { status: 'unknown', format: stdoutReporter === 'spec' ? 'node-spec' : 'tap', total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 },
      anyChildFailed: false,
      streamErrors: [],
      firstEffects: {},
      totalCases: 0,
      stdout: '',
      stderr: '',
    };
  }

  const budgetDir = join(scratchDir, 'vega-budget');
  await ensureDir(budgetDir);

  const preloadPath = join(budgetDir, 'vega-budget-preload.mjs');
  const reporterPath = join(budgetDir, 'vega-budget-reporter.mjs');
  await Promise.all([
    writeFile(preloadPath, buildPreloadModuleSource(), { mode: 0o600 }),
    writeFile(reporterPath, buildReporterModuleSource(), { mode: 0o600 }),
  ]);
  const preloadUrl = pathToFileURL(preloadPath).href;

  const nonce = randomBytes(16).toString('hex');
  const requestedConcurrency = input.concurrency !== undefined && Number.isSafeInteger(input.concurrency) && input.concurrency >= 1
    ? input.concurrency
    : Math.min(availableParallelism(), 8);
  const concurrency = Math.max(1, Math.min(requestedConcurrency, plannedUnits.length));

  const scheduleOrder = [...plannedUnits.keys()].sort((leftIdx, rightIdx) => {
    const leftUnit = plannedUnits[leftIdx];
    const rightUnit = plannedUnits[rightIdx];
    const byteDiff = (rightUnit?.sourceBytes ?? 0) - (leftUnit?.sourceBytes ?? 0);
    if (byteDiff !== 0) return byteDiff;
    const leftPath = leftUnit?.path ?? '';
    const rightPath = rightUnit?.path ?? '';
    return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0;
  });

  interface UnitRunArtifact {
    readonly unit: TestUnitInventoryEntry;
    readonly preloadLogPath: string;
    readonly reporterLogPath: string;
    readonly exitCode: number;
    readonly signal: NodeJS.Signals | null;
    readonly timedOut: boolean;
    readonly stdout: string;
    readonly stderr: string;
  }

  const artifacts = new Array<UnitRunArtifact>(plannedUnits.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < scheduleOrder.length) {
      const orderSlot = cursor++;
      const idx = scheduleOrder[orderSlot];
      if (idx === undefined) continue;
      const target = plannedTargets[idx];
      if (target === undefined) continue;
      const { unit, runnablePath } = target;
      const preloadLogPath = join(budgetDir, `unit-${idx}.preload.jsonl`);
      const reporterLogPath = join(budgetDir, `unit-${idx}.reporter.jsonl`);
      const unitCfgPath = join(budgetDir, `unit-${idx}.cfg.json`);
      const repCfgPath = join(budgetDir, `unit-${idx}.rep.cfg.json`);
      await Promise.all([
        writeFile(unitCfgPath, JSON.stringify({
          nonce,
          unitId: unit.path,
          worktreeRoot,
          preloadLogPath,
          preloadUrl,
          enforcedZero,
        }), { mode: 0o600 }),
        writeFile(repCfgPath, JSON.stringify({
          nonce,
          unitId: unit.path,
        }), { mode: 0o600 }),
      ]);

      const filteredFlags = nodeArgs.filter((arg, i) => {
        if (arg === '--test' || arg.startsWith('--test-reporter')) return false;
        if (i > 0 && (nodeArgs[i - 1] === '--test-reporter' || nodeArgs[i - 1] === '--test-reporter-destination')) return false;
        return true;
      });

      const childArgs = [
        '--import',
        preloadUrl,
        '--test',
        '--experimental-test-isolation=none',
        `--test-reporter=${stdoutReporter}`,
        '--test-reporter-destination=stdout',
        `--test-reporter=${pathToFileURL(reporterPath).href}`,
        `--test-reporter-destination=${reporterLogPath}`,
        ...filteredFlags,
        runnablePath,
      ];

      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        NODE_OPTIONS: undefined,
        NODE_TEST_CONTEXT: undefined,
        SVEGA_BUDGET_UNIT_CONFIG: unitCfgPath,
        SVEGA_BUDGET_REPORTER_CONFIG: repCfgPath,
      };

      const res = await runSingleNodeChild(executable, childArgs, worktreeRoot, childEnv, timeoutMs);
      artifacts[idx] = {
        unit,
        preloadLogPath,
        reporterLogPath,
        exitCode: res.exitCode,
        signal: res.signal,
        timedOut: res.timedOut,
        stdout: res.stdout,
        stderr: res.stderr,
      };
    }
  }));

  const unitObservations: UnitBudgetObservation[] = [];
  const firstEffects: Record<string, TestBudgetFirstEffect[]> = {};
  const streamErrors: string[] = [];

  let totalExecutedPassed = 0;
  let totalFailed = 0;
  let totalSkipped = 0;
  let totalCancelled = 0;
  let totalRegisteredCases = 0;
  let anyChildFailed = false;

  const suiteEffectSums: Record<'spawnAttempts' | 'workerStarts' | 'realTimerRequests' | 'requestedDelayMs' | 'blockingWaits' | 'networkAttempts', number> = {
    spawnAttempts: 0,
    workerStarts: 0,
    realTimerRequests: 0,
    requestedDelayMs: 0,
    blockingWaits: 0,
    networkAttempts: 0,
  };

  for (const art of artifacts) {
    if (art.exitCode !== 0 || art.signal !== null) anyChildFailed = true;
    if (art.timedOut) {
      streamErrors.push(`${mode}:${art.unit.path}: unit timed out after ${timeoutMs}ms`);
      continue;
    }
    if (!existsSync(art.preloadLogPath) || !existsSync(art.reporterLogPath)) {
      streamErrors.push(`${mode}:${art.unit.path}: missing observer handshake stream`);
      continue;
    }
    const preloadRecords = parseJsonLines<PreloadEventRecord>(readFileSync(art.preloadLogPath, 'utf8'));
    const reporterRecords = parseJsonLines<ReporterEventRecord>(readFileSync(art.reporterLogPath, 'utf8'));
    if (preloadRecords === undefined || reporterRecords === undefined) {
      streamErrors.push(`${mode}:${art.unit.path}: malformed observer event stream`);
      continue;
    }

    const primaryPreload = preloadRecords.filter((r) => r.descendant !== true);
    let prevPreSeq = 0;
    let preSeqValid = true;
    for (const rec of primaryPreload) {
      if (rec.v !== 1 || rec.nonce !== nonce || rec.unitId !== art.unit.path || rec.seq !== prevPreSeq + 1) {
        preSeqValid = false;
        break;
      }
      prevPreSeq = rec.seq;
    }
    const hasPrimaryStart = primaryPreload[0]?.kind === 'start';
    const hasPrimaryExit = primaryPreload.at(-1)?.kind === 'exit';

    let prevRepSeq = 0;
    let repSeqValid = true;
    for (const rec of reporterRecords) {
      if (rec.v !== 1 || rec.nonce !== nonce || rec.unitId !== art.unit.path || rec.seq !== prevRepSeq + 1) {
        repSeqValid = false;
        break;
      }
      prevRepSeq = rec.seq;
    }
    const hasRepStart = reporterRecords[0]?.kind === 'start';
    const hasRepEnd = reporterRecords.at(-1)?.kind === 'end';

    if (!preSeqValid || !hasPrimaryStart || !hasPrimaryExit || !repSeqValid || !hasRepStart || !hasRepEnd) {
      streamErrors.push(`${mode}:${art.unit.path}: incomplete or non-monotonic worker event stream`);
      continue;
    }

    const uniqueCases = new Set<string>();
    for (const rec of reporterRecords) {
      if (rec.kind !== 'case' || rec.key === undefined) continue;
      uniqueCases.add(rec.key);
      if (rec.disposition === 'pass') totalExecutedPassed += 1;
      else if (rec.disposition === 'fail') totalFailed += 1;
      else if (rec.disposition === 'skip' || rec.disposition === 'todo') totalSkipped += 1;
      else if (rec.disposition === 'cancelled') totalCancelled += 1;
    }

    const unitCases = uniqueCases.size;
    totalRegisteredCases += unitCases;

    const counts: Record<'spawnAttempts' | 'workerStarts' | 'realTimerRequests' | 'requestedDelayMs' | 'blockingWaits' | 'networkAttempts', number> = {
      spawnAttempts: 0,
      workerStarts: 0,
      realTimerRequests: 0,
      requestedDelayMs: 0,
      blockingWaits: 0,
      networkAttempts: 0,
    };

    const unitEffects: TestBudgetFirstEffect[] = [];
    const recordedFirstMetrics = new Set<CostMetric>();

    for (const rec of preloadRecords) {
      if (rec.v !== 1 || rec.nonce !== nonce || rec.unitId !== art.unit.path || rec.kind !== 'effect') continue;
      const metric = rec.metric;
      const amount = rec.amount ?? 0;
      if (metric !== undefined && Object.hasOwn(counts, metric) && Number.isSafeInteger(amount) && amount > 0) {
        const typedMetric = metric as keyof typeof counts;
        counts[typedMetric] += amount;
        suiteEffectSums[typedMetric] += amount;
        if (!recordedFirstMetrics.has(metric)) {
          recordedFirstMetrics.add(metric);
          unitEffects.push({
            metric,
            detail: rec.detail ?? metric,
            ...(rec.callerLocation === undefined ? {} : { callerLocation: rec.callerLocation }),
          });
        }
      }
    }

    if (unitEffects.length > 0) {
      firstEffects[art.unit.path] = unitEffects;
    }

    const assuranceFor = (m: keyof typeof counts): Assurance => (enforcedZero[m] === true ? 'enforced' : 'observed');
    const metrics: Partial<Record<CostMetric, MetricReading>> = {
      cases: { kind: 'known', assurance: 'observed', value: unitCases, boundary: 'node-test-reporter-v1' },
      sourceBytes: { kind: 'known', assurance: 'observed', value: art.unit.sourceBytes, boundary: 'git-blob-bytes' },
      spawnAttempts: { kind: 'known', assurance: assuranceFor('spawnAttempts'), value: counts.spawnAttempts, boundary: 'node-preload-v1' },
      workerStarts: { kind: 'known', assurance: assuranceFor('workerStarts'), value: counts.workerStarts, boundary: 'node-preload-v1' },
      realTimerRequests: { kind: 'known', assurance: assuranceFor('realTimerRequests'), value: counts.realTimerRequests, boundary: 'node-preload-v1' },
      requestedDelayMs: { kind: 'known', assurance: assuranceFor('requestedDelayMs'), value: counts.requestedDelayMs, boundary: 'node-preload-v1' },
      blockingWaits: { kind: 'known', assurance: assuranceFor('blockingWaits'), value: counts.blockingWaits, boundary: 'node-preload-v1' },
      networkAttempts: { kind: 'known', assurance: assuranceFor('networkAttempts'), value: counts.networkAttempts, boundary: 'node-preload-v1' },
    };

    unitObservations.push({
      path: art.unit.path,
      blobOid: art.unit.blobOid,
      metrics,
    });
  }

  const isPartialSelection = explicitFiles.length > 0 && plannedUnits.length < headInventory.totalUnits;
  const effectiveInventory = isPartialSelection
    ? buildTestInventorySnapshot(plannedUnits, headInventory.provisional)
    : headInventory;

  const observation: SuiteBudgetObservation = {
    units: unitObservations,
    suiteMetrics: {
      units: { kind: 'known', assurance: 'observed', value: effectiveInventory.totalUnits, boundary: 'inventory-file-count' },
      cases: { kind: 'known', assurance: 'observed', value: totalRegisteredCases, boundary: 'node-test-reporter-v1' },
      sourceBytes: { kind: 'known', assurance: 'observed', value: effectiveInventory.totalSourceBytes, boundary: 'git-blob-bytes' },
      spawnAttempts: { kind: 'known', assurance: enforcedZero.spawnAttempts ? 'enforced' : 'observed', value: suiteEffectSums.spawnAttempts, boundary: 'node-preload-v1' },
      workerStarts: { kind: 'known', assurance: enforcedZero.workerStarts ? 'enforced' : 'observed', value: suiteEffectSums.workerStarts, boundary: 'node-preload-v1' },
      realTimerRequests: { kind: 'known', assurance: enforcedZero.realTimerRequests ? 'enforced' : 'observed', value: suiteEffectSums.realTimerRequests, boundary: 'node-preload-v1' },
      requestedDelayMs: { kind: 'known', assurance: enforcedZero.requestedDelayMs ? 'enforced' : 'observed', value: suiteEffectSums.requestedDelayMs, boundary: 'node-preload-v1' },
      blockingWaits: { kind: 'known', assurance: enforcedZero.blockingWaits ? 'enforced' : 'observed', value: suiteEffectSums.blockingWaits, boundary: 'node-preload-v1' },
      networkAttempts: { kind: 'known', assurance: enforcedZero.networkAttempts ? 'enforced' : 'observed', value: suiteEffectSums.networkAttempts, boundary: 'node-preload-v1' },
    },
    provisional: effectiveInventory.provisional,
  };

  const totalCount = totalExecutedPassed + totalFailed + totalSkipped + totalCancelled;
  const execution: TestExecutionEvidence = anyChildFailed || totalFailed > 0 || totalCancelled > 0
    ? {
        status: 'failure',
        format: stdoutReporter === 'spec' ? 'node-spec' : 'tap',
        total: totalCount,
        passed: totalExecutedPassed,
        failed: totalFailed,
        skipped: totalSkipped,
        cancelled: totalCancelled,
      }
    : totalExecutedPassed > 0
      ? {
          status: 'success',
          format: stdoutReporter === 'spec' ? 'node-spec' : 'tap',
          total: totalCount,
          passed: totalExecutedPassed,
          failed: 0,
          skipped: totalSkipped,
          cancelled: 0,
        }
      : {
          status: 'unknown',
          format: stdoutReporter === 'spec' ? 'node-spec' : 'tap',
          total: totalCount,
          passed: 0,
          failed: 0,
          skipped: totalSkipped,
          cancelled: 0,
        };

  return {
    inventory: effectiveInventory,
    plannedUnits,
    observation,
    execution,
    anyChildFailed,
    streamErrors,
    firstEffects,
    totalCases: totalRegisteredCases,
    stdout: artifacts.map((a) => a.stdout).join(''),
    stderr: artifacts.map((a) => a.stderr).filter(Boolean).join('\n'),
  };
}

export async function runObservedNodeTestPlan(input: ObservedNodeTestInput): Promise<ObservedNodeTestOutcome> {
  const { worktreeRoot, scratchDir, executable, nodeArgs, explicitFiles, stdoutReporter, env, plan } = input;
  const observed = await observeNodeTestTree({
    worktreeRoot,
    scratchDir,
    executable,
    nodeArgs,
    explicitFiles,
    stdoutReporter,
    env,
    mode: plan.mode,
    budget: plan.budget,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.concurrency === undefined ? {} : { concurrency: input.concurrency }),
  });

  if (observed.plannedUnits.length === 0) {
    const decision: BudgetDecision = {
      kind: 'incomplete',
      reasons: [`${plan.mode}: zero test units matched selection`],
    };
    return {
      exitCode: 1,
      stdout: '',
      stderr: `test-budget incomplete: ${plan.mode}: zero test units matched selection\n`,
      execution: { status: 'unknown', total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 },
      budget: {
        mode: plan.mode,
        adapter: 'node-test',
        observed: true,
        decision,
        totalUnits: 0,
        totalCases: 0,
      },
    };
  }

  let combinedStderr = observed.stderr;
  if (observed.streamErrors.length > 0) {
    const decision: BudgetDecision = { kind: 'incomplete', reasons: observed.streamErrors };
    combinedStderr = [combinedStderr, ...observed.streamErrors.map((r) => `test-budget incomplete: ${r}`)].filter(Boolean).join('\n');
    return {
      exitCode: 1,
      stdout: observed.stdout,
      stderr: combinedStderr,
      execution: { status: 'failure' },
      budget: {
        mode: plan.mode,
        adapter: 'node-test',
        observed: true,
        decision,
        totalUnits: observed.plannedUnits.length,
        totalCases: observed.totalCases,
        ...(Object.keys(observed.firstEffects).length === 0 ? {} : { firstEffects: observed.firstEffects }),
      },
    };
  }

  const fullHeadInventory = await collectWorkingTreeTestInventory(worktreeRoot);
  const rawBaseInventory = plan.baseSha !== undefined
    ? await collectRevisionTestInventory(worktreeRoot, plan.baseSha).catch(() => fullHeadInventory)
    : fullHeadInventory;
  const isPartialSelection = explicitFiles.length > 0 && observed.plannedUnits.length < fullHeadInventory.totalUnits;
  const effectiveBaseInventory = isPartialSelection
    ? buildTestInventorySnapshot(
        rawBaseInventory.units.filter((u) => observed.plannedUnits.some((p) => p.path === u.path)),
        rawBaseInventory.provisional,
      )
    : rawBaseInventory;

  const baseStructural = observationFromStructuralInventory(effectiveBaseInventory);
  const baseWithZeroDefaults: SuiteBudgetObservation = {
    ...baseStructural,
    units: baseStructural.units.map((u) => ({
      ...u,
      metrics: {
        ...u.metrics,
        cases: { kind: 'known', assurance: 'observed', value: plan.budget.unit?.cases ?? 64, boundary: 'policy-cap-default' },
        spawnAttempts: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
        workerStarts: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
        realTimerRequests: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
        requestedDelayMs: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
        blockingWaits: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
        networkAttempts: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
      },
    })),
    suiteMetrics: {
      ...baseStructural.suiteMetrics,
      cases: { kind: 'known', assurance: 'observed', value: plan.budget.suite?.cases ?? 65_536, boundary: 'policy-cap-default' },
      spawnAttempts: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
      workerStarts: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
      realTimerRequests: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
      requestedDelayMs: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
      blockingWaits: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
      networkAttempts: { kind: 'known', assurance: 'observed', value: 0, boundary: 'zero-default' },
    },
  };

  const decision = compareBudgetObservations({
    mode: plan.mode,
    budget: plan.budget,
    scope: plan.scopeOverride ?? (isPartialSelection ? 'affected' : 'review'),
    baseInventory: effectiveBaseInventory,
    headInventory: observed.inventory,
    baseObservation: baseWithZeroDefaults,
    headObservation: observed.observation,
  });

  if (decision.kind === 'violation') {
    const details = decision.findings.map((finding) => {
      const metric = finding.ruleId.replace('test-budget/', '') as CostMetric;
      const first = observed.firstEffects[finding.file]?.find((e) => e.metric === metric);
      const locLine = first?.callerLocation ? `\n  First request at ${first.callerLocation} (${first.detail})` : '';
      return `${finding.message}${locLine}${finding.fixHint ? `\n  ${finding.fixHint}` : ''}`;
    });
    combinedStderr = [combinedStderr, ...details].filter(Boolean).join('\n');
  } else if (decision.kind === 'incomplete') {
    combinedStderr = [combinedStderr, ...decision.reasons.map((r) => `test-budget incomplete: ${r}`)].filter(Boolean).join('\n');
  }

  const budgetFailed = decision.kind !== 'pass';
  const finalExitCode = observed.anyChildFailed || budgetFailed ? 1 : 0;

  return {
    exitCode: finalExitCode,
    stdout: observed.stdout,
    stderr: combinedStderr,
    execution: observed.execution,
    budget: {
      mode: plan.mode,
      adapter: 'node-test',
      observed: true,
      decision,
      totalUnits: observed.plannedUnits.length,
      totalCases: observed.totalCases,
      ...(Object.keys(observed.firstEffects).length === 0 ? {} : { firstEffects: observed.firstEffects }),
    },
  };
}
