import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const srcRoot = join(repoRoot, 'src');

const suppressionComment = /\beslint-disable\b|@ts-(?:ignore|expect-error|nocheck)\b/;

async function collectSourceFiles(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts'))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

async function collectTestFiles(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

function resolveRelativeTsDep(fromRel, spec, knownTsPaths) {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
  const fromDir = join(repoRoot, fromRel, '..');
  const rawAbs = resolve(fromDir, spec);
  const rawRel = relative(repoRoot, rawAbs).replaceAll('\\', '/');
  if (knownTsPaths.has(rawRel)) return rawRel;
  if (rawRel.endsWith('.js')) {
    const tsCand = `${rawRel.slice(0, -3)}.ts`;
    if (knownTsPaths.has(tsCand)) return tsCand;
  }
  const withTs = `${rawRel}.ts`;
  if (knownTsPaths.has(withTs)) return withTs;
  const indexTs = `${rawRel}/index.ts`;
  if (knownTsPaths.has(indexTs)) return indexTs;
  return undefined;
}

async function auditTestLayerRules(sourceEntries) {
  const testAbsFiles = await collectTestFiles(srcRoot);
  if (testAbsFiles.length === 0) return [];
  const testEntries = await Promise.all(
    testAbsFiles.map(async (abs) => [relative(repoRoot, abs).replaceAll('\\', '/'), await readFile(abs, 'utf8')]),
  );
  const allEntries = [
    ...sourceEntries.map(([rel, text]) => [rel.replaceAll('\\', '/'), text]),
    ...testEntries,
  ];
  const knownTsPaths = new Set(allEntries.map(([rel]) => rel));
  const graph = new Map();
  const findings = [];
  const fixHint = 'Respect layer order: src/types.ts <- src/core/* <- src/runners/* & src/adapters/* <- src/cli.ts.';

  for (const [rel, text] of allEntries) {
    const pre = ts.preProcessFile(text, true, true);
    const deps = [];
    const seen = new Set();
    for (const ref of pre.importedFiles) {
      const target = resolveRelativeTsDep(rel, ref.fileName.trim(), knownTsPaths);
      if (target !== undefined && !seen.has(target)) {
        seen.add(target);
        deps.push(target);
      }
    }
    graph.set(rel, deps);
    if (rel.endsWith('.test.ts') && rel !== 'src/cli.test.ts' && seen.has('src/cli.ts')) {
      findings.push({
        file: rel,
        line: 1,
        rule: 'depcruise/no-cli-imports',
        message: `${rel} -> src/cli.ts violates layer rule no-cli-imports.`,
        fixHint,
      });
    }
  }

  const color = new Map();
  const stack = [];
  const reportedCycles = new Set();
  function dfs(node) {
    color.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      const state = color.get(dep) ?? 0;
      if (state === 0) {
        dfs(dep);
      } else if (state === 1) {
        const idx = stack.lastIndexOf(dep);
        const cycle = idx >= 0 ? stack.slice(idx) : [node, dep];
        if (cycle.some((p) => p.endsWith('.test.ts'))) {
          const key = [...cycle].sort().join('->');
          if (!reportedCycles.has(key)) {
            reportedCycles.add(key);
            findings.push({
              file: dep,
              line: 1,
              rule: 'depcruise/no-circular',
              message: `${node} -> ${dep} violates layer rule no-circular.`,
              fixHint,
            });
          }
        }
      }
    }
    stack.pop();
    color.set(node, 2);
  }

  for (const [rel] of testEntries) {
    if ((color.get(rel) ?? 0) === 0) dfs(rel);
  }
  return findings;
}

function scanComments(sourceFile, text, relPath, findings) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const commentText = scanner.getTokenText();
      if (suppressionComment.test(commentText)) {
        const pos = scanner.getTokenPos();
        const { line } = sourceFile.getLineAndCharacterOfPosition(pos);
        findings.push({
          file: relPath,
          line: line + 1,
          rule: 'self/no-suppressions',
          message: 'TypeScript/ESLint suppression comment is forbidden in vega source code.',
          fixHint: 'Fix the underlying type or architecture issue instead of suppressing it.',
        });
      }
    }
    token = scanner.scan();
  }
}

function auditFile(relPath, text) {
  const findings = [];
  const sourceFile = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  scanComments(sourceFile, text, relPath, findings);

  function add(node, rule, message, fixHint) {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    findings.push({ file: relPath, line: line + 1, rule, message, fixHint });
  }

  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      add(node, 'self/no-explicit-any', 'Explicit any is forbidden.', 'Use unknown and narrow at the boundary.');
    } else if (ts.isNonNullExpression(node)) {
      add(node, 'self/no-non-null-assertion', 'Non-null assertion (!) is forbidden.', 'Check for undefined explicitly.');
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'console'
      && ['log', 'warn', 'error', 'debug', 'info'].includes(node.expression.name.text)
    ) {
      add(node, 'self/no-console', `console.${node.expression.name.text}() is forbidden in library/CLI code.`, 'Return structured results or use process.stdout/stderr in src/cli.ts.');
    } else if (ts.isStringLiteralLike(node)) {
      if (/(?:^|['"`])\/Users\/[^/]+\//.test(node.text)) {
        add(node, 'self/no-hardcoded-user-paths', 'Hardcoded /Users/<name>/ path breaks portability.', 'Use os.homedir(), process.env, or options instead.');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return findings;
}

function parseDepcruiseViolations(stdout) {
  if (!stdout || !stdout.trim()) return [];
  const parsed = JSON.parse(stdout);
  const violations = parsed?.summary?.violations ?? [];
  return violations
    .filter((v) => (v.rule?.severity ?? 'error') === 'error')
    .map((v) => ({
      file: v.from ?? 'src',
      line: 1,
      rule: `depcruise/${v.rule?.name ?? 'layer'}`,
      message: `${v.from} -> ${v.to} violates layer rule ${v.rule?.name}.`,
      fixHint: 'Respect layer order: src/types.ts <- src/core/* <- src/runners/* & src/adapters/* <- src/cli.ts.',
    }));
}

const allowedDepcruiseBins = ['bin/dependency-cruise.mjs', 'bin/dependency-cruiser.mjs'];

async function resolveDepcruiseBin() {
  const packageRoot = join(repoRoot, 'node_modules', 'dependency-cruiser');
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  const declared = manifest?.bin?.depcruise;
  if (!allowedDepcruiseBins.includes(declared)) {
    throw new Error(`dependency-cruiser declares an unexpected bin.depcruise: ${JSON.stringify(declared)}`);
  }
  return join(packageRoot, declared);
}

async function runDepcruise() {
  const depcruiseBin = await resolveDepcruiseBin();
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [depcruiseBin, 'src', '--config', '.dependency-cruiser.cjs', '--exclude', '\\.test\\.ts$', '--output-type', 'json'],
      {
        cwd: repoRoot,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    return parseDepcruiseViolations(stdout);
  } catch (error) {
    if (error && typeof error === 'object' && 'stdout' in error && typeof error.stdout === 'string' && error.stdout.trim()) {
      return parseDepcruiseViolations(error.stdout);
    }
    throw error;
  }
}

const PINNED_MAX_LEGACY_UNITS = 82;
const PINNED_MAX_LEGACY_CASES = 462;
const PINNED_MAX_LEGACY_BYTES = 740_142;
const PINNED_MAX_UNBOUNDED_UNITS = 0;
const ALL_SCARCE_METRICS = [
  'spawnAttempts',
  'workerStarts',
  'realTimerRequests',
  'requestedDelayMs',
  'blockingWaits',
  'networkAttempts',
];
const BASELINE_UNIT_METRICS = [
  'cases',
  'sourceBytes',
  'moduleBytes',
  'fsOps',
  'fixtureBytes',
  ...ALL_SCARCE_METRICS,
];
const POSITIVE_UNIT_METRICS = new Set(['cases', 'sourceBytes', 'moduleBytes']);
const FLAG_TO_SCARCE = {
  spawn: ['spawnAttempts'],
  worker: ['workerStarts'],
  timer: ['realTimerRequests', 'requestedDelayMs'],
  wait: ['blockingWaits', 'requestedDelayMs'],
  network: ['networkAttempts'],
};

function findDuplicateJsonKey(rawText) {
  const stack = [];
  let i = 0;
  const len = rawText.length;
  const skipWs = () => {
    while (i < len) {
      const ch = rawText.charCodeAt(i);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) i += 1;
      else break;
    }
  };
  const readStringEnd = (start) => {
    let idx = start + 1;
    while (idx < len) {
      const ch = rawText.charCodeAt(idx);
      if (ch === 0x5c) {
        idx += 2;
        continue;
      }
      if (ch === 0x22) return idx + 1;
      idx += 1;
    }
    return -1;
  };
  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = rawText.charCodeAt(i);
    const top = stack.at(-1);
    if (ch === 0x7b) {
      if (top?.kind === 'object') top.expectingKey = false;
      stack.push({ kind: 'object', seen: new Set(), expectingKey: true });
      i += 1;
    } else if (ch === 0x7d || ch === 0x5d) {
      stack.pop();
      i += 1;
    } else if (ch === 0x5b) {
      if (top?.kind === 'object') top.expectingKey = false;
      stack.push({ kind: 'array' });
      i += 1;
    } else if (ch === 0x2c) {
      if (top?.kind === 'object') top.expectingKey = true;
      i += 1;
    } else if (ch === 0x3a) {
      if (top?.kind === 'object') top.expectingKey = false;
      i += 1;
    } else if (ch === 0x22) {
      const end = readStringEnd(i);
      if (end < 0) return undefined;
      if (top?.kind === 'object' && top.expectingKey) {
        let decoded;
        try {
          decoded = JSON.parse(rawText.slice(i, end));
        } catch {
          return undefined;
        }
        if (top.seen.has(decoded)) return decoded;
        top.seen.add(decoded);
        top.expectingKey = false;
      }
      i = end;
    } else {
      while (i < len && ![0x20, 0x09, 0x0a, 0x0d, 0x2c, 0x7d, 0x5d, 0x3a].includes(rawText.charCodeAt(i))) i += 1;
    }
  }
  return undefined;
}

function isPlainRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseNormalizedBaseline(rawText) {
  const dup = findDuplicateJsonKey(rawText);
  if (dup !== undefined) {
    return { ok: false, errors: [`Duplicate JSON key "${dup}" is forbidden.`] };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, errors: [`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (!isPlainRecord(parsed) || (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2)) {
    return { ok: false, errors: ['schemaVersion must equal 1 or 2.'] };
  }
  const errors = [];
  const ceilings = parsed.ratchetCeilings;
  if (
    !isPlainRecord(ceilings)
    || Object.keys(ceilings).some((k) => !['maxLegacyUnits', 'maxTotalLegacyCases', 'maxTotalLegacySourceBytes'].includes(k))
    || !Number.isSafeInteger(ceilings.maxLegacyUnits) || ceilings.maxLegacyUnits < 0
    || !Number.isSafeInteger(ceilings.maxTotalLegacyCases) || ceilings.maxTotalLegacyCases < 0
    || !Number.isSafeInteger(ceilings.maxTotalLegacySourceBytes) || ceilings.maxTotalLegacySourceBytes < 0
  ) {
    return { ok: false, errors: ['Malformed ratchetCeilings.'] };
  }

  let newUnitDefaults;
  if (parsed.schemaVersion === 1) {
    if (Object.keys(parsed).some((k) => !['schemaVersion', 'newUnitDefaults', 'ratchetCeilings', 'legacyUnits'].includes(k))) {
      return { ok: false, errors: ['Unsupported top-level key in schemaVersion 1 baseline.'] };
    }
    const defs = parsed.newUnitDefaults;
    if (!isPlainRecord(defs) || defs.maxCases !== 64 || defs.maxSourceBytes !== 131_072) {
      return { ok: false, errors: ['newUnitDefaults must enforce maxCases=64 and maxSourceBytes=131072.'] };
    }
    if (!Array.isArray(defs.allowedEffects) || defs.allowedEffects.length !== 0) {
      return { ok: false, errors: ['newUnitDefaults.allowedEffects must be empty.'] };
    }
    if (Object.keys(defs).some((k) => !['maxCases', 'maxSourceBytes', 'allowedEffects'].includes(k))) {
      return { ok: false, errors: ['Unsupported key in newUnitDefaults.'] };
    }
    newUnitDefaults = {
      cases: 64,
      sourceBytes: 131_072,
      spawnAttempts: 0,
      workerStarts: 0,
      realTimerRequests: 0,
      requestedDelayMs: 0,
      blockingWaits: 0,
      networkAttempts: 0,
    };
  } else {
    if (Object.keys(parsed).some((k) => !['schemaVersion', 'boundary', 'newUnitDefaults', 'ratchetCeilings', 'legacyUnits'].includes(k))) {
      return { ok: false, errors: ['Unsupported top-level key in schemaVersion 2 baseline.'] };
    }
    if (parsed.boundary !== undefined && (typeof parsed.boundary !== 'string' || parsed.boundary.trim() === '')) {
      return { ok: false, errors: ['boundary must be a non-empty string when provided.'] };
    }
    const defs = parsed.newUnitDefaults;
    if (!isPlainRecord(defs) || defs.cases !== 64 || defs.sourceBytes !== 131_072) {
      return { ok: false, errors: ['newUnitDefaults must enforce cases=64 and sourceBytes=131072.'] };
    }
    for (const k of Object.keys(defs)) {
      if (!BASELINE_UNIT_METRICS.includes(k)) {
        return { ok: false, errors: [`Unsupported key "${k}" in newUnitDefaults.`] };
      }
      const v = defs[k];
      const okInt = POSITIVE_UNIT_METRICS.has(k)
        ? (Number.isSafeInteger(v) && v >= 1)
        : (Number.isSafeInteger(v) && v >= 0);
      if (!okInt) return { ok: false, errors: [`Invalid numeric limit for newUnitDefaults.${k}.`] };
    }
    for (const scarce of ALL_SCARCE_METRICS) {
      if (defs[scarce] !== 0) {
        return { ok: false, errors: [`newUnitDefaults.${scarce} must equal 0.`] };
      }
    }
    newUnitDefaults = { ...defs };
  }

  const rawLegacy = parsed.legacyUnits;
  if (!isPlainRecord(rawLegacy)) {
    return { ok: false, errors: ['legacyUnits must be an object map.'] };
  }
  const keys = Object.keys(rawLegacy);
  const legacyUnits = {};
  let sumCases = 0;
  let sumBytes = 0;

  for (let i = 0; i < keys.length; i++) {
    const unitPath = keys[i];
    if (i > 0 && keys[i - 1] >= unitPath) {
      errors.push(`legacyUnits keys must be sorted (${keys[i - 1]} >= ${unitPath}).`);
      break;
    }
    if (!/^src\/.+\.test\.ts$/.test(unitPath) || unitPath.includes('..') || unitPath.includes('//')) {
      errors.push(`Invalid legacy unit key "${unitPath}"; expected src/**/*.test.ts.`);
      continue;
    }
    const entry = rawLegacy[unitPath];
    if (!isPlainRecord(entry)) {
      errors.push(`Malformed legacy budget entry for ${unitPath}.`);
      continue;
    }

    let limits;
    let unboundedEffects;
    if (parsed.schemaVersion === 1) {
      if (
        Object.keys(entry).some((k) => !['maxCases', 'maxSourceBytes', 'allowedEffects'].includes(k))
        || !Number.isSafeInteger(entry.maxCases) || entry.maxCases < 1
        || !Number.isSafeInteger(entry.maxSourceBytes) || entry.maxSourceBytes < 1
        || !Array.isArray(entry.allowedEffects)
      ) {
        errors.push(`Malformed legacy budget entry for ${unitPath}.`);
        continue;
      }
      const seenFlags = new Set();
      const unboundedSet = new Set();
      let badFlag = false;
      for (const flag of entry.allowedEffects) {
        if (typeof flag !== 'string' || !Object.hasOwn(FLAG_TO_SCARCE, flag) || seenFlags.has(flag)) {
          badFlag = true;
          break;
        }
        seenFlags.add(flag);
        for (const m of FLAG_TO_SCARCE[flag]) unboundedSet.add(m);
      }
      if (badFlag) {
        errors.push(`Malformed legacy budget entry for ${unitPath}.`);
        continue;
      }
      limits = { cases: entry.maxCases, sourceBytes: entry.maxSourceBytes };
      for (const scarce of ALL_SCARCE_METRICS) {
        if (!unboundedSet.has(scarce)) limits[scarce] = 0;
      }
      unboundedEffects = ALL_SCARCE_METRICS.filter((m) => unboundedSet.has(m));
    } else {
      if (Object.keys(entry).some((k) => !['limits', 'unboundedEffects'].includes(k)) || !isPlainRecord(entry.limits)) {
        errors.push(`Malformed legacy budget entry for ${unitPath}.`);
        continue;
      }
      const rawLim = entry.limits;
      let badLim = false;
      for (const [k, v] of Object.entries(rawLim)) {
        if (!BASELINE_UNIT_METRICS.includes(k)) { badLim = true; break; }
        const okInt = POSITIVE_UNIT_METRICS.has(k)
          ? (Number.isSafeInteger(v) && v >= 1)
          : (Number.isSafeInteger(v) && v >= 0);
        if (!okInt) { badLim = true; break; }
      }
      if (badLim || rawLim.cases === undefined || rawLim.sourceBytes === undefined) {
        errors.push(`Malformed legacy budget entry for ${unitPath}.`);
        continue;
      }
      const unboundedSet = new Set();
      if (entry.unboundedEffects !== undefined) {
        if (!Array.isArray(entry.unboundedEffects)) {
          errors.push(`Malformed legacy budget entry for ${unitPath}.`);
          continue;
        }
        let badUnb = false;
        for (const m of entry.unboundedEffects) {
          if (!ALL_SCARCE_METRICS.includes(m) || unboundedSet.has(m) || rawLim[m] !== undefined) {
            badUnb = true;
            break;
          }
          unboundedSet.add(m);
        }
        if (badUnb) {
          errors.push(`Malformed legacy budget entry for ${unitPath}.`);
          continue;
        }
      }
      const hasTimerOrWait = unboundedSet.has('realTimerRequests')
        || unboundedSet.has('blockingWaits')
        || (rawLim.realTimerRequests ?? 0) > 0
        || (rawLim.blockingWaits ?? 0) > 0;
      if (!hasTimerOrWait && (unboundedSet.has('requestedDelayMs') || (rawLim.requestedDelayMs ?? 0) > 0)) {
        errors.push(`${unitPath} cannot allow requestedDelayMs when timers and waits are 0.`);
        continue;
      }
      if (hasTimerOrWait && !unboundedSet.has('requestedDelayMs') && rawLim.requestedDelayMs === undefined) {
        errors.push(`${unitPath} must specify limits.requestedDelayMs or unboundedEffects when timers or waits are allowed.`);
        continue;
      }
      limits = { ...rawLim };
      for (const m of ['moduleBytes', 'fsOps', 'fixtureBytes']) {
        if (limits[m] === undefined && newUnitDefaults[m] !== undefined) limits[m] = newUnitDefaults[m];
      }
      for (const scarce of ALL_SCARCE_METRICS) {
        if (!unboundedSet.has(scarce) && limits[scarce] === undefined) limits[scarce] = 0;
      }
      unboundedEffects = ALL_SCARCE_METRICS.filter((m) => unboundedSet.has(m));
    }

    const exceedsDefaults = unboundedEffects.length > 0
      || BASELINE_UNIT_METRICS.some((m) => limits[m] !== undefined && newUnitDefaults[m] !== undefined && limits[m] > newUnitDefaults[m]);
    if (!exceedsDefaults) {
      errors.push(`${unitPath} satisfies pure zero-effect defaults and must be removed from legacyUnits.`);
      continue;
    }

    const nextCases = sumCases + limits.cases;
    const nextBytes = sumBytes + limits.sourceBytes;
    if (!Number.isSafeInteger(nextCases) || !Number.isSafeInteger(nextBytes)) {
      errors.push('Total legacy cases or sourceBytes overflowed safe integer range.');
      break;
    }
    sumCases = nextCases;
    sumBytes = nextBytes;
    legacyUnits[unitPath] = { limits, unboundedEffects };
  }

  if (keys.length > ceilings.maxLegacyUnits) {
    errors.push(`legacyUnits count (${keys.length}) exceeds ratchetCeilings.maxLegacyUnits (${ceilings.maxLegacyUnits}).`);
  }
  if (sumCases > ceilings.maxTotalLegacyCases) {
    errors.push(`total legacy maxCases (${sumCases}) exceeds ratchetCeilings.maxTotalLegacyCases (${ceilings.maxTotalLegacyCases}).`);
  }
  if (sumBytes > ceilings.maxTotalLegacySourceBytes) {
    errors.push(`total legacy maxSourceBytes (${sumBytes}) exceeds ratchetCeilings.maxTotalLegacySourceBytes (${ceilings.maxTotalLegacySourceBytes}).`);
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    baseline: {
      schemaVersion: parsed.schemaVersion,
      newUnitDefaults,
      ratchetCeilings: ceilings,
      legacyUnits,
    },
  };
}

function effectiveCeiling(baseline, unitPath, metric) {
  const legacy = Object.hasOwn(baseline.legacyUnits, unitPath) ? baseline.legacyUnits[unitPath] : undefined;
  if (legacy !== undefined) {
    if (legacy.unboundedEffects.includes(metric)) return 'unbounded';
    if (legacy.limits[metric] !== undefined) return legacy.limits[metric];
  }
  return baseline.newUnitDefaults[metric] !== undefined ? baseline.newUnitDefaults[metric] : 'unbounded';
}

function compareNormalizedBaselines(base, candidate) {
  const violations = [];
  if (candidate.schemaVersion < base.schemaVersion) {
    violations.push(`Downgraded schemaVersion: ${base.schemaVersion} to ${candidate.schemaVersion}`);
  }
  for (const m of BASELINE_UNIT_METRICS) {
    const b = base.newUnitDefaults[m];
    const c = candidate.newUnitDefaults[m];
    if (b === undefined) continue;
    if (c === undefined) violations.push(`Removed newUnitDefaults.${m} (was ${b})`);
    else if (c > b) violations.push(`Raised newUnitDefaults.${m}: ${b} to ${c}`);
  }
  for (const k of ['maxLegacyUnits', 'maxTotalLegacyCases', 'maxTotalLegacySourceBytes']) {
    if (candidate.ratchetCeilings[k] > base.ratchetCeilings[k]) {
      violations.push(`Raised ratchetCeilings.${k}: ${base.ratchetCeilings[k]} to ${candidate.ratchetCeilings[k]}`);
    }
  }
  for (const unitPath of Object.keys(candidate.legacyUnits)) {
    if (!Object.hasOwn(base.legacyUnits, unitPath)) {
      violations.push(`Added new legacy unit exemption: ${unitPath}`);
      continue;
    }
    for (const m of BASELINE_UNIT_METRICS) {
      const bCap = effectiveCeiling(base, unitPath, m);
      const cCap = effectiveCeiling(candidate, unitPath, m);
      if (bCap === 'unbounded') continue;
      if (cCap === 'unbounded') violations.push(`Loosened ${unitPath} ${m}: ${bCap} to unbounded`);
      else if (cCap > bCap) violations.push(`Raised ${unitPath} ${m}: ${bCap} to ${cCap}`);
    }
  }
  return violations;
}

async function execGitSafe(args) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch {
    return undefined;
  }
}

function sameResolvedPath(left, right) {
  if (!left || !right) return false;
  try {
    return realpathSync(resolve(left)) === realpathSync(resolve(right));
  } catch {
    return resolve(left) === resolve(right);
  }
}

async function resolveGitComparisonBases() {
  const isPrimaryActionsWorkspace = process.env.GITHUB_ACTIONS === 'true'
    && Boolean(process.env.GITHUB_WORKSPACE)
    && sameResolvedPath(repoRoot, process.env.GITHUB_WORKSPACE);
  if (!existsSync(join(repoRoot, '.git'))) {
    if (isPrimaryActionsWorkspace || process.env.SVEGA_REQUIRE_GIT_BASE === '1') {
      return { error: 'Git repository metadata is required to verify monotonic test-budget ratchet.' };
    }
    return { shas: [] };
  }
  const shas = new Set();
  const headOut = await execGitSafe(['rev-parse', '--verify', 'HEAD^{commit}']);
  if (headOut?.trim()) shas.add(headOut.trim());

  const explicitBase = process.env.SVEGA_BASE_SHA?.trim();
  if (explicitBase) {
    const verified = await execGitSafe(['rev-parse', '--verify', `${explicitBase}^{commit}`]);
    if (!verified?.trim()) {
      return { error: `Unable to resolve SVEGA_BASE_SHA (${explicitBase}) for test-budget ratchet verification.` };
    }
    const mb = headOut?.trim()
      ? await execGitSafe(['merge-base', headOut.trim(), verified.trim()])
      : verified;
    shas.add((mb?.trim() || verified.trim()));
  }

  const ghEventPath = process.env.GITHUB_EVENT_PATH?.trim();
  let prBaseSha;
  if (process.env.GITHUB_EVENT_NAME === 'pull_request' && ghEventPath && existsSync(ghEventPath)) {
    try {
      const ev = JSON.parse(await readFile(ghEventPath, 'utf8'));
      const rawSha = ev?.pull_request?.base?.sha;
      if (typeof rawSha === 'string' && /^[0-9a-f]{40}$/i.test(rawSha)) {
        prBaseSha = rawSha.toLowerCase();
      }
    } catch {}
  }

  if (prBaseSha) {
    let verifiedPrBase = await execGitSafe(['rev-parse', '--verify', `${prBaseSha}^{commit}`]);
    if (!verifiedPrBase?.trim()) {
      await execGitSafe(['fetch', '--no-tags', '--depth=1', 'origin', prBaseSha]);
      verifiedPrBase = await execGitSafe(['rev-parse', '--verify', `${prBaseSha}^{commit}`]);
    }
    if (!verifiedPrBase?.trim()) {
      if (process.env.GITHUB_ACTIONS === 'true') {
        return { error: `Unable to resolve pull_request base commit (${prBaseSha}) for test-budget ratchet verification.` };
      }
    } else {
      shas.add(verifiedPrBase.trim());
    }
  } else {
    const ghBaseRef = process.env.GITHUB_BASE_REF?.trim();
    if (ghBaseRef && headOut?.trim()) {
      const mb = await execGitSafe(['merge-base', headOut.trim(), `refs/remotes/origin/${ghBaseRef}`]);
      if (mb?.trim()) shas.add(mb.trim());
    } else if (headOut?.trim()) {
      const mbMain = await execGitSafe(['merge-base', headOut.trim(), 'refs/remotes/origin/main']);
      if (mbMain?.trim()) shas.add(mbMain.trim());
    }
  }

  return { shas: [...shas] };
}

async function readGitTreeBlob(commitSha, relPath) {
  const treeLine = await execGitSafe(['ls-tree', '--full-tree', commitSha, '--', relPath]);
  if (!treeLine || !treeLine.trim()) return { kind: 'absent' };
  const tab = treeLine.indexOf('\t');
  if (tab < 0) return { kind: 'absent' };
  const [mode, type, oid] = treeLine.slice(0, tab).trim().split(/\s+/);
  if (type !== 'blob' || (mode !== '100644' && mode !== '100755') || !oid) {
    return { kind: 'invalid', message: `${relPath} at ${commitSha.slice(0, 12)} is not a regular file blob.` };
  }
  const content = await execGitSafe(['cat-file', 'blob', oid]);
  if (content === undefined) {
    return { kind: 'invalid', message: `Unable to read ${relPath} blob ${oid.slice(0, 12)}.` };
  }
  return { kind: 'file', content };
}

async function auditTestBudgetBaseline() {
  const runnerPath = join(repoRoot, 'scripts', 'run-tests.mjs');
  const baselinePath = join(repoRoot, 'scripts', 'test-budget-baseline.json');
  const altBaselinePath = join(repoRoot, '.svega-test-budget.json');
  const relBaseline = 'scripts/test-budget-baseline.json';
  const fail = (message, rule = 'self/test-budget-baseline', file = relBaseline) => [{
    file,
    line: 1,
    rule,
    message,
    fixHint: 'Do not loosen test-budget ceilings; write pure in-process unit tests with zero scarce effects.',
  }];

  if (existsSync(altBaselinePath) && existsSync(baselinePath)) {
    return fail('Ambiguous test-budget baseline: both .svega-test-budget.json and scripts/test-budget-baseline.json exist.');
  }

  const baseResolution = await resolveGitComparisonBases();
  if (baseResolution.error) {
    return fail(baseResolution.error, 'self/test-budget-ratchet');
  }

  if (!existsSync(runnerPath) && !existsSync(baselinePath)) {
    for (const baseSha of baseResolution.shas ?? []) {
      const baseBlob = await readGitTreeBlob(baseSha, relBaseline);
      if (baseBlob.kind !== 'absent') {
        return fail(`Test-budget baseline ${relBaseline} cannot be deleted once established at ${baseSha.slice(0, 12)}.`, 'self/test-budget-ratchet');
      }
    }
    return [];
  }

  const baselineStat = await lstat(baselinePath).catch(() => undefined);
  if (!baselineStat) {
    return fail('scripts/test-budget-baseline.json is required alongside scripts/run-tests.mjs.');
  }
  if (!baselineStat.isFile() || baselineStat.isSymbolicLink()) {
    return fail('scripts/test-budget-baseline.json must be a regular non-symlink file.');
  }

  const rawBaseline = await readFile(baselinePath, 'utf8');
  const parsedRes = parseNormalizedBaseline(rawBaseline);
  if (!parsedRes.ok) {
    return parsedRes.errors.flatMap((err) => fail(err));
  }
  const current = parsedRes.baseline;
  const ceilings = current.ratchetCeilings;
  if (
    ceilings.maxLegacyUnits > PINNED_MAX_LEGACY_UNITS
    || ceilings.maxTotalLegacyCases > PINNED_MAX_LEGACY_CASES
    || ceilings.maxTotalLegacySourceBytes > PINNED_MAX_LEGACY_BYTES
  ) {
    return fail(
      `ratchetCeilings exceed pinned monotone limits (maxLegacyUnits<=${PINNED_MAX_LEGACY_UNITS}, maxTotalLegacyCases<=${PINNED_MAX_LEGACY_CASES}, maxTotalLegacySourceBytes<=${PINNED_MAX_LEGACY_BYTES}).`,
    );
  }

  const unboundedUnits = Object.entries(current.legacyUnits)
    .filter(([, entry]) => entry.unboundedEffects.length > 0)
    .map(([unitPath]) => unitPath);
  if (unboundedUnits.length > PINNED_MAX_UNBOUNDED_UNITS) {
    return fail(
      `unboundedEffects count (${unboundedUnits.length}) exceeds PINNED_MAX_UNBOUNDED_UNITS (${PINNED_MAX_UNBOUNDED_UNITS}): ${unboundedUnits.join(", ")}.`,
    );
  }

  const findings = [];
  for (const [unitPath, entry] of Object.entries(current.legacyUnits)) {
    const absUnit = join(repoRoot, unitPath);
    const st = await lstat(absUnit).catch(() => undefined);
    if (!st?.isFile() || st.isSymbolicLink()) {
      findings.push(...fail(`Legacy unit ${unitPath} no longer exists; prune it from ${relBaseline}.`));
      continue;
    }
    if (st.size > entry.limits.sourceBytes) {
      findings.push(...fail(`${unitPath} (${st.size} bytes) exceeds its ratcheted maxSourceBytes (${entry.limits.sourceBytes}).`));
    }
  }

  for (const baseSha of baseResolution.shas ?? []) {
    const baseBlob = await readGitTreeBlob(baseSha, relBaseline);
    if (baseBlob.kind === 'file') {
      const baseParsed = parseNormalizedBaseline(baseBlob.content);
      if (baseParsed.ok) {
        for (const violation of compareNormalizedBaselines(baseParsed.baseline, current)) {
          findings.push(...fail(`Regression against ${baseSha.slice(0, 12)}: ${violation}`, 'self/test-budget-ratchet'));
        }
      }
    }
    const baseRunner = await readGitTreeBlob(baseSha, 'scripts/run-tests.mjs');
    if (baseRunner.kind === 'file' && baseRunner.content.includes('test-budget-baseline.json') && baseRunner.content.includes('budgetViolations')) {
      const runnerStat = await lstat(runnerPath).catch(() => undefined);
      if (!runnerStat?.isFile() || runnerStat.isSymbolicLink()) {
        findings.push(...fail('scripts/run-tests.mjs cannot be deleted or replaced with a symlink.', 'self/test-budget-ratchet', 'scripts/run-tests.mjs'));
      } else {
        const currentRunner = await readFile(runnerPath, 'utf8');
        if (!currentRunner.includes('test-budget-baseline.json') || !currentRunner.includes('budgetViolations')) {
          findings.push(...fail('scripts/run-tests.mjs removed test-budget-baseline.json enforcement.', 'self/test-budget-ratchet', 'scripts/run-tests.mjs'));
        }
      }
    }
  }

  return findings;
}

const files = await collectSourceFiles(srcRoot);
const sourceEntriesPromise = Promise.all(
  files.map(async (file) => [relative(repoRoot, file), await readFile(file, 'utf8')]),
);
const [astFindings, testLayerFindings, depFindings, budgetFindings] = await Promise.all([
  sourceEntriesPromise.then((entries) => entries.flatMap(([rel, text]) => auditFile(rel, text))),
  sourceEntriesPromise.then((entries) => auditTestLayerRules(entries)),
  runDepcruise(),
  auditTestBudgetBaseline(),
]);

const allFindings = [...astFindings, ...testLayerFindings, ...depFindings, ...budgetFindings];
if (allFindings.length > 0) {
  for (const f of allFindings) {
    process.stderr.write(`${f.file}:${f.line} [${f.rule}] ${f.message}\n  fix: ${f.fixHint}\n`);
  }
  process.stderr.write(`self-gate fail (${allFindings.length} findings across ${files.length} files)\n`);
  process.exit(1);
}
process.stdout.write(`self-gate pass (${files.length} files, depcruise + AST policy clean)\n`);
