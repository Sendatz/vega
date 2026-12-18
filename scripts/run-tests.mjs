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
  'dist/cli.test.js': 18500,
  'dist/runners/test-evidence.test.js': 6000,
  'dist/phase5-mutants.test.js': 14000,
  'dist/cli-task-observation-pool.test.js': 11500,
  'dist/ci-approval-consumer.test.js': 11000,
  'dist/cli-verify-features.test.js': 9800,
  'dist/runners/candidate.test.js': 9500,
  'dist/cli-landing-base.test.js': 9200,
  'dist/runners/autonomous-loop.test.js': 9000,
  'dist/inverted-pyramid.test.js': 8600,
  'dist/cli-risk-landing.test.js': 7500,
  'dist/cli-landing-carry.test.js': 7400,
  'dist/cli-task-missing-trunk.test.js': 7000,
  'dist/work-cli.test.js': 7000,
  'dist/cli-mission-schedule.test.js': 6600,
  'dist/cli-policy-legacy.test.js': 6600,
  'dist/runners/mission-scope.test.js': 6200,
  'dist/runners/candidate-checkout.test.js': 6000,
  'dist/cli-scope-trigger.test.js': 5700,
  'dist/runners/verified-candidate-before.test.js': 5700,
  'dist/cli-economics.test.js': 5500,
  'dist/runners/feature-driver-lifetime.test.js': 5400,
  'dist/runners/post-merge-recheck.test.js': 5100,
  'dist/runners/feature-driver-authorization.test.js': 5000,
  'dist/core/git-worktrees.test.js': 4900,
  'dist/runners/local-commit.test.js': 4300,
  'dist/cli-next-required-ci.test.js': 4200,
  'dist/adapters/adapters.test.js': 4100,
  'dist/runners/generic-entry-evidence.test.js': 4000,
  'dist/runners/feature-driver-baseline-proof.test.js': 4000,
  'dist/cli-repeat-review.test.js': 3900,
  'dist/runners/feature-checkout.test.js': 3900,
  'dist/core/verdict-landing.test.js': 3700,
  'dist/runners/landed-candidate.test.js': 3600,
  'dist/cli-task-exception-approval.test.js': 3600,
  'dist/core/evolve.test.js': 3500,
  'dist/runners/feature-step.test.js': 3500,
  'dist/cli-economics-task-identity.test.js': 3500,
  'dist/capability-contract.test.js': 3400,
  'dist/core/doctor-runtime.test.js': 3400,
  'dist/cli-causes.test.js': 3200,
  'dist/cli-watch-post-merge.test.js': 3200,
  'dist/core/verdict-ledger-suppression.test.js': 3100,
  'dist/runners/code-runners.test.js': 3000,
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

function buildBalancedWorkerShards(files, workerCount, cached) {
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
    } else if (file === ciApprovalFile && totalBins >= 8) {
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
    } else if (file === obsPoolFile && totalBins >= 8) {
      sleepShards.push({
        files: [obsPoolFile],
        shardSpec: {},
        isSleepShard: true,
      });
    } else {
      poolFiles.push({ file, fixedSpec: undefined, weight: estimateWeightMs(file, cached) });
    }
  }
  const binCount = Math.max(1, totalBins - dedicatedCpuShards.length);
  const items = [];
  for (const entry of poolFiles) {
    const { file, fixedSpec, weight } = entry;
    if (fixedSpec !== undefined) {
      items.push({ file, weight, spec: fixedSpec });
      continue;
    }
    let parts = 1;
    if (binCount >= 8 && weight >= 8500) {
      const cap = file === 'dist/cli.test.js' ? 4 : file === 'dist/cli-mission-schedule.test.js' ? 3 : 2;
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
    if (srcPath.startsWith('src/') && /\.[cm]?[jt]sx?$/.test(srcPath)) {
      const distPath = 'dist/' + srcPath.slice('src/'.length).replace(/\.[cm]?tsx?$/, '.js');
      if (distSet.has(distPath) && !visited.has(distPath)) {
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
  const selected = [...visited].filter((f) => inventorySet.has(f)).sort();
  return selected.length > 0 ? selected : inventory;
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

function runWorkerShard(shard, reporterPath, shardFilterPath, compileCacheDir, lowerPriority = false) {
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
          ...(hasSubShards ? { SVEGA_SHARD_SPEC: JSON.stringify(shard.shardSpec) } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (lowerPriority && typeof child.pid === 'number') {
      try {
        setPriority(child.pid, 4);
      } catch {}
    }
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
  const filterPath = join(dir, 'lpt-shard-filter-v2.mjs');
  const source = [
    'import * as nodeModule from "node:module";',
    'const compileCacheDir = process.env.SVEGA_WORKER_COMPILE_CACHE;',
    'delete process.env.SVEGA_WORKER_COMPILE_CACHE;',
    'if (compileCacheDir && typeof nodeModule.enableCompileCache === "function") {',
    '  try { nodeModule.enableCompileCache(compileCacheDir); } catch {}',
    '}',
    'const rawSpec = process.env.SVEGA_SHARD_SPEC || "{}";',
    'delete process.env.SVEGA_SHARD_SPEC;',
    'const spec = JSON.parse(rawSpec);',
    'const entries = Object.entries(spec);',
    'if (entries.length > 0) {',
    '  nodeModule.registerHooks({',
    '    resolve(specifier, context, nextResolve) {',
    '      if (specifier === "node:test" && context.parentURL && !context.parentURL.startsWith("data:")) {',
    '        const hit = entries.find(([rel]) => context.parentURL.endsWith("/" + rel));',
    '        if (hit) {',
    '          const [rel, [mod, rem]] = hit;',
    '          const tag = "/*SVEGA_FILE:" + encodeURIComponent(rel) + "*/";',
    '          const remSet = Array.isArray(rem) ? rem : [rem];',
    '          const code = tag + [',
    '            \'import realTest, { describe, it, suite, before, after, beforeEach, afterEach, mock, snapshot, assert, run } from "node:test";\',',
    '            "let idx = 0, depth = 0, active = 0;",',
    '            `const mod = ${mod}, remSet = new Set(${JSON.stringify(remSet)});`,',
    '            \'function wrapFn(fn) { if (typeof fn !== "function") return fn; return async function(...a) { active++; try { return await fn.apply(this, a); } finally { active--; } }; }\',',
    '            \'function wrapped(name, opts, fn) { if (depth === 0 && active === 0) { const cur = idx++; if (!remSet.has(cur % mod)) return Promise.resolve(); } if (typeof opts === "function") return realTest(name, wrapFn(opts)); return realTest(name, opts, wrapFn(fn)); }\',',
    '            "Object.assign(wrapped, realTest);",',
    '            "export default wrapped;",',
    '            "export { wrapped as test, wrapped as it, describe, suite, before, after, beforeEach, afterEach, mock, snapshot, assert, run };",',
    '          ].join("\\n");',
    '          return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };',
    '        }',
    '      }',
    '      return nextResolve(specifier, context);',
    '    },',
    '  });',
    '}',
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
  const reporterPath = join(dir, 'lpt-worker-reporter-v3.mjs');
  const source = [
    'export default async function* reporter(source) {',
    '  const files = new Map();',
    '  const failures = [];',
    '  let pass = 0, fail = 0;',
    '  for await (const event of source) {',
    '    if (event.type === "test:pass" || event.type === "test:fail") {',
    '      const d = event.data;',
    '      if (event.type === "test:fail") {',
    '        const msg = d.details?.error?.stack || d.details?.error?.message || String(d.details?.error ?? "failed");',
    '        failures.push({ file: d.file ?? "", line: d.line ?? 0, name: d.name, nesting: d.nesting, message: msg });',
    '      }',
    '      if (d.details?.type !== "suite") {',
    '        if (event.type === "test:pass") pass++; else fail++;',
    '      }',
    '      if (d.nesting === 0 && d.file) {',
    '        files.set(d.file, (files.get(d.file) ?? 0) + (d.details?.duration_ms ?? 0));',
    '      }',
    '    }',
    '  }',
    '  const cpu = process.cpuUsage();',
    '  yield JSON.stringify({ pass, fail, cpuUserMs: Math.round(cpu.user / 1000), cpuSysMs: Math.round(cpu.system / 1000), files: [...files.entries()], failures }) + "\\n";',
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
const shards = buildBalancedWorkerShards(targetFiles, workerCount, cachedTimings);
const sleepShardCount = shards.filter((s) => s.isSleepShard === true).length;
const isolatePhase5First = explicitWorkers === undefined && (hostCores < 8 || hostLoad > hostCores * 0.7)
  && shards.some((s) => s.isPhase5PackShard === true);
const cpuBudget = explicitWorkers !== undefined
  ? workerCount
  : hostCores >= 8 && hostLoad > hostCores * 1.1
    ? Math.max(4, Math.floor(hostCores / 2))
    : Math.max(4, hostCores);
const maxConcurrent = Math.min(cpuBudget + sleepShardCount, shards.length);
const concurrency = maxConcurrent;
const reporterPath = ensureWorkerReporterFile();
const shardFilterPath = ensureShardFilterFile();
const compileCacheDir = join(dirname(resolveTimingsCachePath()), 'v8-compile-cache');

const hasPhase5PackShard = !isolatePhase5First && hostLoad <= 6
  && shards.some((s) => s.isPhase5PackShard === true);

async function executeShardsWithPool(allShards, limit) {
  if (allShards.length === 0) return [];
  const launch = (shard) => runWorkerShard(
    shard,
    reporterPath,
    shardFilterPath,
    compileCacheDir,
    hasPhase5PackShard && shard.isPhase5PackShard !== true,
  );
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
const measuredMaxShard = new Map();
const allFailures = [];
let hasWorkerError = false;
let hasBudgetError = false;

function normalizeReportedFile(rawFile) {
  if (!rawFile) return 'unknown';
  if (rawFile.startsWith('data:')) {
    const decoded = decodeURIComponent(rawFile);
    const match = /\/\*SVEGA_FILE:([^*]+)\*\//.exec(decoded);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  return relative(process.cwd(), rawFile).split(sep).join('/');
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
      measuredMaxShard.set(rel, Math.max(measuredMaxShard.get(rel) ?? 0, ms));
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

if (hostLoad <= hostCores * 0.7) {
  saveCachedTimings(cachedTimings, measured);
}

const explicitBudget = process.env.SVEGA_NEW_TEST_BUDGET_MS !== undefined && process.env.SVEGA_NEW_TEST_BUDGET_MS !== '';
const skipHostedDarwinWallBudget = !explicitBudget && Boolean(process.env.CI) && process.platform === 'darwin';
if (process.env.SVEGA_DISABLE_TEST_BUDGET !== '1' && !skipHostedDarwinWallBudget) {
  const newBudgetMs = Number(explicitBudget ? process.env.SVEGA_NEW_TEST_BUDGET_MS : '5000');
  const endLoad = loadavg()[0] ?? hostLoad;
  const peakLoad = Math.max(hostLoad, endLoad);
  const loadScale = explicitBudget
    ? 1
    : (process.env.CI || hostCores <= 4)
      ? 4
      : Math.max(1, Math.ceil(peakLoad / Math.max(1, hostCores * 0.4)));
  for (const [rel, ms] of measuredMaxShard) {
    const baseLimitMs = typeof seedWeightsMs[rel] === 'number'
      ? Math.max(10000, Math.round(seedWeightsMs[rel] * 2.5))
      : newBudgetMs;
    const limitMs = Math.round(baseLimitMs * loadScale);
    if (Number.isFinite(limitMs) && limitMs > 0 && ms > limitMs) {
      hasBudgetError = true;
      process.stderr.write(`\nBUDGET EXCEEDED ${rel}: ${Math.round(ms)}ms > ${limitMs}ms (split test file or use runCliInProcess / initCommittedGitRepo / shared symlinkSync shims)\n`);
    }
  }
}

for (const failure of allFailures) {
  const rel = failure.normalizedFile ?? (failure.file ? normalizeReportedFile(failure.file) : 'unknown');
  process.stderr.write(`\nFAIL ${rel}:${failure.line} — ${failure.name}\n${failure.message}\n`);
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

if (totalFail > 0 || hasWorkerError || hasBudgetError) {
  process.exitCode = 1;
}
