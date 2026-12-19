import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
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
    const { stdout } = await execFileAsync(process.execPath, [depcruiseBin, 'src', '--config', '.dependency-cruiser.cjs', '--output-type', 'json'], {
      cwd: repoRoot,
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseDepcruiseViolations(stdout);
  } catch (error) {
    if (error && typeof error === 'object' && 'stdout' in error && typeof error.stdout === 'string' && error.stdout.trim()) {
      return parseDepcruiseViolations(error.stdout);
    }
    throw error;
  }
}

const PINNED_MAX_LEGACY_UNITS = 196;
const PINNED_MAX_LEGACY_CASES = 2_137;
const PINNED_MAX_LEGACY_BYTES = 2_692_257;
const ALLOWED_EFFECT_FLAGS = new Set(['spawn', 'worker', 'timer', 'wait', 'network']);

async function auditTestBudgetBaseline() {
  const runnerPath = join(repoRoot, 'scripts', 'run-tests.mjs');
  const baselinePath = join(repoRoot, 'scripts', 'test-budget-baseline.json');
  const relBaseline = 'scripts/test-budget-baseline.json';
  if (!existsSync(runnerPath) && !existsSync(baselinePath)) return [];
  const fail = (message, fixHint = 'Do not loosen test-budget ceilings; write pure in-process unit tests with zero scarce effects.') => [{
    file: relBaseline,
    line: 1,
    rule: 'self/test-budget-baseline',
    message,
    fixHint,
  }];
  if (!existsSync(baselinePath)) {
    return fail('scripts/test-budget-baseline.json is required alongside scripts/run-tests.mjs.');
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(baselinePath, 'utf8'));
  } catch (err) {
    return fail(`Invalid JSON in ${relBaseline}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) {
    return fail('schemaVersion must equal 1.');
  }
  const defs = parsed.newUnitDefaults;
  if (!defs || defs.maxCases !== 64 || defs.maxSourceBytes !== 131_072) {
    return fail('newUnitDefaults must enforce maxCases=64 and maxSourceBytes=131072.');
  }
  if (!Array.isArray(defs.allowedEffects) || defs.allowedEffects.length !== 0) {
    return fail('newUnitDefaults.allowedEffects must be empty.');
  }
  const ceilings = parsed.ratchetCeilings;
  if (
    !ceilings
    || !Number.isSafeInteger(ceilings.maxLegacyUnits)
    || !Number.isSafeInteger(ceilings.maxTotalLegacyCases)
    || !Number.isSafeInteger(ceilings.maxTotalLegacySourceBytes)
    || ceilings.maxLegacyUnits > PINNED_MAX_LEGACY_UNITS
    || ceilings.maxTotalLegacyCases > PINNED_MAX_LEGACY_CASES
    || ceilings.maxTotalLegacySourceBytes > PINNED_MAX_LEGACY_BYTES
  ) {
    return fail(
      `ratchetCeilings exceed pinned monotone limits (maxLegacyUnits<=${PINNED_MAX_LEGACY_UNITS}, maxTotalLegacyCases<=${PINNED_MAX_LEGACY_CASES}, maxTotalLegacySourceBytes<=${PINNED_MAX_LEGACY_BYTES}).`,
    );
  }
  const legacy = parsed.legacyUnits;
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) {
    return fail('legacyUnits must be an object map.');
  }
  const keys = Object.keys(legacy);
  const findings = [];
  let sumCases = 0;
  let sumBytes = 0;
  for (let i = 0; i < keys.length; i++) {
    const unitPath = keys[i];
    if (i > 0 && keys[i - 1] > unitPath) {
      findings.push(...fail(`legacyUnits keys must be sorted (${keys[i - 1]} > ${unitPath}).`));
      break;
    }
    if (!/^src\/.+\.test\.ts$/.test(unitPath)) {
      findings.push(...fail(`Invalid legacy unit key "${unitPath}"; expected src/**/*.test.ts.`));
      continue;
    }
    const entry = legacy[unitPath];
    if (
      !entry
      || !Number.isSafeInteger(entry.maxCases) || entry.maxCases < 1
      || !Number.isSafeInteger(entry.maxSourceBytes) || entry.maxSourceBytes < 1
      || !Array.isArray(entry.allowedEffects)
      || entry.allowedEffects.some((flag) => !ALLOWED_EFFECT_FLAGS.has(flag))
    ) {
      findings.push(...fail(`Malformed legacy budget entry for ${unitPath}.`));
      continue;
    }
    if (entry.allowedEffects.length === 0 && entry.maxCases <= 64 && entry.maxSourceBytes <= 131_072) {
      findings.push(...fail(`${unitPath} satisfies pure zero-effect defaults and must be removed from legacyUnits.`));
      continue;
    }
    const absUnit = join(repoRoot, unitPath);
    const st = await lstat(absUnit).catch(() => undefined);
    if (!st?.isFile() || st.isSymbolicLink()) {
      findings.push(...fail(`Legacy unit ${unitPath} no longer exists; prune it from ${relBaseline}.`));
      continue;
    }
    if (st.size > entry.maxSourceBytes) {
      findings.push(...fail(`${unitPath} (${st.size} bytes) exceeds its ratcheted maxSourceBytes (${entry.maxSourceBytes}).`));
    }
    sumCases += entry.maxCases;
    sumBytes += entry.maxSourceBytes;
  }
  if (keys.length > ceilings.maxLegacyUnits) {
    findings.push(...fail(`legacyUnits count (${keys.length}) exceeds ratchetCeilings.maxLegacyUnits (${ceilings.maxLegacyUnits}).`));
  }
  if (sumCases > ceilings.maxTotalLegacyCases) {
    findings.push(...fail(`total legacy maxCases (${sumCases}) exceeds ratchetCeilings.maxTotalLegacyCases (${ceilings.maxTotalLegacyCases}).`));
  }
  if (sumBytes > ceilings.maxTotalLegacySourceBytes) {
    findings.push(...fail(`total legacy maxSourceBytes (${sumBytes}) exceeds ratchetCeilings.maxTotalLegacySourceBytes (${ceilings.maxTotalLegacySourceBytes}).`));
  }
  return findings;
}

const files = await collectSourceFiles(srcRoot);
const [astFindings, depFindings, budgetFindings] = await Promise.all([
  Promise.all(files.map(async (file) => auditFile(relative(repoRoot, file), await readFile(file, 'utf8')))).then((list) => list.flat()),
  runDepcruise(),
  auditTestBudgetBaseline(),
]);

const allFindings = [...astFindings, ...depFindings, ...budgetFindings];
if (allFindings.length > 0) {
  for (const f of allFindings) {
    process.stderr.write(`${f.file}:${f.line} [${f.rule}] ${f.message}\n  fix: ${f.fixHint}\n`);
  }
  process.stderr.write(`self-gate fail (${allFindings.length} findings across ${files.length} files)\n`);
  process.exit(1);
}
process.stdout.write(`self-gate pass (${files.length} files, depcruise + AST policy clean)\n`);
