import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { glob, stat } from 'node:fs/promises';
import { homedir, availableParallelism, loadavg, setPriority } from 'node:os';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const phase5File = 'dist/phase5-mutants.test.js';
const ciApprovalFile = 'dist/ci-approval-consumer.test.js';
const obsPoolFile = 'dist/cli-task-observation-pool.test.js';
const unsplitFiles = new Set([
  phase5File,
  obsPoolFile,
  'dist/cli-landing-base.test.js',
  'dist/cli-landing-carry.test.js',
  'dist/runners/code-runners.test.js',
]);

const seedWeightsMs = {
  'dist/phase5-mutants.test.js': 21000,
  'dist/cli.test.js': 15600,
  'dist/cli-task-observation-pool.test.js': 11900,
  'dist/ci-approval-consumer.test.js': 11300,
  'dist/cli-mission-schedule.test.js': 10800,
  'dist/cli-landing-base.test.js': 6500,
  'dist/runners/autonomous-loop.test.js': 6000,
  'dist/cli-risk-landing.test.js': 6000,
  'dist/work-cli.test.js': 5800,
  'dist/runners/code-runners.test.js': 5300,
  'dist/inverted-pyramid.test.js': 5200,
  'dist/cli-economics.test.js': 5200,
  'dist/runners/feature-driver-lifetime.test.js': 5100,
  'dist/core/doctor-runtime.test.js': 4900,
  'dist/adapters/adapters.test.js': 4800,
  'dist/runners/mission-scope.test.js': 4700,
  'dist/runners/feature-driver-authorization.test.js': 4500,
  'dist/core/git-worktrees.test.js': 4400,
  'dist/cli-policy-legacy.test.js': 4300,
  'dist/cli-admission-parity.test.js': 4100,
  'dist/cli-policy-uncomment.test.js': 4000,
  'dist/cli-task-missing-trunk.test.js': 3900,
  'dist/runners/candidate-checkout.test.js': 3700,
  'dist/runners/candidate.test.js': 3700,
  'dist/runners/feature-step.test.js': 3600,
  'dist/cli-next-required-ci.test.js': 3600,
  'dist/cli-admission-freshness.test.js': 3600,
  'dist/runners/generic-entry-evidence.test.js': 3500,
  'dist/cli-pr-preview-ci.test.js': 3500,
  'dist/cli-verify-features.test.js': 3500,
  'dist/cli-landing-carry.test.js': 3300,
  'dist/runners/local-commit.test.js': 3100,
  'dist/cli-scope-trigger.test.js': 2900,
  'dist/cli-task-exception-risk.test.js': 2900,
  'dist/cli-review-standalone.test.js': 2700,
  'dist/cli-mission-native.test.js': 2500,
  'dist/cli-test-gate-ref.test.js': 2500,
  'dist/cli-plan-next.test.js': 2500,
  'dist/cli-gate-admission.test.js': 2400,
  'dist/runners/post-merge-recheck.test.js': 2400,
  'dist/core/landing-guard-exception.test.js': 2300,
  'dist/cli-repeat-review.test.js': 2200,
  'dist/cli-review-observe.test.js': 2200,
  'dist/cli-landing-explicit.test.js': 2000,
};

function resolveTimingsCachePath() {
  const cacheBase = process.env.SVEGA_CACHE_DIR
    || (process.env.XDG_CACHE_HOME ? join(process.env.XDG_CACHE_HOME, 'svega') : join(homedir(), '.cache', 'svega'));
  return join(cacheBase, 'test-timings-v1.json');
}

function loadCachedTimings() {
  const path = resolveTimingsCachePath();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveCachedTimings(previous, measured) {
  if (measured.size === 0) return;
  const path = resolveTimingsCachePath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    const reset = process.env.SVEGA_RESET_TEST_TIMINGS === '1';
    const merged = reset ? {} : { ...previous };
    for (const [file, ms] of measured) {
      const prev = !reset && typeof merged[file] === 'number' ? merged[file] : ms;
      merged[file] = Math.round(prev * 0.2 + ms * 0.8);
    }
    writeFileSync(path, JSON.stringify(merged, null, 2) + '\n');
  } catch {}
}

async function discoverInventory() {
  const discovered = [...await Array.fromAsync(glob('dist/**/*.test.js'))].sort();
  const inventory = [];
  for (const file of discovered) {
    if (!(await stat(file)).isFile()) {
      throw new Error(`test inventory entry is not a file: ${file}`);
    }
    inventory.push(file.split(sep).join('/'));
  }
  if (new Set(inventory).size !== inventory.length) {
    throw new Error('test inventory contains duplicate paths');
  }
  return inventory;
}

function sameInventory(left, right) {
  return left.length === right.length && left.every((file, index) => file === right[index]);
}

function estimateWeightMs(file, cached) {
  if (typeof cached[file] === 'number' && cached[file] > 0) return cached[file];
  if (typeof seedWeightsMs[file] === 'number') return seedWeightsMs[file];
  try {
    const bytes = statSync(file).size;
    return Math.max(80, Math.min(2500, Math.round(bytes / 12)));
  } catch {
    return 250;
  }
}

function hasLifecycleOrSuiteImports(source) {
  for (const match of source.matchAll(/^\s*import\s+([^\n;]+?)\s+from\s+['"]node:test['"]/gm)) {
    if (/\b(?:describe|suite|before|after|beforeEach|afterEach)\b/.test(match[1] ?? '')) return true;
  }
  return /\btest\.(?:describe|suite|before|after|beforeEach|afterEach)\s*\(/.test(source);
}

function countTopLevelTestsRaw(file) {
  try {
    const source = readFileSync(file, 'utf8');
    if (hasLifecycleOrSuiteImports(source)) return 1;
    return source.match(/^\s*test\s*\(/gm)?.length ?? 0;
  } catch {
    return 0;
  }
}

function countShardeableTopLevelTests(file) {
  if (unsplitFiles.has(file)) return 1;
  const matches = countTopLevelTestsRaw(file);
  if (matches >= 16) return 4;
  if (matches >= 9) return 3;
  if (matches >= 4) return 2;
  return 1;
}

function findCiApprovalSplitSpecs(file) {
  try {
    const source = readFileSync(file, 'utf8');
    if (hasLifecycleOrSuiteImports(source)) return undefined;
    const blocks = source.split(/^test\s*\(/m).slice(1);
    if (blocks.length < 4) return undefined;
    const slowIndices = [];
    const fastEven = [];
    const fastOdd = [];
    for (let i = 0; i < blocks.length; i++) {
      if (/10_?100/.test(blocks[i] ?? '')) {
        slowIndices.push(i);
      } else if (fastEven.length <= fastOdd.length) {
        fastEven.push(i);
      } else {
        fastOdd.push(i);
      }
    }
    if (slowIndices.length !== 1) return undefined;
    const total = blocks.length;
    return {
      sleepSpec: [total, slowIndices],
      cpuParts: [
        ...(fastEven.length > 0 ? [{ weight: 500, spec: [total, fastEven] }] : []),
        ...(fastOdd.length > 0 ? [{ weight: 500, spec: [total, fastOdd] }] : []),
      ],
    };
  } catch {
    return undefined;
  }
}

function buildBalancedWorkerShards(files, workerCount, cached, isolatePhase5Wave = false) {
  const totalBins = Math.max(1, Math.min(workerCount, files.length));
  const dedicatedCpuShards = [];
  const sleepShards = [];
  const poolFiles = [];
  for (const file of files) {
    if (file === phase5File && totalBins >= 4 && countTopLevelTestsRaw(file) === 7) {
      dedicatedCpuShards.push({
        files: [phase5File],
        shardSpec: { [phase5File]: [7, [6]] },
        isPhase5PackShard: true,
      });
      poolFiles.push({ file: phase5File, fixedSpec: [7, [0, 1, 2, 3, 4, 5]], weight: 3200 });
    } else if (file === ciApprovalFile && totalBins >= 4) {
      const ciSpecs = findCiApprovalSplitSpecs(file);
      if (ciSpecs !== undefined) {
        sleepShards.push({
          files: [ciApprovalFile],
          shardSpec: { [ciApprovalFile]: ciSpecs.sleepSpec },
          isSleepShard: true,
        });
        for (const part of ciSpecs.cpuParts) {
          poolFiles.push({ file, fixedSpec: part.spec, weight: part.weight });
        }
      } else {
        poolFiles.push({ file, fixedSpec: undefined, weight: estimateWeightMs(file, cached) });
      }
    } else if (file === obsPoolFile && totalBins >= 4) {
      sleepShards.push({
        files: [obsPoolFile],
        shardSpec: {},
        isSleepShard: true,
      });
    } else {
      poolFiles.push({ file, fixedSpec: undefined, weight: estimateWeightMs(file, cached) });
    }
  }
  const binCount = isolatePhase5Wave
    ? totalBins
    : Math.max(1, totalBins - dedicatedCpuShards.length);
  const items = [];
  for (const entry of poolFiles) {
    const { file, fixedSpec, weight } = entry;
    if (fixedSpec !== undefined) {
      items.push({ file, weight, spec: fixedSpec });
      continue;
    }
    let parts = 1;
    if (binCount >= 8 && weight >= 10000) {
      const cap = file === 'dist/cli.test.js' || file === 'dist/cli-mission-schedule.test.js' ? 4 : 2;
      const maxParts = Math.min(countShardeableTopLevelTests(file), cap);
      if (maxParts > 1) parts = maxParts;
    }
    if (parts > 1) {
      const partWeight = Math.round(weight / parts);
      for (let rem = 0; rem < parts; rem++) {
        items.push({ file, weight: partWeight, spec: [parts, rem] });
      }
    } else {
      items.push({ file, weight, spec: undefined });
    }
  }
  items.sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));
  const bins = Array.from({ length: binCount }, () => ({ load: 0, files: [], fileSet: new Set(), shardSpec: {} }));
  for (const item of items) {
    let best;
    for (let i = 0; i < bins.length; i++) {
      if (bins[i].fileSet.has(item.file)) continue;
      if (best === undefined || bins[i].load < best.load) best = bins[i];
    }
    if (best === undefined) best = bins[0];
    best.files.push(item.file);
    best.fileSet.add(item.file);
    best.load += item.weight;
    if (item.spec !== undefined) {
      best.shardSpec[item.file] = item.spec;
    }
  }
  bins.sort((a, b) => b.load - a.load);
  return [
    ...dedicatedCpuShards,
    ...sleepShards,
    ...bins.filter((b) => b.files.length > 0).map((b) => ({ files: b.files, shardSpec: b.shardSpec })),
  ];
}

function gitChangedFiles(explicitBase) {
  const run = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const changed = new Set([
    ...run(['diff', '--name-only', 'HEAD']),
    ...run(['diff', '--name-only', '--cached']),
    ...run(['ls-files', '--others', '--exclude-standard']),
  ]);
  if (explicitBase !== undefined) {
    for (const f of run(['diff', '--name-only', `${explicitBase}...HEAD`])) changed.add(f);
  } else if (changed.size === 0) {
    try {
      for (const f of run(['diff', '--name-only', 'origin/main...HEAD'])) changed.add(f);
    } catch {
      try {
        for (const f of run(['diff', '--name-only', 'HEAD~1..HEAD'])) changed.add(f);
      } catch {}
    }
  }
  return [...changed];
}

async function selectAffectedTests(inventory, explicitBase) {
  let changed;
  try {
    changed = gitChangedFiles(explicitBase);
  } catch {
    return inventory;
  }
  if (changed.length === 0) return [];
  if (changed.some((f) => f === 'package.json' || f.startsWith('tsconfig') || f.startsWith('scripts/'))) {
    return inventory;
  }
  const allDistJs = [...await Array.fromAsync(glob('dist/**/*.js'))].map((f) => f.split(sep).join('/'));
  const distSet = new Set(allDistJs);
  const reverseDeps = new Map();
  const importPattern = /(?:from|import)\s*\(?['"](\.[^'"]+\.js)['"]\)?/g;
  for (const file of allDistJs) {
    let source = '';
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const dir = dirname(file);
    for (const match of source.matchAll(importPattern)) {
      const target = normalize(join(dir, match[1])).split(sep).join('/');
      if (!distSet.has(target)) continue;
      let dependents = reverseDeps.get(target);
      if (dependents === undefined) {
        dependents = new Set();
        reverseDeps.set(target, dependents);
      }
      dependents.add(file);
    }
  }
  const queue = [];
  const visited = new Set();
  for (const srcPath of changed) {
    if (srcPath.startsWith('src/') && /\.[cm]?[jt]sx?$/.test(srcPath) && !/\.d\.[cm]?ts$/.test(srcPath)) {
      const distPath = 'dist/' + srcPath.slice('src/'.length).replace(/\.[cm]?tsx?$/, '.js');
      if (!distSet.has(distPath)) {
        return inventory;
      }
      if (!visited.has(distPath)) {
        visited.add(distPath);
        queue.push(distPath);
      }
    } else if (srcPath.startsWith('skills/')) {
      for (const candidate of ['dist/skills-contract.test.js', 'dist/phase5-mutants.test.js']) {
        if (distSet.has(candidate) && !visited.has(candidate)) {
          visited.add(candidate);
          queue.push(candidate);
        }
      }
    } else {
      return inventory;
    }
  }
  while (queue.length > 0) {
    const current = queue.shift();
    const dependents = reverseDeps.get(current);
    if (dependents === undefined) continue;
    for (const dep of dependents) {
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }
  const inventorySet = new Set(inventory);
  return [...visited].filter((f) => inventorySet.has(f)).sort();
}

const selfPath = fileURLToPath(import.meta.url);

if (process.env.SVEGA_INTERNAL_REPORTER === '1') {
  throw new Error('run-tests.mjs is an executable script, not a reporter module');
}

function parseCliArgs(argv) {
  let changed = false;
  let base;
  let workers;
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--changed') {
      changed = true;
    } else if (arg === '--base') {
      base = argv[++i];
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length);
    } else if (arg === '--workers') {
      workers = Number(argv[++i]);
    } else if (arg.startsWith('--workers=')) {
      workers = Number(arg.slice('--workers='.length));
    } else if (!arg.startsWith('-')) {
      files.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { changed, base, workers, files };
}

function runWorkerShard(shard, reporterPath, shardFilterPath, compileCacheDir) {
  return new Promise((resolveShard) => {
    const shardStart = performance.now();
    const hasSubShards = Object.keys(shard.shardSpec).length > 0;
    const nodeArgs = [
      '--import',
      shardFilterPath,
      '--test',
      '--experimental-test-isolation=none',
      `--test-reporter=${reporterPath}`,
      ...shard.files,
    ];
    const child = spawn(
      process.execPath,
      nodeArgs,
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_TEST_CONTEXT: undefined,
          SVEGA_WORKER_COMPILE_CACHE: compileCacheDir,
          SVEGA_WORKER_ROOT: process.cwd(),
          SVEGA_WORKER_TARGETS: JSON.stringify(shard.files),
          ...(hasSubShards ? { SVEGA_SHARD_SPEC: JSON.stringify(shard.shardSpec) } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const chunks = [];
    const errChunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('close', (code, signal) => {
      resolveShard({
        code: code ?? 1,
        signal,
        wallMs: Math.round(performance.now() - shardStart),
        shard,
        stdout: Buffer.concat(chunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

function ensureShardFilterFile() {
  const cachePath = resolveTimingsCachePath();
  const dir = dirname(cachePath);
  mkdirSync(dir, { recursive: true });
  const filterPath = join(dir, 'lpt-shard-filter-v3.mjs');
  const source = [
    'import { AsyncLocalStorage } from "node:async_hooks";',
    'import * as childProcess from "node:child_process";',
    'import * as dgram from "node:dgram";',
    'import * as dns from "node:dns";',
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
    'const compileCacheDir = process.env.SVEGA_WORKER_COMPILE_CACHE;',
    'const workerRoot = process.env.SVEGA_WORKER_ROOT || process.cwd();',
    'const rawTargets = process.env.SVEGA_WORKER_TARGETS || "[]";',
    'const rawSpec = process.env.SVEGA_SHARD_SPEC || "{}";',
    'delete process.env.SVEGA_WORKER_COMPILE_CACHE;',
    'delete process.env.SVEGA_WORKER_ROOT;',
    'delete process.env.SVEGA_WORKER_TARGETS;',
    'delete process.env.SVEGA_SHARD_SPEC;',
    'if (compileCacheDir && typeof nodeModule.enableCompileCache === "function") {',
    '  try { nodeModule.enableCompileCache(compileCacheDir); } catch {}',
    '}',
    'const targetList = JSON.parse(rawTargets);',
    'const targetSet = new Set(targetList);',
    'const spec = JSON.parse(rawSpec);',
    'const unitStore = new AsyncLocalStorage();',
    'const effectsByUnit = new Map();',
    'const urlToRootUnit = new Map();',
    'let loadingUnit = undefined;',
    'globalThis.__svegaUnitStore = unitStore;',
    'globalThis.__svegaUnitEffects = effectsByUnit;',
    '',
    'function urlToRel(urlStr) {',
    '  if (!urlStr || !urlStr.startsWith("file://")) return undefined;',
    '  try {',
    '    const p = fileURLToPath(urlStr);',
    '    const rel = relative(workerRoot, p).replaceAll("\\\\", "/");',
    '    return rel.startsWith("..") ? undefined : rel;',
    '  } catch {',
    '    return undefined;',
    '  }',
    '}',
    '',
    'function ensureEntry(unit) {',
    '  let rec = effectsByUnit.get(unit);',
    '  if (!rec) {',
    '    rec = { spawnAttempts: 0, workerStarts: 0, realTimerRequests: 0, requestedDelayMs: 0, blockingWaits: 0, networkAttempts: 0, first: {} };',
    '    effectsByUnit.set(unit, rec);',
    '  }',
    '  return rec;',
    '}',
    'for (const t of targetList) ensureEntry(t);',
    '',
    'function resolveCurrentUnitAndCaller() {',
    '  const bound = unitStore.getStore();',
    '  const lines = (new Error().stack || "").split("\\n").slice(2);',
    '  let caller;',
    '  let stackUnit;',
    '  for (const raw of lines) {',
    '    const trimmed = raw.trim();',
    '    if (trimmed.includes("node:") || trimmed.includes("lpt-shard-filter-")) continue;',
    '    if (trimmed.includes("data:text/javascript,")) {',
    '      if (!stackUnit) {',
    '        const dm = /SVEGA_FILE%3A([^%*]+)%2A/.exec(trimmed) || /SVEGA_FILE:([^*]+)\\*/.exec(decodeURIComponent(trimmed));',
    '        if (dm && dm[1]) {',
    '          const dec = decodeURIComponent(dm[1]);',
    '          if (targetSet.has(dec)) stackUnit = dec;',
    '        }',
    '      }',
    '      continue;',
    '    }',
    '    const m = /(?:\\(|at\\s+)(file:\\/\\/[^):]+|\\/.*[^):]):(\\d+):(\\d+)/.exec(trimmed);',
    '    if (!m) continue;',
    '    let p = m[1];',
    '    let mapped;',
    '    if (p.startsWith("file://")) {',
    '      mapped = urlToRootUnit.get(p);',
    '      try { p = fileURLToPath(p); } catch {}',
    '    }',
    '    const rel = relative(workerRoot, p).replaceAll("\\\\", "/");',
    '    if (rel.startsWith("..")) continue;',
    '    if (!caller) caller = `${rel}:${m[2]}`;',
    '    if (!stackUnit) {',
    '      if (targetSet.has(rel)) stackUnit = rel;',
    '      else if (mapped && targetSet.has(mapped)) stackUnit = mapped;',
    '    }',
    '    if (bound && caller) break;',
    '  }',
    '  return { unit: bound || stackUnit || loadingUnit, caller };',
    '}',
    '',
    'function recordEffect(metric, amount, detail) {',
    '  if (!(amount > 0)) return;',
    '  const { unit, caller } = resolveCurrentUnitAndCaller();',
    '  if (!unit || !targetSet.has(unit)) return;',
    '  const rec = ensureEntry(unit);',
    '  rec[metric] = (rec[metric] || 0) + amount;',
    '  if (!rec.first[metric]) {',
    '    rec.first[metric] = caller ? `${detail} at ${caller}` : detail;',
    '  }',
    '}',
    '',
    'const customPromisify = promisify.custom;',
    'let inSpawn = false;',
    'const wrapSpawn = (orig, label) => {',
    '  const fn = function(...args) {',
    '    if (inSpawn) return orig.apply(this, args);',
    '    inSpawn = true;',
    '    try {',
    '      const cmd = typeof args[0] === "string" ? args[0] : label;',
    '      recordEffect("spawnAttempts", 1, `${label}:${String(cmd).slice(0, 48)}`);',
    '      return orig.apply(this, args);',
    '    } finally {',
    '      inSpawn = false;',
    '    }',
    '  };',
    '  if (orig && typeof orig[customPromisify] === "function") {',
    '    const origCustom = orig[customPromisify];',
    '    Object.defineProperty(fn, customPromisify, {',
    '      configurable: true,',
    '      value: function(...args) {',
    '        if (inSpawn) return origCustom.apply(this, args);',
    '        inSpawn = true;',
    '        try {',
    '          const cmd = typeof args[0] === "string" ? args[0] : label;',
    '          recordEffect("spawnAttempts", 1, `${label}:${String(cmd).slice(0, 48)}`);',
    '          return origCustom.apply(this, args);',
    '        } finally {',
    '          inSpawn = false;',
    '        }',
    '      },',
    '    });',
    '  }',
    '  return fn;',
    '};',
    'const cpMut = nodeModule.createRequire(import.meta.url)("node:child_process");',
    'cpMut.spawn = wrapSpawn(cpMut.spawn, "spawn");',
    'cpMut.spawnSync = wrapSpawn(cpMut.spawnSync, "spawnSync");',
    'cpMut.exec = wrapSpawn(cpMut.exec, "exec");',
    'cpMut.execSync = wrapSpawn(cpMut.execSync, "execSync");',
    'cpMut.execFile = wrapSpawn(cpMut.execFile, "execFile");',
    'cpMut.execFileSync = wrapSpawn(cpMut.execFileSync, "execFileSync");',
    'cpMut.fork = wrapSpawn(cpMut.fork, "fork");',
    '',
    'const wtMut = nodeModule.createRequire(import.meta.url)("node:worker_threads");',
    'const OrigWorker = wtMut.Worker;',
    'class BudgetedWorker extends OrigWorker {',
    '  constructor(filename, options) {',
    '    recordEffect("workerStarts", 1, `Worker:${String(filename).slice(0, 48)}`);',
    '    super(filename, options);',
    '  }',
    '}',
    'wtMut.Worker = BudgetedWorker;',
    '',
    'let inTimer = false;',
    'const chargeTimer = (label, rawDelay) => {',
    '  if (inTimer) return;',
    '  inTimer = true;',
    '  try {',
    '    const num = Number(rawDelay);',
    '    const delayMs = Number.isFinite(num) && num > 0 ? Math.ceil(num) : 0;',
    '    recordEffect("realTimerRequests", 1, `${label}(${delayMs}ms)`);',
    '    if (delayMs > 0) recordEffect("requestedDelayMs", delayMs, `${label}(${delayMs}ms)`);',
    '  } finally {',
    '    inTimer = false;',
    '  }',
    '};',
    'const tmMut = nodeModule.createRequire(import.meta.url)("node:timers");',
    'const origSetTimeout = globalThis.setTimeout;',
    'const origSetInterval = globalThis.setInterval;',
    'const wrappedSetTimeout = function(fn, delay, ...rest) {',
    '  chargeTimer("setTimeout", delay);',
    '  return origSetTimeout.call(this, fn, delay, ...rest);',
    '};',
    'Object.assign(wrappedSetTimeout, origSetTimeout);',
    'if (origSetTimeout && typeof origSetTimeout[customPromisify] === "function") {',
    '  const origCustomTimeout = origSetTimeout[customPromisify];',
    '  Object.defineProperty(wrappedSetTimeout, customPromisify, {',
    '    configurable: true,',
    '    value: function(delay, ...rest) {',
    '      chargeTimer("promisify(setTimeout)", delay);',
    '      return origCustomTimeout.call(this, delay, ...rest);',
    '    },',
    '  });',
    '}',
    'const wrappedSetInterval = function(fn, delay, ...rest) {',
    '  chargeTimer("setInterval", delay);',
    '  return origSetInterval.call(this, fn, delay, ...rest);',
    '};',
    'Object.assign(wrappedSetInterval, origSetInterval);',
    'globalThis.setTimeout = wrappedSetTimeout;',
    'globalThis.setInterval = wrappedSetInterval;',
    'tmMut.setTimeout = wrappedSetTimeout;',
    'tmMut.setInterval = wrappedSetInterval;',
    '',
    'const tmpMut = nodeModule.createRequire(import.meta.url)("node:timers/promises");',
    'const origPSetTimeout = tmpMut.setTimeout;',
    'const origPSetInterval = tmpMut.setInterval;',
    'tmpMut.setTimeout = function(delay, ...rest) {',
    '  chargeTimer("timers/promises.setTimeout", delay);',
    '  return origPSetTimeout.call(this, delay, ...rest);',
    '};',
    'tmpMut.setInterval = function(delay, ...rest) {',
    '  chargeTimer("timers/promises.setInterval", delay);',
    '  return origPSetInterval.call(this, delay, ...rest);',
    '};',
    'if (tmpMut.scheduler && typeof tmpMut.scheduler.wait === "function") {',
    '  const origWait = tmpMut.scheduler.wait.bind(tmpMut.scheduler);',
    '  tmpMut.scheduler.wait = function(delay, ...rest) {',
    '    chargeTimer("scheduler.wait", delay);',
    '    return origWait(delay, ...rest);',
    '  };',
    '}',
    '',
    'const origAtomicsWait = Atomics.wait;',
    'Atomics.wait = function(typedArray, index, value, timeout) {',
    '  const ms = timeout === undefined ? 1 : (Number.isFinite(Number(timeout)) && Number(timeout) > 0 ? Math.ceil(Number(timeout)) : 0);',
    '  recordEffect("blockingWaits", 1, `Atomics.wait(${timeout ?? "unbounded"})`);',
    '  if (ms > 0) recordEffect("requestedDelayMs", ms, `Atomics.wait(${ms}ms)`);',
    '  return origAtomicsWait.call(Atomics, typedArray, index, value, timeout);',
    '};',
    'if (typeof Atomics.waitAsync === "function") {',
    '  const origWaitAsync = Atomics.waitAsync;',
    '  Atomics.waitAsync = function(typedArray, index, value, timeout) {',
    '    const ms = timeout === undefined ? 1 : (Number.isFinite(Number(timeout)) && Number(timeout) > 0 ? Math.ceil(Number(timeout)) : 0);',
    '    recordEffect("blockingWaits", 1, `Atomics.waitAsync(${timeout ?? "unbounded"})`);',
    '    if (ms > 0) recordEffect("requestedDelayMs", ms, `Atomics.waitAsync(${ms}ms)`);',
    '    return origWaitAsync.call(Atomics, typedArray, index, value, timeout);',
    '  };',
    '}',
    '',
    'let inNet = false;',
    'const chargeNet = (label) => {',
    '  if (inNet) return;',
    '  inNet = true;',
    '  try { recordEffect("networkAttempts", 1, label); } finally { inNet = false; }',
    '};',
    'const netMut = nodeModule.createRequire(import.meta.url)("node:net");',
    'const origSocketConnect = netMut.Socket.prototype.connect;',
    'netMut.Socket.prototype.connect = function(...args) { chargeNet("net.Socket.connect"); return origSocketConnect.apply(this, args); };',
    'const httpMut = nodeModule.createRequire(import.meta.url)("node:http");',
    'const origHttpReq = httpMut.request;',
    'httpMut.request = function(...args) { chargeNet("http.request"); return origHttpReq.apply(this, args); };',
    'const httpsMut = nodeModule.createRequire(import.meta.url)("node:https");',
    'const origHttpsReq = httpsMut.request;',
    'httpsMut.request = function(...args) { chargeNet("https.request"); return origHttpsReq.apply(this, args); };',
    'const dnsMut = nodeModule.createRequire(import.meta.url)("node:dns");',
    'const origLookup = dnsMut.lookup;',
    'const wrappedLookup = function(...args) { chargeNet("dns.lookup"); return origLookup.apply(this, args); };',
    'if (origLookup && typeof origLookup[customPromisify] === "function") {',
    '  const origCustomLookup = origLookup[customPromisify];',
    '  Object.defineProperty(wrappedLookup, customPromisify, {',
    '    configurable: true,',
    '    value: function(...args) { chargeNet("dns.lookup"); return origCustomLookup.apply(this, args); },',
    '  });',
    '}',
    'dnsMut.lookup = wrappedLookup;',
    'const dgramMut = nodeModule.createRequire(import.meta.url)("node:dgram");',
    'const origDgramSend = dgramMut.Socket.prototype.send;',
    'dgramMut.Socket.prototype.send = function(...args) { chargeNet("dgram.send"); return origDgramSend.apply(this, args); };',
    'if (typeof globalThis.fetch === "function") {',
    '  const origFetch = globalThis.fetch;',
    '  globalThis.fetch = function(...args) {',
    '    chargeNet("fetch");',
    '    inTimer = true;',
    '    try { return origFetch.apply(this, args); } finally { inTimer = false; }',
    '  };',
    '}',
    'nodeModule.syncBuiltinESMExports();',
    'void childProcess; void dgram; void dns; void http; void https; void net; void timers; void timersPromises; void workerThreads;',
    '',
    'nodeModule.registerHooks({',
    '  resolve(specifier, context, nextResolve) {',
    '    const parentRel = urlToRel(context.parentURL);',
    '    const parentRoot = parentRel && targetSet.has(parentRel)',
    '      ? parentRel',
    '      : (context.parentURL ? urlToRootUnit.get(context.parentURL) : undefined);',
    '    if (specifier === "node:test" && context.parentURL && !context.parentURL.startsWith("data:") && parentRoot) {',
    '      const rel = parentRoot;',
    '      const shardEntry = Object.hasOwn(spec, rel) ? spec[rel] : undefined;',
    '      const hasShard = Boolean(shardEntry && parentRel === rel);',
    '      const mod = hasShard ? shardEntry[0] : 1;',
    '      const remSet = hasShard ? (Array.isArray(shardEntry[1]) ? shardEntry[1] : [shardEntry[1]]) : [0];',
    '      const tag = "/*SVEGA_FILE:" + encodeURIComponent(rel) + "*/";',
    '      const code = tag + [',
    '        \'import realTest, { describe as realDescribe, it as realIt, suite as realSuite, before as realBefore, after as realAfter, beforeEach as realBeforeEach, afterEach as realAfterEach, mock, snapshot, assert, run } from "node:test";\',',
    '        `const rel = ${JSON.stringify(rel)}, hasShard = ${JSON.stringify(hasShard)}, mod = ${mod}, remSet = new Set(${JSON.stringify(remSet)});`,',
    '        "const store = globalThis.__svegaUnitStore;",',
    '        "let idx = 0, depth = 0, active = 0;",',
    '        "function wrapFn(fn) {",',
    '        \'  if (typeof fn !== "function") return fn;\',',
    '        "  return function(...a) {",',
    '        "    return store.run(rel, () => {",',
    '        "      active++;",',
    '        "      let out;",',
    '        "      try { out = fn.apply(this, a); } catch (e) { active--; throw e; }",',
    '        \'      if (out && typeof out.then === "function") return out.finally(() => { active--; });\',',
    '        "      active--;",',
    '        "      return out;",',
    '        "    });",',
    '        "  };",',
    '        "}",',
    '        "function wrapHookFn(fn) {",',
    '        \'  if (typeof fn !== "function") return fn;\',',
    '        "  return function(...a) { return store.run(rel, () => fn.apply(this, a)); };",',
    '        "}",',
    '        "function wrapSuiteFn(fn) {",',
    '        \'  if (typeof fn !== "function") return fn;\',',
    '        "  return function(...a) { depth++; try { return store.run(rel, () => fn.apply(this, a)); } finally { depth--; } };",',
    '        "}",',
    '        "function wrapped(name, opts, fn) {",',
    '        "  if (hasShard && depth === 0 && active === 0) { const cur = idx++; if (!remSet.has(cur % mod)) return Promise.resolve(); }",',
    '        \'  if (typeof opts === "function") return realTest(name, wrapFn(opts));\',',
    '        "  return realTest(name, opts, wrapFn(fn));",',
    '        "}",',
    '        "function wrapSuiteCall(orig) {",',
    '        "  const s = function(name, opts, fn) {",',
    '        \'    if (typeof opts === "function") return orig(name, wrapSuiteFn(opts));\',',
    '        "    return orig(name, opts, wrapSuiteFn(fn));",',
    '        "  };",',
    '        "  Object.assign(s, orig);",',
    '        "  return s;",',
    '        "}",',
    '        "function wrapHookCall(orig) {",',
    '        "  return function(fn, opts) { return orig(wrapHookFn(fn), opts); };",',
    '        "}",',
    '        "const describe = wrapSuiteCall(realDescribe);",',
    '        "const suite = wrapSuiteCall(realSuite);",',
    '        "const before = wrapHookCall(realBefore);",',
    '        "const after = wrapHookCall(realAfter);",',
    '        "const beforeEach = wrapHookCall(realBeforeEach);",',
    '        "const afterEach = wrapHookCall(realAfterEach);",',
    '        "Object.assign(wrapped, realTest);",',
    '        "wrapped.it = wrapped; wrapped.describe = describe; wrapped.suite = suite;",',
    '        "wrapped.before = before; wrapped.after = after; wrapped.beforeEach = beforeEach; wrapped.afterEach = afterEach;",',
    '        \'if (typeof realTest.skip === "function") wrapped.skip = function(n, o, f) { if (hasShard && depth === 0 && active === 0) { const cur = idx++; if (!remSet.has(cur % mod)) return Promise.resolve(); } return realTest.skip(n, o, f); };\',',
    '        \'if (typeof realTest.todo === "function") wrapped.todo = function(n, o, f) { if (hasShard && depth === 0 && active === 0) { const cur = idx++; if (!remSet.has(cur % mod)) return Promise.resolve(); } return realTest.todo(n, o, f); };\',',
    '        "export default wrapped;",',
    '        "export { wrapped as test, wrapped as it, describe, suite, before, after, beforeEach, afterEach, mock, snapshot, assert, run };",',
    '      ].join("\\n");',
    '      return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };',
    '    }',
    '    const resolved = nextResolve(specifier, context);',
    '    if (resolved && resolved.url) {',
    '      const resRel = urlToRel(resolved.url);',
    '      if (resRel && targetSet.has(resRel)) {',
    '        urlToRootUnit.set(resolved.url, resRel);',
    '        loadingUnit = resRel;',
    '      } else if (parentRoot && !urlToRootUnit.has(resolved.url)) {',
    '        urlToRootUnit.set(resolved.url, parentRoot);',
    '      }',
    '    }',
    '    return resolved;',
    '  },',
    '});',
    '',
  ].join('\n');
  if (!existsSync(filterPath) || readFileSync(filterPath, 'utf8') !== source) {
    writeFileSync(filterPath, source);
  }
  return filterPath;
}

function ensureWorkerReporterFile() {
  const cachePath = resolveTimingsCachePath();
  const dir = dirname(cachePath);
  mkdirSync(dir, { recursive: true });
  const reporterPath = join(dir, 'lpt-worker-reporter-v5.mjs');
  const source = [
    'export default async function* reporter(source) {',
    '  const files = new Map();',
    '  const cases = new Map();',
    '  const failures = [];',
    '  let pass = 0, fail = 0;',
    '  for await (const event of source) {',
    '    if (event.type === "test:pass" || event.type === "test:fail") {',
    '      const d = event.data;',
    '      if (event.type === "test:fail") {',
    '        const msg = d.details?.error?.stack || d.details?.error?.message || String(d.details?.error ?? "failed");',
    '        failures.push({ file: d.file ?? "", line: d.line ?? 0, name: d.name, nesting: d.nesting, message: msg });',
    '      }',
    '      if (d.details?.type !== "suite" && d.file !== undefined && d.line !== undefined) {',
    '        cases.set(d.file, (cases.get(d.file) ?? 0) + 1);',
    '        if (event.type === "test:fail") fail++;',
    '        else if (!d.skip && !d.todo) pass++;',
    '      }',
    '      if (d.nesting === 0 && d.file) {',
    '        files.set(d.file, (files.get(d.file) ?? 0) + (d.details?.duration_ms ?? 0));',
    '      }',
    '    }',
    '  }',
    '  const cpu = process.cpuUsage();',
    '  const eff = globalThis.__svegaUnitEffects ? [...globalThis.__svegaUnitEffects.entries()] : [];',
    '  yield JSON.stringify({ pass, fail, cpuUserMs: Math.round(cpu.user / 1000), cpuSysMs: Math.round(cpu.system / 1000), files: [...files.entries()], cases: [...cases.entries()], effects: eff, failures }) + "\\n";',
    '}',
    '',
  ].join('\n');
  if (!existsSync(reporterPath) || readFileSync(reporterPath, 'utf8') !== source) {
    writeFileSync(reporterPath, source);
  }
  return reporterPath;
}

const startedAt = performance.now();
const opts = parseCliArgs(process.argv.slice(2));
const fullInventory = await discoverInventory();
const isFullRun = !opts.changed && opts.files.length === 0;

if (isFullRun && !fullInventory.includes(phase5File)) {
  process.stderr.write(`required test file is missing: ${phase5File}\n`);
  process.exit(1);
}

const targetFiles = opts.files.length > 0
  ? opts.files.map((f) => relative(process.cwd(), resolve(f)).split(sep).join('/'))
  : opts.changed
    ? await selectAffectedTests(fullInventory, opts.base)
    : fullInventory;

if (targetFiles.length === 0) {
  process.stdout.write('No affected test files to run.\n');
  process.exit(0);
}

const hostCores = availableParallelism();
const hostLoad = loadavg()[0] ?? 0;
const defaultWorkers = Math.max(4, Math.min(hostCores, 18));
const envWorkers = process.env.SVEGA_TEST_WORKERS ? Number(process.env.SVEGA_TEST_WORKERS) : undefined;
const explicitWorkers = Number.isInteger(opts.workers) && opts.workers > 0
  ? opts.workers
  : Number.isInteger(envWorkers) && envWorkers > 0
    ? envWorkers
    : undefined;
const workerCount = explicitWorkers ?? defaultWorkers;

const cachedTimings = loadCachedTimings();
const wantIsolatePhase5 = explicitWorkers === undefined
  && (hostCores < 8 || hostLoad > hostCores * 1.6)
  && targetFiles.includes(phase5File)
  && Math.min(workerCount, targetFiles.length) >= 4
  && countTopLevelTestsRaw(phase5File) === 7;
const shards = buildBalancedWorkerShards(targetFiles, workerCount, cachedTimings, wantIsolatePhase5);
const sleepShardCount = shards.filter((s) => s.isSleepShard === true).length;
const isolatePhase5First = wantIsolatePhase5 && shards.some((s) => s.isPhase5PackShard === true);
const cpuBudget = explicitWorkers !== undefined
  ? workerCount
  : hostCores >= 8 && hostLoad > hostCores * 1.8
    ? Math.max(4, Math.floor(hostCores / 2))
    : Math.max(4, hostCores);
const maxConcurrent = Math.min(cpuBudget + sleepShardCount, shards.length);
const concurrency = maxConcurrent;
const reporterPath = ensureWorkerReporterFile();
const shardFilterPath = ensureShardFilterFile();
const compileCacheDir = join(dirname(resolveTimingsCachePath()), 'v8-compile-cache');

async function executeShardsWithPool(allShards, limit) {
  if (allShards.length === 0) return [];
  const launch = (shard) => runWorkerShard(shard, reporterPath, shardFilterPath, compileCacheDir);
  if (allShards.length <= limit) {
    return Promise.all(allShards.map(launch));
  }
  const out = new Array(allShards.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < allShards.length) {
      const idx = cursor++;
      out[idx] = await launch(allShards[idx]);
    }
  }));
  return out;
}

let results;
if (isolatePhase5First) {
  const firstWave = shards.filter((s) => s.isPhase5PackShard === true || s.isSleepShard === true);
  const secondWave = shards.filter((s) => s.isPhase5PackShard !== true && s.isSleepShard !== true);
  const firstResults = await executeShardsWithPool(firstWave, firstWave.length);
  const secondResults = await executeShardsWithPool(secondWave, maxConcurrent);
  results = [...firstResults, ...secondResults];
} else {
  results = await executeShardsWithPool(shards, maxConcurrent);
}

if (isFullRun) {
  const afterInventory = await discoverInventory();
  if (!sameInventory(fullInventory, afterInventory)) {
    process.stderr.write('test inventory changed during the test suite\n');
    process.exit(1);
  }
}

let totalPass = 0;
let totalFail = 0;
let selfUserMs = 0;
let selfSysMs = 0;
const measured = new Map();
const observedCases = new Map();
const observedEffects = new Map();
const allFailures = [];
let hasWorkerError = false;

function normalizeReportedFile(rawFile) {
  if (!rawFile) return 'unknown';
  if (rawFile.startsWith('data:')) {
    const decoded = decodeURIComponent(rawFile);
    const match = /\/\*SVEGA_FILE:([^*]+)\*\//.exec(decoded);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  return relative(process.cwd(), rawFile).split(sep).join('/');
}

function mapDistToSourceUnit(distRel) {
  if (distRel.startsWith('dist/') && distRel.endsWith('.js')) {
    const candidate = 'src/' + distRel.slice('dist/'.length, -3) + '.ts';
    if (existsSync(candidate)) return candidate;
  }
  return distRel;
}

for (let i = 0; i < results.length; i++) {
  const res = results[i];
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  const summaryLine = lines.at(-1);
  let parsed;
  if (summaryLine && summaryLine.startsWith('{')) {
    try {
      parsed = JSON.parse(summaryLine);
    } catch {}
  }
  if (parsed) {
    totalPass += parsed.pass ?? 0;
    totalFail += parsed.fail ?? 0;
    selfUserMs += parsed.cpuUserMs ?? 0;
    selfSysMs += parsed.cpuSysMs ?? 0;
    for (const [absFile, ms] of parsed.files ?? []) {
      const rel = normalizeReportedFile(absFile);
      measured.set(rel, (measured.get(rel) ?? 0) + ms);
    }
    for (const [absFile, cnt] of parsed.cases ?? []) {
      const rel = normalizeReportedFile(absFile);
      observedCases.set(rel, (observedCases.get(rel) ?? 0) + cnt);
    }
    for (const [distRel, eff] of parsed.effects ?? []) {
      let agg = observedEffects.get(distRel);
      if (agg === undefined) {
        agg = { spawnAttempts: 0, workerStarts: 0, realTimerRequests: 0, requestedDelayMs: 0, blockingWaits: 0, networkAttempts: 0, first: {} };
        observedEffects.set(distRel, agg);
      }
      for (const k of ['spawnAttempts', 'workerStarts', 'realTimerRequests', 'requestedDelayMs', 'blockingWaits', 'networkAttempts']) {
        agg[k] += eff[k] ?? 0;
        if (!agg.first[k] && eff.first?.[k]) agg.first[k] = eff.first[k];
      }
    }
    for (const failure of parsed.failures ?? []) {
      if (failure.nesting === 0 || !(parsed.failures ?? []).some((f) => f.file === failure.file && f.nesting > failure.nesting)) {
        allFailures.push({ ...failure, normalizedFile: normalizeReportedFile(failure.file) });
      }
    }
  } else {
    hasWorkerError = true;
    process.stderr.write(`Worker shard ${i + 1} failed to report summary (code=${res.code}, signal=${res.signal}):\n${res.stdout}\n${res.stderr}\n`);
  }
  if (res.code !== 0 || res.signal !== null) {
    hasWorkerError = true;
    if (!parsed || (parsed.failures ?? []).length === 0) {
      process.stderr.write(`Worker shard ${i + 1} exited with code=${res.code} signal=${res.signal}:\n${res.stderr}\n`);
    }
  }
}

if (process.env.SVEGA_MEASURE_BUDGET_PATH) {
  const dump = {};
  for (const distRel of [...targetFiles].sort()) {
    const unitPath = mapDistToSourceUnit(distRel);
    const sourceBytes = existsSync(unitPath) ? readFileSync(unitPath).byteLength : 0;
    const cases = observedCases.get(distRel) ?? 0;
    const eff = observedEffects.get(distRel) ?? {
      spawnAttempts: 0, workerStarts: 0, realTimerRequests: 0, requestedDelayMs: 0, blockingWaits: 0, networkAttempts: 0, first: {},
    };
    dump[unitPath] = { cases, sourceBytes, ...eff };
  }
  mkdirSync(dirname(process.env.SVEGA_MEASURE_BUDGET_PATH), { recursive: true });
  writeFileSync(process.env.SVEGA_MEASURE_BUDGET_PATH, JSON.stringify(dump, null, 2) + '\n');
}

const budgetViolations = [];
const baselinePath = join(process.cwd(), 'scripts', 'test-budget-baseline.json');
if (existsSync(baselinePath) && !hasWorkerError && totalFail === 0) {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const defaultUnit = baseline.newUnitDefaults ?? {
    maxCases: 64,
    maxSourceBytes: 131072,
  };
  const legacyUnits = baseline.legacyUnits ?? {};
  const effectRules = [
    { metric: 'spawnAttempts', flag: 'spawn', hint: 'Call the in-process entrypoint or inject an in-memory command port instead of spawning child processes.' },
    { metric: 'workerStarts', flag: 'worker', hint: 'Run unit logic directly in-process instead of starting worker_threads.' },
    { metric: 'realTimerRequests', flag: 'timer', hint: 'Use t.mock.timers or deterministic promise coordination instead of real wall-clock timers.' },
    { metric: 'blockingWaits', flag: 'wait', hint: 'Replace Atomics.wait / blocking waits with deterministic in-memory synchronization.' },
    { metric: 'networkAttempts', flag: 'network', hint: 'Inject an in-memory transport fake instead of opening real network sockets.' },
  ];

  for (const distRel of targetFiles) {
    const unitPath = mapDistToSourceUnit(distRel);
    const sourceBytes = existsSync(unitPath) ? readFileSync(unitPath).byteLength : 0;
    const cases = observedCases.get(distRel) ?? 0;
    const eff = observedEffects.get(distRel) ?? {
      spawnAttempts: 0, workerStarts: 0, realTimerRequests: 0, requestedDelayMs: 0, blockingWaits: 0, networkAttempts: 0, first: {},
    };
    const legacy = Object.hasOwn(legacyUnits, unitPath) ? legacyUnits[unitPath] : undefined;
    const maxCases = legacy?.maxCases ?? defaultUnit.maxCases ?? 64;
    const maxSourceBytes = legacy?.maxSourceBytes ?? defaultUnit.maxSourceBytes ?? 131072;
    const allowedEffects = new Set(legacy?.allowedEffects ?? []);

    if (cases > maxCases) {
      budgetViolations.push({
        unitPath,
        rule: 'test-budget/cases',
        message: legacy
          ? `exceeded ratcheted legacy cases ceiling: observed ${cases}, allowed ${maxCases}`
          : `exceeded new-unit cases budget: observed ${cases}, allowed ${maxCases}`,
        hint: 'Split independent scenarios into focused pure unit test files or use parameterized table inputs.',
      });
    }
    if (sourceBytes > maxSourceBytes) {
      budgetViolations.push({
        unitPath,
        rule: 'test-budget/sourceBytes',
        message: legacy
          ? `exceeded ratcheted legacy sourceBytes ceiling: observed ${sourceBytes}, allowed ${maxSourceBytes}`
          : `exceeded new-unit sourceBytes budget: observed ${sourceBytes}, allowed ${maxSourceBytes}`,
        hint: 'Keep test units small and focused; avoid growing legacy integration test files.',
      });
    }
    for (const rule of effectRules) {
      const val = eff[rule.metric] ?? 0;
      if (val > 0 && !allowedEffects.has(rule.flag)) {
        const firstDetail = eff.first?.[rule.metric] ? ` (first: ${eff.first[rule.metric]})` : '';
        budgetViolations.push({
          unitPath,
          rule: `test-budget/${rule.metric}`,
          message: `${legacy ? 'introduced forbidden' : 'exceeded new-unit'} ${rule.metric} budget: observed ${val}, allowed 0${firstDetail}`,
          hint: rule.hint,
        });
      }
    }
  }
}

if (process.env.SVEGA_RESET_TEST_TIMINGS === '1' || hostLoad <= hostCores * 0.9) {
  saveCachedTimings(cachedTimings, measured);
}

for (const failure of allFailures) {
  const rel = failure.normalizedFile ?? (failure.file ? normalizeReportedFile(failure.file) : 'unknown');
  process.stderr.write(`\nFAIL ${rel}:${failure.line} — ${failure.name}\n${failure.message}\n`);
}

for (const v of budgetViolations) {
  process.stderr.write(`\nFAIL ${v.unitPath}:1 [${v.rule}] — ${v.message}\n  fix: ${v.hint}\n`);
}

if (process.env.SVEGA_TEST_PROFILE === '1') {
  process.stdout.write(`  workers self CPU: user=${(selfUserMs / 1000).toFixed(2)}s sys=${(selfSysMs / 1000).toFixed(2)}s total=${((selfUserMs + selfSysMs) / 1000).toFixed(2)}s\n`);
  const sorted = [...results].sort((a, b) => b.wallMs - a.wallMs);
  for (const r of sorted) {
    const specKeys = Object.entries(r.shard.shardSpec).map(([k, [m, rem]]) => `${k}[${Array.isArray(rem) ? rem.join('+') : rem}/${m}]`);
    process.stdout.write(`  worker ${String(r.wallMs).padStart(5)}ms (${r.shard.files.length} files): ${[...specKeys, ...r.shard.files.slice(0, 3)].slice(0, 4).join(', ')}\n`);
  }
}

const elapsedSec = ((performance.now() - startedAt) / 1000).toFixed(2);
process.stdout.write(`Test Run: ${targetFiles.length} files (${concurrency} workers, ${shards.length} shards) in ${elapsedSec}s\n`);
process.stdout.write(`Tests: ${totalPass} passed, ${totalFail} failed, ${totalPass + totalFail} total\n`);

if (totalFail > 0 || hasWorkerError || budgetViolations.length > 0) {
  process.exitCode = 1;
}
