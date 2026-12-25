import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { glob, stat } from 'node:fs/promises';
import { constants, homedir, availableParallelism, loadavg, setPriority } from 'node:os';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BASELINE_UNIT_METRICS, effectiveUnitMetricCeiling, parseTestBudgetBaseline,
} from '../dist/core/test-budget-baseline.js';
import { computeTestModuleFootprints } from '../dist/core/test-module-footprint.js';
import { buildSharedObserverRuntimeSource } from '../dist/runners/test-budget-preload-source.js';
import { createGlobalStateGuard } from '../dist/runners/test-global-state.js';
import {
  gitPaths, inexactTests, isSameProject, missingTests, phase5File, unpairedTests,
} from './test-inventory.mjs';
import { refuseProjectCache, runWithCache, workerTempEnv } from './test-run-cache.mjs';

const unsplitFiles = new Set([
  phase5File,
  'dist/check-tests.test.js',
  'dist/cli-economics.test.js',
  'dist/cli-mission-native.test.js',
  'dist/cli-verify-features.test.js',
  'dist/cli-task-observation-pool.test.js',
  'dist/cli-landing-base.test.js',
  'dist/cli-landing-carry.test.js',
  'dist/runners/code-runners.test.js',
  'dist/runners/repro-spec-targets.test.js',
  'dist/runners/repro-tap-targets.test.js',
  'dist/runners/test-evidence.test.js',
  'dist/runners/node-reports.test.js',
  'dist/runners/fold-spec-loads.test.js',
  'dist/runners/step-launch.test.js',
]);

const seedWeightsMs = {
  'dist/phase5-mutants.test.js': 12500,
  'dist/runners/test-evidence.test.js': 4200,
  'dist/cli.test.js': 1050,
  'dist/runners/feature-step.test.js': 2500,
  'dist/runners/feature-driver-lifetime.test.js': 1400,
  'dist/run-tests.test.js': 1900,
  'dist/runners/fold-spec-loads.test.js': 1800,
  'dist/self-gate.test.js': 600,
  'dist/cli-mission-schedule.test.js': 980,
  'dist/adapters/adapters.test.js': 1400,
  'dist/inverted-pyramid.test.js': 800,
  'dist/runners/code-runners.test.js': 500,
  'dist/cli-economics.test.js': 850,
  'dist/runners/feature-driver-baseline-proof.test.js': 1120,
  'dist/runners/feature-driver-isolation.test.js': 1120,
  'dist/runners/node-reports.test.js': 1100,
  'dist/runners/feature-driver-authorization.test.js': 350,
  'dist/ci-approval-consumer.test.js': 180,
  'dist/runners/feature-driver-artifacts.test.js': 980,
  'dist/runners/local-commit.test.js': 740,
  'dist/capability-contract.test.js': 200,
  'dist/runners/test-budget-node.test.js': 920,
  'dist/runners/autonomous-loop.test.js': 600,
  'dist/runners/formal-concurrency.test.js': 900,
  'dist/runners/feature-driver-observations.test.js': 900,
  'dist/core/doctor-runtime.test.js': 880,
  'dist/runners/feature-driver-service.test.js': 860,
  'dist/runners/feature-service.test.js': 790,
  'dist/runners/post-merge-recheck.test.js': 770,
  'dist/ci-approval-required-workflow.test.js': 320,
  'dist/runners/possible-split-loads.test.js': 720,
  'dist/runners/verified-candidate-before.test.js': 690,
  'dist/cli-verify-features.test.js': 450,
  'dist/runners/feature-driver-scope.test.js': 660,
  'dist/cli-gate-admission.test.js': 500,
  'dist/runners/test-budget-candidate.test.js': 580,
  'dist/runners/candidate-checkout.test.js': 550,
  'dist/runners/candidate.test.js': 540,
  'dist/work-cli.test.js': 530,
  'dist/runners/direct-node-launch.test.js': 300,
  'dist/runners/repro-execution-pure.test.js': 510,
  'dist/cli-admission-parity.test.js': 500,
  'dist/cli-admission-freshness.test.js': 490,
  'dist/cli-risk-landing.test.js': 450,
  'dist/runners/generic-entry-evidence.test.js': 450,
  'dist/check-tests.test.js': 420,
  'dist/cli-test-gate-claim.test.js': 410,
  'dist/runners/repro-tap-targets.test.js': 380,
  'dist/cli-mission-native.test.js': 360,
  'dist/runners/repro-spec-targets.test.js': 360,
  'dist/core/repro-node-mode.test.js': 300,
};

const win32PosixOnlyCases = {
  'dist/check-tests.test.js': ['runs the exact root and nested test inventory with Phase 5 alone first'],
  'dist/ci-approval-required-workflow.test.js': ['workflow outputs for reviewed config'],
  'dist/cli-risk-landing-pure-6.test.js': ['check-merge accepts a tracked filename that is a single space'],
  'dist/runners/direct-node-launch.test.js': ['runs the selected normal or isolated literal Node pair directly',
    'preserves preview and execution behavior for trimmed, filtered, overridden and missing inputs',
    'keeps untrusted and dry-run commands from launching and reports direct Node failures',
    'executes symlinked pair members through the existing shell behavior'],
  'dist/runners/feature-driver-artifacts.test.js': ['artifact globs support ranges, negation, and anchored directories without following links',
    'required artifacts must survive teardown unchanged', 'teardown alone cannot satisfy a required artifact glob'],
  'dist/runners/feature-driver-authorization.test.js': ['blocks missing or malformed expectations and accepts a trusted template fallback',
    'a baseline needs the evaluated checkout, trust, a named scenario and a distinct before observation',
    'foreground start commands that only mention or disable daemonization still run'],
  'dist/runners/feature-driver-baseline-proof.test.js': ['the baseline runs the same selection on the base commit and the change runs on head',
    'the approved failure on base is a reproduction and the same scenario passes on head',
    'a healthy service with diagnostics, artifacts, and teardown still reproduces',
    'a passing, mismatched, or unobserved baseline is not a reproduction', 'an auxiliary failure voids an otherwise matching reproduction'],
  'dist/runners/feature-driver-isolation.test.js': ['a successful CLI exercise fails the report when it writes to the checkout',
    'a step that fails to launch is reported once and leaves no service or tree behind',
    'drivers see only the evaluated commit, in a disposable tree outside the caller worktree'],
  'dist/runners/feature-driver-lifetime.test.js': ['a hung exercise is bounded and its process group is killed',
    'a failed teardown still stops the foreground service and its descendant',
    'a rejected teardown launch still stops the foreground service and its descendant', 'a process that left the group cannot keep a step open',
    'a timely exit stays successful while another process holds the output'],
  'dist/runners/feature-driver-observations.test.js': ['numbers that cannot be compared exactly never match',
    'observed bytes that are not UTF-8 never match a genuine replacement character',
    'missing or malformed observations and exercise errors fail the feature and report', 'only the exercise step can produce the observation',
    'a baseline needs exactly comparable expected, before, and observed numbers', 'no subprocess sees either oracle in either operation',
    'no subprocess receives a signing key from a trusted template in either operation'],
  'dist/runners/feature-driver-service.test.js': ['failed teardown fails the feature and still reaps the service',
    'a service that never becomes ready fails diagnosis and is torn down', 'an early service failure overrides a matching exercise',
    'teardown preserves service exit codes and distinguishes a runner stop from an early signal',
    'a service failure during a successful teardown voids the reproduction',
    'a crash signal during a successful teardown fails both operations', 'a termination signal requested by teardown keeps the result',
    'exit 143 is accepted only during successful teardown of a live service on change',
    'a service that kills itself before teardown voids the reproduction',
    'a service that exits zero before shutdown fails even with a declared teardown'],
  'dist/runners/feature-service.test.js': ['a failed probe skips the exercise and preserves teardown and early exit failures',
    'keeps the last successful probe and stops the foreground service after teardown',
    'an exercise exception still runs teardown and waits for service shutdown',
    'keeps the exercise result when teardown exceeds the bounded timeout',
    'a teardown exception preserves the value and still stops the service',
    'classifies a service exiting with 143 during successful teardown for baseline',
    'classifies a service exiting with 143 during successful teardown for change'],
  'dist/runners/feature-step.test.js': ['a successful step reports both outputs, hashes of the raw bytes, and only the given environment',
    'a failing step keeps its exit code and a bounded tail while hashing all output',
    'a working directory below a file is an immutable completed launch failure', 'an asynchronous launch failure has the same immutable shape',
    'a stop after the limit passed but before the timer ran stays a timeout',
    'only explicitly supplied variables reach the step, without parent coverage or input changes',
    'a step that outlives its limit is killed and reported as timed out',
    'a stop requested first stays a runner stop when the limit passes before the exit is delivered',
    'a limit reached first stays a timeout when a stop arrives before the exit is delivered',
    'stopping an active service is reported as a runner stop and stays stable after close',
    'a repeated stop between exit and close keeps the runner stop'],
  'dist/runners/fold-spec-loads.test.js': ['does not let separate multiline loads explain each other',
    'does not combine incoming labels across the preceding summary into test proof',
    'does not clear nested multiline file evidence when many proof spans are present',
    'a script suffix inside a real Node spec file name does not hide a genuine test',
    'short repeated summaries in a file name do not prove tests and do not hide independent tests',
    'a full summary inside an unused short file name does not prove the selected multiline file ran tests'],
  'dist/runners/generic-entry-evidence.test.js': ['keeps the whitespace in a Node entry name before resolving it'],
  'dist/runners/local-commit.test.js': ['invokes no transport in a sha1 partial clone when Git ignores GIT_NO_LAZY_FETCH',
    'detects the sha1 lazy fetch that would happen without both suppressions',
    'invokes no transport in a sha256 partial clone when Git ignores GIT_NO_LAZY_FETCH',
    'detects the sha256 lazy fetch that would happen without both suppressions'],
  'dist/runners/node-reports.test.js': ['real Node output proves no execution for empty files, including a name that holds ANSI codes',
    'real Node output proves no execution for a file name split by a line feed'],
  'dist/runners/post-merge-recheck.test.js': ['runs both names of a rename on the local merge and leaves the dirty caller intact',
    'one rename cannot prove two PR files or cover an unmapped previous name',
    'reports regressions alongside missing proof and never launches untrusted features or drivers',
    'a shallow parent, a SHA-256 prefix and an internal cache all fail before policy or cache creation'],
  'dist/runners/repro-tap-targets.test.js': ['rejects assertion targets whose escaped TAP names collide with extensionless files'],
  'dist/runners/step-launch.test.js': ['passes only the own explicit variables with default coverage input',
    'passes only the own explicit variables with undefined coverage input', 'passes only the own explicit variables with frozen coverage input',
    'keeps an explicit coverage directory', 'leaves out a label inherited from Object.prototype',
    'starts the step as its own process group leader', 'returns a synchronous launch failure',
    'reports a launch that could not open output streams as a failure'],
  'dist/runners/test-evidence.test.js': ['does not count the first line of a Node 22 spec file load name split by a line feed',
    'counts a multiline Node 22 spec file load once when its first line looks like a finished test',
    'reads no count or point from inside a split Node 22 spec file load name',
    'does not take a numeric count inside a split Node 22 spec file load name as a report total',
    'keeps the longest Node 22 spec file load name when a shorter file matches its start',
    'finds every split Node 22 spec file load before trying longer names',
    'does not count an empty Node 22 spec file load whose name holds ANSI codes',
    'does not count an empty Node 22 spec file load whose name starts with a line feed',
    'does not count an empty Node 22 spec file load whose name holds carriage returns',
    'keeps a split Node 22 spec file load apart from an adjacent nested suite and its closing lines',
    'does not count Node 22 spec file loads left unresolved by the crossing probe limit',
    'counts a Node 22 spec test that probed labels leave no room to be a split file load',
    'does not rule out a Node 22 spec file load whose name the output normalization changed',
    'does not count an empty Node TAP file load whose name holds ANSI codes'],
  'dist/runners/verified-candidate-before.test.js': ['O3 writes nothing into a cache directory replaced during observation',
    'G4e reuses a receipt for an equal spelling and never for a number that only rounds to it'],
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
    return Math.max(15, Math.min(600, Math.round(bytes / 80)));
  } catch {
    return 40;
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

function splitPhase5Items(file, totalWeight) {
  try {
    const source = readFileSync(file, 'utf8');
    if (hasLifecycleOrSuiteImports(source)) return undefined;
    const matches = [...source.matchAll(/^\s*test\s*\(\s*(?:(['"`])((?:\\.|(?!\1).)*)\1)?/gm)];
    const n = matches.length;
    if (n < 2) return undefined;
    let packIdx = matches.findIndex((m) => (m[2] ?? '').includes('npm pack'));
    if (packIdx < 0) packIdx = n - 1;
    const otherIndices = [];
    for (let idx = 0; idx < n; idx++) {
      if (idx !== packIdx) otherIndices.push(idx);
    }
    const packWeight = Math.max(9800, Math.round(totalWeight * 0.82));
    const restWeight = Math.max(1500, totalWeight - packWeight);
    return [
      { file, weight: packWeight, spec: [n, [packIdx]] },
      { file, weight: restWeight, spec: [n, otherIndices] },
    ];
  } catch {
    return undefined;
  }
}

function buildBalancedWorkerShards(files, workerCount, cached) {
  const workerCap = Math.max(1, workerCount);
  const items = [];
  for (const file of files) {
    const weight = estimateWeightMs(file, cached);
    if (file === phase5File && workerCap >= 2) {
      const split = splitPhase5Items(file, weight);
      if (split !== undefined) {
        items.push(...split);
        continue;
      }
    }
    let parts = 1;
    if (workerCap >= 4 && weight >= 3000) {
      const cap = workerCap >= 8 && file === 'dist/cli.test.js' ? 4 : 2;
      const maxParts = Math.min(countShardeableTopLevelTests(file), cap, workerCap);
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
  const binCount = Math.max(1, Math.min(workerCap, items.length));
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
  return bins.filter((b) => b.files.length > 0).map((b) => ({ files: b.files, shardSpec: b.shardSpec }));
}

function gitChangedFiles(explicitBase) {
  const run = (args) => gitPaths(args, (gitArgs) => (
    execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  ));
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

function tryGitChangedFiles(explicitBase) {
  try {
    return gitChangedFiles(explicitBase);
  } catch {
    return undefined;
  }
}

async function selectAffectedTests(inventory, changed) {
  if (changed === undefined) return inventory;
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
  const escapedInImports = /[^ -~]|["\\]/;
  const queue = [];
  const visited = new Set();
  for (const srcPath of changed) {
    if (srcPath.startsWith('src/') && /\.[cm]?[jt]sx?$/.test(srcPath) && !/\.d\.[cm]?ts$/.test(srcPath)) {
      const distPath = 'dist/' + srcPath.slice('src/'.length).replace(/\.[cm]?tsx?$/, '.js');
      if (!distSet.has(distPath) || escapedInImports.test(distPath)) {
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

const SUMMARY_GRACE_MS = 2_000;

function completedSummary(output) {
  const line = output.slice(0, output.lastIndexOf('\n')).split('\n').at(-1);
  if (!line?.startsWith('{"pass":')) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function runWorkerShard(shard, reporterPath, shardFilterPath, cacheDir, track) {
  return new Promise((resolveShard) => {
    const shardStart = performance.now();
    const hasSubShards = Object.keys(shard.shardSpec).length > 0;
    const nodeArgs = [
      '--import',
      pathToFileURL(shardFilterPath).href,
      '--test',
      '--experimental-test-isolation=none',
      '--test-timeout=120000',
      '--test-force-exit',
      `--test-reporter=${pathToFileURL(reporterPath).href}`,
      ...shard.files,
    ];
    const child = spawn(
      process.execPath,
      nodeArgs,
      {
        cwd: process.cwd(),
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
          GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
          NODE_TEST_CONTEXT: undefined,
          NODE_COMPILE_CACHE: undefined,
          ...workerTempEnv(cacheDir),
          SVEGA_CACHE_DIR: cacheDir,
          SVEGA_WORKER_COMPILE_CACHE: join(cacheDir, 'v8-compile-cache'),
          SVEGA_WORKER_ROOT: process.cwd(),
          SVEGA_WORKER_TARGETS: JSON.stringify(shard.files),
          ...(hasSubShards ? { SVEGA_SHARD_SPEC: JSON.stringify(shard.shardSpec) } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const chunks = [];
    const errChunks = [];
    let cleanup;
    let cleanedUpCode;
    const settle = (code, signal) => {
      clearTimeout(cleanup);
      resolveShard({
        code: cleanedUpCode ?? code ?? 1,
        signal: cleanedUpCode === undefined ? signal : null,
        wallMs: Math.round(performance.now() - shardStart),
        shard,
        stdout: Buffer.concat(chunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    };
    track(child);
    child.on('error', (error) => {
      errChunks.push(Buffer.from(`${error.message}\n`));
      if (child.pid === undefined) settle(1, null);
    });
    child.stdout?.on('data', (chunk) => {
      chunks.push(chunk);
      if (cleanup !== undefined || !chunk.includes('\n')) return;
      const summary = completedSummary(Buffer.concat(chunks).toString('utf8'));
      if (summary === undefined) return;
      cleanup = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          cleanedUpCode = summary.fail > 0 ? 1 : 0;
          child.kill('SIGKILL');
        }
        child.stdout.destroy();
        child.stderr.destroy();
      }, SUMMARY_GRACE_MS).unref();
    });
    child.stderr?.on('data', (chunk) => errChunks.push(chunk));
    child.on('close', settle);
  });
}

function ensureShardFilterFile() {
  const cachePath = resolveTimingsCachePath();
  const dir = dirname(cachePath);
  mkdirSync(dir, { recursive: true });
  const filterPath = join(dir, 'lpt-shard-filter-v8.mjs');
  const source = [
    'import { AsyncLocalStorage } from "node:async_hooks";',
    'import * as childProcess from "node:child_process";',
    'import * as dgram from "node:dgram";',
    'import * as dns from "node:dns";',
    'import * as fs from "node:fs";',
    'import * as fsp from "node:fs/promises";',
    'import * as http from "node:http";',
    'import * as https from "node:https";',
    'import * as nodeModule from "node:module";',
    'import * as net from "node:net";',
    'import { relative, resolve } from "node:path";',
    'import * as timers from "node:timers";',
    'import * as timersPromises from "node:timers/promises";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    'import { promisify } from "node:util";',
    'import * as workerThreads from "node:worker_threads";',
    '',
    buildSharedObserverRuntimeSource(),
    '',
    'const compileCacheDir = process.env.SVEGA_WORKER_COMPILE_CACHE;',
    'const workerRoot = process.env.SVEGA_WORKER_ROOT || process.cwd();',
    'const rawTargets = process.env.SVEGA_WORKER_TARGETS || "[]";',
    'const rawSpec = process.env.SVEGA_SHARD_SPEC || "{}";',
    'delete process.env.SVEGA_WORKER_COMPILE_CACHE;',
    'delete process.env.SVEGA_WORKER_ROOT;',
    'delete process.env.SVEGA_WORKER_TARGETS;',
    'delete process.env.SVEGA_SHARD_SPEC;',
    createGlobalStateGuard.toString(),
    'const globalState = createGlobalStateGuard(process);',
    'if (compileCacheDir && typeof nodeModule.enableCompileCache === "function") {',
    '  try { nodeModule.enableCompileCache(compileCacheDir); } catch {}',
    '}',
    'const targetList = JSON.parse(rawTargets);',
    'const targetSet = new Set(targetList);',
    'const spec = JSON.parse(rawSpec);',
    `const posixOnlyCases = process.platform === "win32" ? ${JSON.stringify(win32PosixOnlyCases)} : {};`,
    'const unitStore = new AsyncLocalStorage();',
    'const effectsByUnit = new Map();',
    'const urlToRootUnit = new Map();',
    'const urlToExclusiveUnit = new Map();',
    'let loadingUnit = undefined;',
    'let evaluatingUnit = undefined;',
    'globalThis.__svegaGlobalState = globalState;',
    'globalThis.__svegaOwningUnit = (fallback) => unitStore.getStore() || evaluatingUnit || fallback;',
    'globalThis.__svegaUnitStore = unitStore;',
    'globalThis.__svegaUnitEffects = effectsByUnit;',
    'globalThis.__svegaClearLoadingUnit = () => { loadingUnit = undefined; };',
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
    '    rec = { spawnAttempts: 0, workerStarts: 0, realTimerRequests: 0, requestedDelayMs: 0, blockingWaits: 0, networkAttempts: 0, fsOps: 0, fixtureBytes: 0, first: {} };',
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
    '    const m = stackFramePattern.exec(trimmed);',
    '    if (!m) continue;',
    '    let p = m[1];',
    '    let mapped;',
    '    if (p.startsWith("file://")) {',
    '      mapped = urlToExclusiveUnit.get(p);',
    '      try { p = fileURLToPath(p); } catch {}',
    '    }',
    '    const rel = relative(workerRoot, p).replaceAll("\\\\", "/");',
    '    if (outsideRootPattern.test(rel)) continue;',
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
    'for (const owner of [Object, Reflect]) {',
    '  const define = owner.defineProperty;',
    '  owner.defineProperty = function defineProperty(target, prop, descriptor) {',
    '    if (target === process && prop === "platform") {',
    '      const { unit, caller } = resolveCurrentUnitAndCaller();',
    '      globalState.notePlatformWrite(unit, caller);',
    '    }',
    '    return define(target, prop, descriptor);',
    '  };',
    '}',
    'const reqBuiltin = nodeModule.createRequire(import.meta.url);',
    'const fsMut = reqBuiltin("node:fs");',
    'const fspMut = reqBuiltin("node:fs/promises");',
    'const rawStatSync = fsMut.statSync;',
    'installFsObserver({',
    '  fsMut,',
    '  fspMut,',
    '  rawStatSync,',
    '  preloadMarker: "lpt-shard-filter-",',
    '  rootDir: workerRoot,',
    '  onFsCharge(metric, amount, detail, caller) {',
    '    if (!(amount > 0)) return;',
    '    let unit = unitStore.getStore();',
    '    if (!unit) {',
    '      if (targetSet.has(caller.relPath)) {',
    '        unit = caller.relPath;',
    '      } else {',
    '        unit = resolveCurrentUnitAndCaller().unit;',
    '      }',
    '    }',
    '    if (!unit || !targetSet.has(unit)) return;',
    '    const rec = ensureEntry(unit);',
    '    rec[metric] = (rec[metric] || 0) + amount;',
    '    if (!rec.first[metric]) {',
    '      rec.first[metric] = `${detail} at ${caller.callerLocation}`;',
    '    }',
    '  },',
    '});',
    '',
    'let inSpawn = false;',
    'const wrapSpawn = (orig, label) => cloneBuiltinCallable(',
    '  orig,',
    '  label,',
    '  function(target, args) {',
    '    if (inSpawn) return Reflect.apply(target, this, args);',
    '    inSpawn = true;',
    '    try {',
    '      const cmd = typeof args[0] === "string" ? args[0] : label;',
    '      recordEffect("spawnAttempts", 1, `${label}:${String(cmd).slice(0, 48)}`);',
    '      return Reflect.apply(target, this, args);',
    '    } finally {',
    '      inSpawn = false;',
    '    }',
    '  },',
    '  (origCustom) => function(...cArgs) {',
    '    if (inSpawn) return Reflect.apply(origCustom, this, cArgs);',
    '    inSpawn = true;',
    '    try {',
    '      const cmd = typeof cArgs[0] === "string" ? cArgs[0] : label;',
    '      recordEffect("spawnAttempts", 1, `${label}:${String(cmd).slice(0, 48)}`);',
    '      return Reflect.apply(origCustom, this, cArgs);',
    '    } finally {',
    '      inSpawn = false;',
    '    }',
    '  },',
    ');',
    'const cpMut = reqBuiltin("node:child_process");',
    'cpMut.spawn = wrapSpawn(cpMut.spawn, "spawn");',
    'cpMut.spawnSync = wrapSpawn(cpMut.spawnSync, "spawnSync");',
    'cpMut.exec = wrapSpawn(cpMut.exec, "exec");',
    'cpMut.execSync = wrapSpawn(cpMut.execSync, "execSync");',
    'cpMut.execFile = wrapSpawn(cpMut.execFile, "execFile");',
    'cpMut.execFileSync = wrapSpawn(cpMut.execFileSync, "execFileSync");',
    'cpMut.fork = wrapSpawn(cpMut.fork, "fork");',
    '',
    'const wtMut = reqBuiltin("node:worker_threads");',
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
    'const tmMut = reqBuiltin("node:timers");',
    'const wrappedSetTimeout = cloneBuiltinCallable(',
    '  globalThis.setTimeout,',
    '  "setTimeout",',
    '  function(target, args) { chargeTimer("setTimeout", args[1]); return Reflect.apply(target, this, args); },',
    '  (origCustom) => function(...cArgs) { chargeTimer("promisify(setTimeout)", cArgs[0]); return Reflect.apply(origCustom, this, cArgs); },',
    ');',
    'const wrappedSetInterval = cloneBuiltinCallable(',
    '  globalThis.setInterval,',
    '  "setInterval",',
    '  function(target, args) { chargeTimer("setInterval", args[1]); return Reflect.apply(target, this, args); },',
    ');',
    'globalThis.setTimeout = wrappedSetTimeout;',
    'globalThis.setInterval = wrappedSetInterval;',
    'tmMut.setTimeout = wrappedSetTimeout;',
    'tmMut.setInterval = wrappedSetInterval;',
    '',
    'const tmpMut = reqBuiltin("node:timers/promises");',
    'tmpMut.setTimeout = cloneBuiltinCallable(tmpMut.setTimeout, "setTimeout", function(target, args) {',
    '  chargeTimer("timers/promises.setTimeout", args[0]);',
    '  return Reflect.apply(target, this, args);',
    '});',
    'tmpMut.setInterval = cloneBuiltinCallable(tmpMut.setInterval, "setInterval", function(target, args) {',
    '  chargeTimer("timers/promises.setInterval", args[0]);',
    '  return Reflect.apply(target, this, args);',
    '});',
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
    'const netMut = reqBuiltin("node:net");',
    'const origSocketConnect = netMut.Socket.prototype.connect;',
    'netMut.Socket.prototype.connect = function(...args) { chargeNet("net.Socket.connect"); return origSocketConnect.apply(this, args); };',
    'const httpMut = reqBuiltin("node:http");',
    'httpMut.request = cloneBuiltinCallable(httpMut.request, "request", function(target, args) { chargeNet("http.request"); return Reflect.apply(target, this, args); });',
    'const httpsMut = reqBuiltin("node:https");',
    'httpsMut.request = cloneBuiltinCallable(httpsMut.request, "request", function(target, args) { chargeNet("https.request"); return Reflect.apply(target, this, args); });',
    'const dnsMut = reqBuiltin("node:dns");',
    'dnsMut.lookup = cloneBuiltinCallable(',
    '  dnsMut.lookup,',
    '  "lookup",',
    '  function(target, args) { chargeNet("dns.lookup"); return Reflect.apply(target, this, args); },',
    '  (origCustom) => function(...cArgs) { chargeNet("dns.lookup"); return Reflect.apply(origCustom, this, cArgs); },',
    ');',
    'const dgramMut = reqBuiltin("node:dgram");',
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
    'void childProcess; void dgram; void dns; void fs; void fsp; void http; void https; void net; void timers; void timersPromises; void workerThreads;',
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
    '      const skipped = Object.hasOwn(posixOnlyCases, rel) ? posixOnlyCases[rel] : [];',
    '      const tag = "/*SVEGA_FILE:" + encodeURIComponent(rel) + "*/";',
    '      const code = tag + [',
    '        \'import realTest, { describe as realDescribe, it as realIt, suite as realSuite, before as realBefore, after as realAfter, beforeEach as realBeforeEach, afterEach as realAfterEach, mock, snapshot, assert, run } from "node:test";\',',
    '        `const rel = ${JSON.stringify(rel)}, hasShard = ${JSON.stringify(hasShard)}, mod = ${mod}, remSet = new Set(${JSON.stringify(remSet)});`,',
    '        "const store = globalThis.__svegaUnitStore;",',
    '        "const clearLoading = globalThis.__svegaClearLoadingUnit, globalState = globalThis.__svegaGlobalState, owningUnit = globalThis.__svegaOwningUnit;",',
    '        "let idx = 0, depth = 0, active = 0;",',
    '        `const posixOnly = new Set(${JSON.stringify(skipped)});`,',
    '        "function wrapCtx(ctx) {",',
    '        \'  if (!ctx || typeof ctx !== "object" || ctx.__svegaBound) return;\',',
    '        \'  try { Object.defineProperty(ctx, "__svegaBound", { value: true }); } catch { return; }\',',
    '        \'  for (const k of ["after", "before", "beforeEach", "afterEach"]) {\',',
    '        \'    if (typeof ctx[k] === "function") {\',',
    '        "      const orig = ctx[k].bind(ctx);",',
    '        \'      ctx[k] = (cb, opts) => orig(typeof cb === "function" ? (...ca) => store.run(rel, () => cb(...ca)) : cb, opts);\',',
    '        "    }",',
    '        "  }",',
    '        \'  if (typeof ctx.test === "function") {\',',
    '        "    const origT = ctx.test.bind(ctx);",',
    '        \'    ctx.test = (n, o, f) => typeof o === "function" ? origT(n, wrapFn(o)) : origT(n, o, wrapFn(f));\',',
    '        "  }",',
    '        "}",',
    '        "function wrapFn(fn) {",',
    '        \'  if (typeof fn !== "function") return fn;\',',
    '        "  const owner = owningUnit(rel);",',
    '        "  return function(...a) {",',
    '        "    clearLoading?.(); globalState.enter(owner);",',
    '        "    wrapCtx(a[0]);",',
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
    '        "function wrapHookFn(fn, runsInsideTests) {",',
    '        \'  if (typeof fn !== "function") return fn;\',',
    '        "  const owner = owningUnit(rel), everyUnit = runsInsideTests && depth === 0;",',
    '        "  return function(...a) { clearLoading?.(); if (!everyUnit) globalState.enter(owner); wrapCtx(a[0]); return store.run(rel, () => fn.apply(this, a)); };",',
    '        "}",',
    '        "function wrapSuiteFn(fn) {",',
    '        \'  if (typeof fn !== "function") return fn;\',',
    '        "  return function(...a) { depth++; try { return store.run(rel, () => fn.apply(this, a)); } finally { depth--; } };",',
    '        "}",',
    '        "function wrapped(name, opts, fn) {",',
    '        "  if (hasShard && depth === 0 && active === 0) { const cur = idx++; if (!remSet.has(cur % mod)) return Promise.resolve(); }",',
    '        "  if (posixOnly.has(name)) return realTest.skip(name, opts, fn);",',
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
    '        "function wrapHookCall(orig, runsInsideTests = false) {",',
    '        "  return function(fn, opts) { return orig(wrapHookFn(fn, runsInsideTests), opts); };",',
    '        "}",',
    '        "const describe = wrapSuiteCall(realDescribe);",',
    '        "const suite = wrapSuiteCall(realSuite);",',
    '        "const before = wrapHookCall(realBefore);",',
    '        "const after = wrapHookCall(realAfter);",',
    '        "const beforeEach = wrapHookCall(realBeforeEach, true);",',
    '        "const afterEach = wrapHookCall(realAfterEach, true);",',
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
    '        urlToExclusiveUnit.set(resolved.url, resRel);',
    '        loadingUnit = resRel;',
    '        if (!parentRoot && !unitStore.getStore()) globalState.enter(evaluatingUnit = resRel);',
    '      } else if (parentRoot) {',
    '        if (!urlToRootUnit.has(resolved.url)) {',
    '          urlToRootUnit.set(resolved.url, parentRoot);',
    '        }',
    '        if (resRel && resRel.includes(".test.")) {',
    '          const prev = urlToExclusiveUnit.get(resolved.url);',
    '          if (prev === undefined) urlToExclusiveUnit.set(resolved.url, parentRoot);',
    '          else if (prev !== parentRoot) urlToExclusiveUnit.set(resolved.url, null);',
    '        }',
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
  const reporterPath = join(dir, 'lpt-worker-reporter-v7.mjs');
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
    '        const err = d.details?.error;',
    '        const base = err?.stack || err?.message || String(err ?? "failed");',
    '        const cause = err?.cause ? "\\nCaused by: " + (err.cause?.stack || err.cause?.message || String(err.cause)) : "";',
    '        const msg = base + cause;',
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
    '  globalThis.__svegaGlobalState?.settle();',
    '  const cpu = process.cpuUsage();',
    '  const eff = globalThis.__svegaUnitEffects ? [...globalThis.__svegaUnitEffects.entries()] : [];',
    '  yield JSON.stringify({ pass, fail, cpuUserMs: Math.round(cpu.user / 1000), cpuSysMs: Math.round(cpu.system / 1000), files: [...files.entries()], cases: [...cases.entries()], effects: eff, leaks: globalThis.__svegaGlobalState?.leaks ?? [], failures }) + "\\n";',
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

const explicitFiles = opts.files.map((f) => relative(process.cwd(), resolve(f)).split(sep).join('/'));
const changedFiles = opts.changed && explicitFiles.length === 0 ? tryGitChangedFiles(opts.base) : undefined;
const targetFiles = explicitFiles.length > 0
  ? explicitFiles
  : opts.changed
    ? await selectAffectedTests(fullInventory, changedFiles)
    : fullInventory;

const inexact = await inexactTests(targetFiles, process.cwd());
if (inexact.length > 0) {
  process.stderr.write(`cannot select exact test file: ${inexact.join(', ')}\nNode would run a different set of files for these paths. Use paths without glob characters or a node_modules folder.\n`);
  process.exit(1);
}
const missing = await missingTests(
  { explicit: explicitFiles, changed: changedFiles ?? [], inventory: fullInventory },
  process.cwd(),
);
if (missing.length > 0) {
  process.stderr.write(`required test file is missing: ${missing.join(', ')}\nRun "npm run build" to compile the tests first.\n`);
  process.exit(1);
}

async function findUnpairedTests() {
  if (!await isSameProject(dirname(dirname(selfPath)), process.cwd())) return { missing: [], extra: [] };
  return unpairedTests(fullInventory, process.cwd());
}

if (isFullRun) {
  const unpaired = await findUnpairedTests().catch((error) => {
    process.stderr.write(`cannot compare src with dist: ${error.message}\nCheck that this path is readable, then run the tests again.\n`);
    process.exit(1);
  });
  if (unpaired.extra.length > 0) {
    process.stderr.write(`compiled test file has no source: ${unpaired.extra.join(', ')}\nDelete these files from dist.\n`);
  }
  if (unpaired.missing.length > 0) {
    process.stderr.write(`test file is not compiled: ${unpaired.missing.join(', ')}\nRun "npm run build" to compile the tests.\n`);
  }
  if (unpaired.extra.length > 0 || unpaired.missing.length > 0) process.exit(1);
}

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
const cpuBudget = explicitWorkers !== undefined
  ? workerCount
  : hostCores >= 8 && hostLoad > hostCores * 1.8
    ? Math.max(4, Math.floor(hostCores / 2))
    : Math.max(4, hostCores);
const maxConcurrent = Math.min(cpuBudget, shards.length);
const concurrency = maxConcurrent;
const cacheRoot = dirname(resolveTimingsCachePath());
refuseProjectCache(cacheRoot, process.cwd());
const reporterPath = ensureWorkerReporterFile();
const shardFilterPath = ensureShardFilterFile();

const { results, interrupted, failures: runFailures } = await runWithCache({
  cacheRoot,
  projectRoot: process.cwd(),
  items: shards,
  limit: maxConcurrent,
  start: (shard, cacheDir, track) => runWorkerShard(shard, reporterPath, shardFilterPath, cacheDir, track),
});
for (const failure of runFailures) process.stderr.write(`${failure.message}\n`);
if (interrupted !== undefined) {
  process.stderr.write(`Interrupted by ${interrupted}\n`);
  process.exit(128 + constants.signals[interrupted]);
}
if (results.includes(undefined)) process.exit(1);
if (runFailures.length > 0) process.exitCode = 1;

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
const globalStateLeaks = new Map();
let hasWorkerError = false;

function normalizeReportedFile(rawFile) {
  if (!rawFile) return 'unknown';
  if (rawFile.startsWith('data:')) {
    const decoded = decodeURIComponent(rawFile);
    const match = /\/\*SVEGA_FILE:([^*]+)\*\//.exec(decoded);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  const file = rawFile.startsWith('file://') ? fileURLToPath(rawFile) : rawFile;
  return relative(process.cwd(), file).split(sep).join('/');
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
        agg = {
          spawnAttempts: 0,
          workerStarts: 0,
          realTimerRequests: 0,
          requestedDelayMs: 0,
          blockingWaits: 0,
          networkAttempts: 0,
          fsOps: 0,
          fixtureBytes: 0,
          first: {},
        };
        observedEffects.set(distRel, agg);
      }
      for (const k of ['spawnAttempts', 'workerStarts', 'realTimerRequests', 'requestedDelayMs', 'blockingWaits', 'networkAttempts', 'fsOps', 'fixtureBytes']) {
        agg[k] += eff[k] ?? 0;
        if (!agg.first[k] && eff.first?.[k]) agg.first[k] = eff.first[k];
      }
    }
    for (const { unit, detail } of parsed.leaks ?? []) {
      globalStateLeaks.set(unit, (globalStateLeaks.get(unit) ?? new Set()).add(detail));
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

const primaryBaselinePath = join(process.cwd(), 'scripts', 'test-budget-baseline.json');
const rootBaselinePath = join(process.cwd(), '.svega-test-budget.json');
const baselinePath = existsSync(primaryBaselinePath)
  ? primaryBaselinePath
  : (existsSync(rootBaselinePath) ? rootBaselinePath : undefined);

const needFootprints = Boolean(process.env.SVEGA_MEASURE_BUDGET_PATH) || baselinePath !== undefined;
const moduleFootprints = needFootprints
  ? computeTestModuleFootprints({
      worktreeRoot: process.cwd(),
      units: targetFiles.map((distRel) => ({ unitPath: mapDistToSourceUnit(distRel), runnablePath: distRel })),
    })
  : new Map();

if (process.env.SVEGA_MEASURE_BUDGET_PATH) {
  const dump = {};
  for (const distRel of [...targetFiles].sort()) {
    const unitPath = mapDistToSourceUnit(distRel);
    const sourceBytes = existsSync(unitPath) ? readFileSync(unitPath).byteLength : 0;
    const cases = observedCases.get(distRel) ?? 0;
    const moduleBytes = moduleFootprints.get(unitPath)?.moduleBytes ?? 0;
    const eff = observedEffects.get(distRel) ?? {
      spawnAttempts: 0,
      workerStarts: 0,
      realTimerRequests: 0,
      requestedDelayMs: 0,
      blockingWaits: 0,
      networkAttempts: 0,
      fsOps: 0,
      fixtureBytes: 0,
      first: {},
    };
    dump[unitPath] = { cases, sourceBytes, moduleBytes, ...eff };
  }
  mkdirSync(dirname(process.env.SVEGA_MEASURE_BUDGET_PATH), { recursive: true });
  writeFileSync(process.env.SVEGA_MEASURE_BUDGET_PATH, JSON.stringify(dump, null, 2) + '\n');
}

const metricHints = {
  cases: 'Split independent scenarios into focused pure unit test files or use parameterized table inputs.',
  sourceBytes: 'Keep test units small and focused; avoid growing legacy integration test files.',
  moduleBytes: 'Import narrow leaf/core modules instead of pulling heavyweight compiler or CLI bundles into unit tests.',
  fsOps: 'Use small in-memory fixtures or shared read-only templates instead of high-churn filesystem loops.',
  fixtureBytes: 'Keep fixture reads and writes compact instead of writing multi-megabyte temporary payloads.',
  spawnAttempts: 'Call the in-process entrypoint or inject an in-memory command port instead of spawning child processes.',
  workerStarts: 'Run unit logic directly in-process instead of starting worker_threads.',
  realTimerRequests: 'Use t.mock.timers or deterministic promise coordination instead of real wall-clock timers.',
  requestedDelayMs: 'Use t.mock.timers or virtual clocks instead of real wall-clock timer delays.',
  blockingWaits: 'Replace Atomics.wait / blocking waits with deterministic in-memory synchronization.',
  networkAttempts: 'Inject an in-memory transport fake instead of opening real network sockets.',
};

const budgetViolations = [];
if (baselinePath !== undefined && !hasWorkerError && totalFail === 0) {
  if (existsSync(primaryBaselinePath) && existsSync(rootBaselinePath)) {
    budgetViolations.push({
      unitPath: '.svega-test-budget.json',
      rule: 'test-budget/baseline-schema',
      message: 'ambiguous test-budget baseline: both .svega-test-budget.json and scripts/test-budget-baseline.json exist',
      hint: 'Keep a single canonical test-budget baseline file per repository.',
    });
  } else {
    const parsedBaseline = parseTestBudgetBaseline(readFileSync(baselinePath, 'utf8'));
    if (!parsedBaseline.ok) {
      for (const err of parsedBaseline.errors) {
        budgetViolations.push({
          unitPath: relative(process.cwd(), baselinePath).split(sep).join('/'),
          rule: 'test-budget/baseline-schema',
          message: err,
          hint: 'Fix the test-budget baseline schema without loosening ratcheted ceilings.',
        });
      }
    } else {
      const normalizedBaseline = parsedBaseline.baseline;
      for (const distRel of targetFiles) {
        const unitPath = mapDistToSourceUnit(distRel);
        const sourceBytes = existsSync(unitPath) ? readFileSync(unitPath).byteLength : 0;
        const cases = observedCases.get(distRel) ?? 0;
        const footprint = moduleFootprints.get(unitPath);
        const eff = observedEffects.get(distRel) ?? {
          spawnAttempts: 0,
          workerStarts: 0,
          realTimerRequests: 0,
          requestedDelayMs: 0,
          blockingWaits: 0,
          networkAttempts: 0,
          fsOps: 0,
          fixtureBytes: 0,
          first: {},
        };
        const isLegacy = Object.hasOwn(normalizedBaseline.legacyUnits, unitPath);
        const observedMap = {
          cases,
          sourceBytes,
          moduleBytes: footprint?.moduleBytes ?? 0,
          fsOps: eff.fsOps ?? 0,
          fixtureBytes: eff.fixtureBytes ?? 0,
          spawnAttempts: eff.spawnAttempts ?? 0,
          workerStarts: eff.workerStarts ?? 0,
          realTimerRequests: eff.realTimerRequests ?? 0,
          requestedDelayMs: eff.requestedDelayMs ?? 0,
          blockingWaits: eff.blockingWaits ?? 0,
          networkAttempts: eff.networkAttempts ?? 0,
        };

        for (const metric of BASELINE_UNIT_METRICS) {
          const cap = effectiveUnitMetricCeiling(normalizedBaseline, unitPath, metric);
          if (cap === 'unbounded') continue;
          if (metric === 'moduleBytes' && footprint && footprint.unresolvedSpecifiers.length > 0) {
            budgetViolations.push({
              unitPath,
              rule: 'test-budget/moduleBytes',
              message: `unresolved literal module specifiers prevent deterministic moduleBytes certification: ${footprint.unresolvedSpecifiers.slice(0, 3).join(', ')}`,
              hint: metricHints.moduleBytes,
            });
            continue;
          }
          const val = observedMap[metric] ?? 0;
          if (val > cap) {
            const firstDetail = eff.first?.[metric] ? ` (first: ${eff.first[metric]})` : '';
            budgetViolations.push({
              unitPath,
              rule: `test-budget/${metric}`,
              message: isLegacy
                ? (cap === 0
                    ? `introduced forbidden ${metric} budget: observed ${val}, allowed 0${firstDetail}`
                    : `exceeded ratcheted legacy ${metric} ceiling: observed ${val}, allowed ${cap}${firstDetail}`)
                : `exceeded new-unit ${metric} budget: observed ${val}, allowed ${cap}${firstDetail}`,
              hint: metricHints[metric] ?? 'Stay within the deterministic unit test budget.',
            });
          }
        }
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

for (const [unit, details] of [...globalStateLeaks].sort(([a], [b]) => a.localeCompare(b))) {
  process.stderr.write(`\nFAIL ${mapDistToSourceUnit(unit)}:1 [test-hygiene/global-state] — ${[...details].join('; ')}\n  fix: Pass per-call env or platform values, or restore the original in t.after() or a describe-level after().\n`);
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

if (totalFail > 0 || hasWorkerError || budgetViolations.length > 0 || globalStateLeaks.size > 0) {
  process.exitCode = 1;
}
