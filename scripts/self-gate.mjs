import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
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

const files = await collectSourceFiles(srcRoot);
const [astFindings, depFindings] = await Promise.all([
  Promise.all(files.map(async (file) => auditFile(relative(repoRoot, file), await readFile(file, 'utf8')))).then((list) => list.flat()),
  runDepcruise(),
]);

const allFindings = [...astFindings, ...depFindings];
if (allFindings.length > 0) {
  for (const f of allFindings) {
    process.stderr.write(`${f.file}:${f.line} [${f.rule}] ${f.message}\n  fix: ${f.fixHint}\n`);
  }
  process.stderr.write(`self-gate fail (${allFindings.length} findings across ${files.length} files)\n`);
  process.exit(1);
}
process.stdout.write(`self-gate pass (${files.length} files, depcruise + AST policy clean)\n`);
