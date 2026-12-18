import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const srcRoot = join(repoRoot, 'src');

const suppressionComment = /\beslint-disable\b|@ts-(?:ignore|expect-error|nocheck)\b/;

async function collectTestFiles(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts') && !entry.name.endsWith(subprocessTestSuffix))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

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

const subprocessTestSuffix = '.subprocess.test.ts';
const execShimModes = new Set([0o755, 0o700]);
const longSleepMs = 2000;

const legacyNames = (names) => new Set(names.trim().split(/\s+/).map((name) => `src/${name}.test.ts`));
const legacyTestFindings = {
  'self/no-per-test-exec-shims': legacyNames(
    `adapters/adapters capability-contract cli-economics-task-identity cli-economics cli-landing-base ` +
    `cli-landing-carry cli-mission-schedule cli-model-trace cli-next-required-ci cli-pack-synth ` +
    `cli-risk-landing cli-task-missing-trunk cli-task-observation-pool cli-watch-post-merge-config ` +
    `cli-watch-post-merge-holds cli-watch-post-merge-recheck cli-watch-post-merge cli ` +
    `core/bundled-skill-identity core/committed-sources core/doctor core/git-environment core/git-worktrees ` +
    `core/pack-sources core/runtime-identity core/verdict-landing inverted-pyramid runners/architecture-tree ` +
    `runners/autonomous-loop runners/caller-snapshot runners/candidate-checkout runners/candidate ` +
    `runners/code-runners runners/feature-driver-baseline-proof runners/feature-exercise ` +
    `runners/feature-session runners/feature-workspace runners/formal-concurrency runners/local-commit ` +
    `runners/report-files runners/specialized-runners runners/ts-js-env work-cli`,
  ),
  'self/no-cli-subprocess-in-tests': legacyNames(
    `adapters/adapters cli core/build-identity core/gate-runtime-receipt core/gate-runtime-snapshot ` +
    `core/pack-bootstrap phase5-mutants`,
  ),
  'self/no-long-sleep-in-tests': legacyNames('runners/driver-record runners/work-remote-pool'),
};

export function auditTestFile(relPath, text) {
  const findings = [];
  const sourceFile = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);

  function add(node, rule, message, fixHint) {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    findings.push({ file: relPath, line: line + 1, rule, message, fixHint });
  }

  function visit(node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      if (/dist\/cli\.js|bin\/svega/.test(node.text)) {
        add(node, 'self/no-cli-subprocess-in-tests', 'Tests must not spawn the built CLI as a subprocess.', 'Use runCliInProcess() from cli-test-runner.test.fixture.ts, or name genuine process-boundary tests *.subprocess.test.ts.');
      }
    } else if (ts.isNumericLiteral(node) && (execShimModes.has(Number(node.text)) || /^0o(?:755|700)$/i.test(node.getText(sourceFile)))) {
      add(node, 'self/no-per-test-exec-shims', 'Per-test executable shim creation is slow.', 'Use symlinkSync to a module-scoped #!/bin/sh shim instead of per-test executable creation.');
    } else if (ts.isIdentifier(node) && (node.text === 'chmod' || node.text === 'chmodSync')) {
      add(node, 'self/no-per-test-exec-shims', 'Per-test chmod of executable shims is slow.', 'Use symlinkSync to a module-scoped #!/bin/sh shim instead of per-test executable creation.');
    } else if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'setTimeout'
    ) {
      const delay = node.arguments[1];
      if (delay !== undefined && ts.isNumericLiteral(delay) && Number(delay.text.replaceAll('_', '')) >= longSleepMs) {
        add(node, 'self/no-long-sleep-in-tests', `setTimeout of ${delay.text}ms is a real multi-second sleep.`, 'Inject a short timeoutMs (<= 50ms) or use mock timers instead of multi-second real sleeps.');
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

async function main() {
const files = await collectSourceFiles(srcRoot);
const testFiles = await collectTestFiles(srcRoot);
const [astFindings, testFindings, depFindings] = await Promise.all([
  Promise.all(files.map(async (file) => auditFile(relative(repoRoot, file), await readFile(file, 'utf8')))).then((list) => list.flat()),
  Promise.all(testFiles.map(async (file) => auditTestFile(relative(repoRoot, file), await readFile(file, 'utf8')))).then((list) => list.flat()),
  runDepcruise(),
]);

const allFindings = [...astFindings, ...testFindings.filter((f) => !legacyTestFindings[f.rule]?.has(f.file)), ...depFindings];
if (allFindings.length > 0) {
  for (const f of allFindings) {
    process.stderr.write(`${f.file}:${f.line} [${f.rule}] ${f.message}\n  fix: ${f.fixHint}\n`);
  }
  process.stderr.write(`self-gate fail (${allFindings.length} findings across ${files.length} files)\n`);
  process.exit(1);
}
process.stdout.write(`self-gate pass (${files.length} files, depcruise + AST policy clean)\n`);
}

if (process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  await main();
}
