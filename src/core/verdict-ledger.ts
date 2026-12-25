import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import type ts from 'typescript';
import type {
  Assurance, CachePaths, CostLimits, CostMetric, CountersignRecord, ExecutionCostMetrics, GateLooseningFinding,
  ModeBudget, PackOrigin, PendingRuleApproval, PolicyPreset, RejectedChange, ResolvedModeBudget, ResolvedTestBudget,
  VerdictAuthPolicy, VerdictRecord,
} from '../types.js';
import { readJsonIfExists, writeJsonAtomic } from './cache.js';
import {
  execGit, resolveLocalGitDirs, tryComputeSmallStablePatchId, tryDiffLooseRawEntries,
  tryReadLooseBlobUtf8ByOid, tryReadLooseCommitFileUtf8, tryResolveLooseCommit,
} from './git.js';
import { acquireLock, readInProcessLockEpoch, releaseLock, waitForInProcessLockRelease } from './lock.js';
import { signReceiptDigest, verifyReceiptSignature } from './receipt-signature.js';
import { markRetiredReviews } from './retired-reviews.js';
import { isRejectedChange, matchesRejectedChange } from './review-rejection.js';
import { reviewCoversHead, reviewScopeKeys, verdictPrKey } from './review-scope-binding.js';
import { ambientEnv, withoutReceiptSigningKeys } from './signing-env.js';
import { exceptionSummary, hasExceptionSummary } from './task-exception-text.js';
import { isExceptionReceipt, taskExceptionValid } from './task-exception.js';
import { isApprovalId } from './task-review-commit.js';
import { resolveEffectiveModeBudgets } from './test-budget.js';
import {
  compareTestBudgetBaselines, isTestBudgetBaselinePath, readRevisionTestBudgetBaseline,
} from './test-budget-baseline.js';
import { computeConfigHash } from './trust.js';

const execFileAsync = promisify(execFile);

export { reviewScopeKeys, signReceiptDigest, verdictPrKey, verifyReceiptSignature };

export async function resolveCommit(worktreeRoot: string, ref: string): Promise<string> {
  if (/\^\{(?:tree|blob)\}$/.test(ref)) {
    throw new Error(`git rev-parse --verify failed: "${ref}" is not a commit`);
  }
  const fast = await tryResolveLooseCommit(worktreeRoot, ref);
  if (typeof fast === 'string') return fast;
  if (fast === null) throw new Error(`git rev-parse --verify failed for "${ref}"`);
  return (await execGit(worktreeRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
}

export async function resolveFirstExistingCommitRef(
  worktreeRoot: string,
  candidates: readonly string[],
): Promise<{ readonly ref: string; readonly sha: string } | undefined> {
  if (candidates.length === 0) return undefined;
  let allDefinite = true;
  for (const ref of candidates) {
    const fast = await tryResolveLooseCommit(worktreeRoot, ref);
    if (typeof fast === 'string') return { ref, sha: fast };
    if (fast === undefined) {
      allDefinite = false;
      break;
    }
  }
  if (allDefinite) return undefined;
  if (candidates.length === 1 || candidates.some((ref) => !ref.startsWith('refs/') || /[*?[\\]/.test(ref))) {
    for (const ref of candidates) {
      const sha = await resolveCommit(worktreeRoot, ref).catch(() => undefined);
      if (sha !== undefined) return { ref, sha };
    }
    return undefined;
  }
  const output = await execGit(worktreeRoot, [
    'for-each-ref', '--format=%(refname)\t%(objecttype)\t%(objectname)', '--', ...candidates,
  ]).catch(() => undefined);
  if (output === undefined) return undefined;
  const byRef = new Map<string, { readonly type: string; readonly sha: string }>();
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [ref, type, sha] = line.split('\t');
    if (ref && type && sha) byRef.set(ref, { type, sha });
  }
  for (const ref of candidates) {
    const match = byRef.get(ref);
    if (match === undefined) continue;
    if (match.type === 'commit') return { ref, sha: match.sha };
    const peeled = await resolveCommit(worktreeRoot, ref).catch(() => undefined);
    if (peeled !== undefined) return { ref, sha: peeled };
  }
  return undefined;
}

const MAX_COMMIT_PAIR_CACHE = 512;
const patchIdCache = new Map<string, string>();
const deltaFingerprintCache = new Map<string, string>();
const gateLooseningCache = new Map<string, readonly GateLooseningFinding[]>();

function rememberBounded<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_COMMIT_PAIR_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

const inflightCommitPairKeys = new Map<string, Promise<string | undefined>>();

async function computeCommitPairCacheKey(worktreeRoot: string, base: string, head: string): Promise<string | undefined> {
  const env = ambientEnv();
  if (env.GIT_CONFIG_COUNT || env.GIT_CONFIG_PARAMETERS) return undefined;
  const dirs = await resolveLocalGitDirs(worktreeRoot);
  if (dirs === undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'refs', 'replace'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(worktreeRoot, '.gitattributes'), { throwIfNoEntry: false }) !== undefined) return undefined;
  if (statSync(join(dirs.commonDir, 'info', 'attributes'), { throwIfNoEntry: false }) !== undefined) return undefined;
  const [verifiedBase, verifiedHead] = await Promise.all([
    tryResolveLooseCommit(worktreeRoot, base),
    tryResolveLooseCommit(worktreeRoot, head),
  ]);
  if (verifiedBase !== base || verifiedHead !== head) return undefined;
  const cfg = statSync(join(dirs.commonDir, 'config'), { throwIfNoEntry: false });
  return `${dirs.commonDir}\0${cfg?.mtimeMs ?? 0}:${cfg?.size ?? 0}\0${base}\0${head}`;
}

function commitPairCacheKey(worktreeRoot: string, base: string, head: string): Promise<string | undefined> {
  if (!/^[0-9a-f]{40}$/.test(base) || !/^[0-9a-f]{40}$/.test(head)) return Promise.resolve(undefined);
  const inflightKey = `${worktreeRoot}\0${base}\0${head}`;
  const existing = inflightCommitPairKeys.get(inflightKey);
  if (existing !== undefined) return existing;
  const pending = computeCommitPairCacheKey(worktreeRoot, base, head).finally(() => {
    inflightCommitPairKeys.delete(inflightKey);
  });
  inflightCommitPairKeys.set(inflightKey, pending);
  return pending;
}

export async function computeGitPatchId(
  worktreeRoot: string,
  baseRef: string,
  headRef = 'HEAD',
  options?: { readonly verifiedCommits?: boolean },
): Promise<string> {
  const [base, head] = options?.verifiedCommits
    ? [baseRef, headRef]
    : await Promise.all([resolveCommit(worktreeRoot, baseRef), resolveCommit(worktreeRoot, headRef)]);
  if (base === head) return 'empty';
  const cacheKey = await commitPairCacheKey(worktreeRoot, base, head);
  if (cacheKey !== undefined) {
    const cached = patchIdCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const execOptions = { cwd: worktreeRoot, env: withoutReceiptSigningKeys(ambientEnv()), maxBuffer: 64 * 1024 * 1024 };
  const fastPatchId = await tryComputeSmallStablePatchId(worktreeRoot, base, head);
  if (fastPatchId !== undefined) {
    if (cacheKey !== undefined) rememberBounded(patchIdCache, cacheKey, fastPatchId);
    return fastPatchId;
  }
  const { stdout: diff } = await execFileAsync('git', [
    'diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--src-prefix=a/', '--dst-prefix=b/', `${base}..${head}`, '--',
  ], { ...execOptions, encoding: 'buffer' });
  if (diff.length === 0) {
    if (cacheKey !== undefined) rememberBounded(patchIdCache, cacheKey, 'empty');
    return 'empty';
  }

  const patch = execFileAsync('git', ['patch-id', '--stable'], execOptions);
  const input = patch.child.stdin;
  if (input === null) throw new Error('Git patch-id has no input stream');
  const [{ stdout }] = await Promise.all([patch, pipeline([diff], input)]);
  const patchId = /^([a-f0-9]{40}) [a-f0-9]{40}\s*$/.exec(stdout)?.[1];
  if (patchId === undefined) throw new Error('Git did not return a stable patch ID');
  if (cacheKey !== undefined) rememberBounded(patchIdCache, cacheKey, patchId);
  return patchId;
}

export async function computeDeltaFingerprint(
  worktreeRoot: string,
  baseRef: string,
  headRef = 'HEAD',
  options?: { readonly verifiedCommits?: boolean },
): Promise<string> {
  const [base, head] = options?.verifiedCommits
    ? [baseRef, headRef]
    : await Promise.all([resolveCommit(worktreeRoot, baseRef), resolveCommit(worktreeRoot, headRef)]);
  if (base === head) return 'empty';
  const cacheKey = await commitPairCacheKey(worktreeRoot, base, head);
  if (cacheKey !== undefined) {
    const cached = deltaFingerprintCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const fastRaw = await tryDiffLooseRawEntries(worktreeRoot, base, head, { allowGitlinks: true });
  if (fastRaw !== undefined) {
    const fingerprint = fastRaw.length === 0
      ? 'empty'
      : `v2:${createHash('sha256').update(JSON.stringify(fastRaw)).digest('hex')}`;
    if (cacheKey !== undefined) rememberBounded(deltaFingerprintCache, cacheKey, fingerprint);
    return fingerprint;
  }
  const { stdout: diff } = await execFileAsync('git', [
    'diff', '--raw', '-z', '--no-abbrev', '--no-color', '--no-renames', '--ignore-submodules=none',
    '--end-of-options', `${base}..${head}`, '--',
  ], { cwd: worktreeRoot, env: withoutReceiptSigningKeys(ambientEnv()), maxBuffer: 64 * 1024 * 1024, encoding: 'latin1' });
  if (diff.length === 0) {
    if (cacheKey !== undefined) rememberBounded(deltaFingerprintCache, cacheKey, 'empty');
    return 'empty';
  }

  const fields = diff.split('\0');
  const entries = [];
  for (let index = 0; index < fields.length - 1; index += 2) {
    const metadata = fields[index] ?? '';
    const path = fields[index + 1];
    const match = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([A-Z]\d*)$/.exec(metadata);
    if (match === null || !path) throw new Error('Invalid Git raw diff output');
    const [, oldMode, newMode, oldBlob, newBlob, status] = match;
    entries.push({ path, oldMode, newMode, oldBlob, newBlob, status });
  }
  entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const fingerprint = `v2:${createHash('sha256').update(JSON.stringify(entries)).digest('hex')}`;
  if (cacheKey !== undefined) rememberBounded(deltaFingerprintCache, cacheKey, fingerprint);
  return fingerprint;
}

interface ChangedPath {
  readonly before?: string;
  readonly after?: string;
  readonly afterIsGitlink?: boolean;
}

export async function changedPaths(worktreeRoot: string, range: string): Promise<ChangedPath[]> {
  const twoDots = /^([0-9a-f]{40})\.\.([0-9a-f]{40})$/.exec(range);
  if (twoDots?.[1] !== undefined && twoDots[2] !== undefined) {
    const baseSha = twoDots[1];
    const headSha = twoDots[2];
    const fastRaw = await tryDiffLooseRawEntries(worktreeRoot, baseSha, headSha, { allowGitlinks: true });
    if (fastRaw !== undefined) {
      const deleted = fastRaw.filter((e) => e.status === 'D');
      const added = fastRaw.filter((e) => e.status === 'A');
      const others = fastRaw.filter((e) => e.status !== 'D' && e.status !== 'A');
      const delByBlob = new Map<string, typeof deleted>();
      for (const d of deleted) {
        if (d.oldMode !== '160000') delByBlob.set(d.oldBlob, [...(delByBlob.get(d.oldBlob) ?? []), d]);
      }
      const addByBlob = new Map<string, typeof added>();
      for (const a of added) {
        if (a.newMode !== '160000') addByBlob.set(a.newBlob, [...(addByBlob.get(a.newBlob) ?? []), a]);
      }
      const usedDel = new Set<string>();
      const usedAdd = new Set<string>();
      const paired: ChangedPath[] = [];
      let ambiguousExact = false;
      for (const [blob, ds] of delByBlob) {
        const as = addByBlob.get(blob);
        if (as === undefined) continue;
        if (ds.length === 1 && as.length === 1 && ds[0] !== undefined && as[0] !== undefined) {
          usedDel.add(ds[0].path);
          usedAdd.add(as[0].path);
          paired.push({ before: ds[0].path, after: as[0].path, afterIsGitlink: false });
        } else {
          ambiguousExact = true;
          break;
        }
      }
      if (!ambiguousExact) {
        const remDel = deleted.filter((d) => !usedDel.has(d.path));
        const remAdd = added.filter((a) => !usedAdd.has(a.path));
        let disjointSizes = remDel.length === 0 || remAdd.length === 0;
        if (!disjointSizes && remDel.length <= 8 && remAdd.length <= 8) {
          const delTexts = await Promise.all(remDel.map((d) =>
            d.oldMode === '160000' ? Promise.resolve(undefined) : tryReadLooseCommitFileUtf8(worktreeRoot, baseSha, d.path)));
          const addTexts = await Promise.all(remAdd.map((a) =>
            a.newMode === '160000' ? Promise.resolve(undefined) : tryReadLooseCommitFileUtf8(worktreeRoot, headSha, a.path)));
          if (
            delTexts.every((s): s is string => s !== undefined && s.length > 0 && !s.includes('\0'))
            && addTexts.every((s): s is string => s !== undefined && s.length > 0 && !s.includes('\0'))
          ) {
            const gitChunks = (text: string): readonly string[] => text.match(/[^\n]{0,63}\n|[^\n]{1,64}/g) ?? [];
            disjointSizes = delTexts.every((dt) => {
              const ds = Buffer.byteLength(dt, 'utf8');
              const dChunkSet = ds <= 4096 && !dt.includes('\r') ? new Set(gitChunks(dt)) : undefined;
              return addTexts.every((at) => {
                const as = Buffer.byteLength(at, 'utf8');
                if (Math.min(ds, as) * 2 < Math.max(ds, as)) return true;
                if (dChunkSet !== undefined && as <= 4096 && !at.includes('\r')) {
                  return !gitChunks(at).some((chunk) => dChunkSet.has(chunk));
                }
                return false;
              });
            });
          }
        }
        if (disjointSizes) {
          return [
            ...others.map((entry): ChangedPath => ({
              before: entry.path,
              after: entry.path,
              afterIsGitlink: entry.newMode === '160000',
            })),
            ...paired,
            ...remDel.map((d): ChangedPath => ({ before: d.path })),
            ...remAdd.map((a): ChangedPath => ({ after: a.path, afterIsGitlink: a.newMode === '160000' })),
          ];
        }
      }
    }
  }
  const output = await execGit(worktreeRoot, [
    'diff', '--raw', '-z', '--find-renames', '--ignore-submodules=none', '--end-of-options', range, '--',
  ]);
  const entries = output.split('\0');
  const changes: ChangedPath[] = [];
  for (let index = 0; index < entries.length - 1;) {
    const metadata = entries[index++] ?? '';
    const [, mode, status] = /^:\d{6} (\d{6}) [a-f0-9]+ [a-f0-9]+ ([A-Z])\d*$/.exec(metadata) ?? [];
    const name = entries[index++];
    if (!name || !status) throw new Error('Invalid Git raw diff output');
    const afterIsGitlink = mode === '160000';
    if (status === 'R' || status === 'C') {
      const after = entries[index++];
      if (!after) throw new Error('Git rename has no destination');
      changes.push({ before: name, after, afterIsGitlink });
    } else if (status === 'A') {
      changes.push({ after: name, afterIsGitlink });
    } else if (status === 'D') {
      changes.push({ before: name });
    } else {
      changes.push({ before: name, after: name, afterIsGitlink });
    }
  }
  return changes;
}

export async function readRevisionFile(worktreeRoot: string, sha: string, path: string | undefined): Promise<string> {
  if (path === undefined) return '';
  const fast = await tryReadLooseCommitFileUtf8(worktreeRoot, sha, path);
  if (fast !== undefined) return fast;
  return execGit(worktreeRoot, ['show', `${sha}:${path}`]);
}

type TypeScriptCompiler = typeof ts;
let cachedTs: TypeScriptCompiler | undefined;
async function loadTypeScript(): Promise<TypeScriptCompiler> {
  cachedTs ??= (await import('typescript')).default;
  return cachedTs;
}

function hasRuntimeSkip(tsCompiler: TypeScriptCompiler, callback: ts.ArrowFunction | ts.FunctionExpression): boolean {
  const context = callback.parameters[0]?.name;
  const names = new Set(['t', 'context']);
  if (context !== undefined && tsCompiler.isIdentifier(context)) names.add(context.text);
  const visit = (node: ts.Node): boolean => {
    if (tsCompiler.isCallExpression(node) && tsCompiler.isPropertyAccessExpression(node.expression)) {
      const { expression, name } = node.expression;
      if (name.text === 'skip' && tsCompiler.isIdentifier(expression) && names.has(expression.text)) return true;
    }
    return tsCompiler.forEachChild(node, (child) => visit(child) || undefined) === true;
  };
  return visit(callback.body);
}

const disabledTestModifiers = new Set(['skip', 'todo', 'only']);
const testFunctions = new Set(['test', 'it', 'describe', 'suite']);

function isDisablingLiteral(tsCompiler: TypeScriptCompiler, value: ts.Expression): boolean {
  if (tsCompiler.isParenthesizedExpression(value) || tsCompiler.isAsExpression(value) || tsCompiler.isSatisfiesExpression(value)
    || tsCompiler.isTypeAssertionExpression(value) || tsCompiler.isNonNullExpression(value)) {
    return isDisablingLiteral(tsCompiler, value.expression);
  }
  return value.kind === tsCompiler.SyntaxKind.TrueKeyword || tsCompiler.isStringLiteralLike(value) || tsCompiler.isTemplateExpression(value);
}

function testOptionsDisable(tsCompiler: TypeScriptCompiler, argument: ts.Expression): boolean {
  return tsCompiler.isObjectLiteralExpression(argument) && argument.properties.some((property) =>
    tsCompiler.isPropertyAssignment(property) && ['skip', 'todo'].includes(propertyName(tsCompiler, property.name) ?? '')
    && isDisablingLiteral(tsCompiler, property.initializer));
}

function testCases(tsCompiler: TypeScriptCompiler, path: string, contents: string): { runnable: string[]; disabled: string[] } {
  const runnable: string[] = [];
  const disabled: string[] = [];
  const file = tsCompiler.createSourceFile(path, contents, tsCompiler.ScriptTarget.Latest);
  const visit = (node: ts.Node, enclosingRuns: boolean): void => {
    let runs = enclosingRuns;
    if (tsCompiler.isCallExpression(node)) {
      let callee = node.expression;
      const modifiers: string[] = [];
      while (tsCompiler.isPropertyAccessExpression(callee)) {
        modifiers.push(callee.name.text);
        callee = callee.expression;
      }
      if (tsCompiler.isIdentifier(callee) && testFunctions.has(callee.text)) {
        const title = node.arguments[0];
        const name = title === undefined ? callee.text : tsCompiler.isStringLiteralLike(title) ? title.text : title.getText(file);
        const isTest = callee.text === 'test' || callee.text === 'it';
        const invalid = modifiers.some((modifier) => disabledTestModifiers.has(modifier))
          || node.arguments.some((argument) => testOptionsDisable(tsCompiler, argument))
          || (isTest && node.arguments.some((arg) => (tsCompiler.isArrowFunction(arg) || tsCompiler.isFunctionExpression(arg)) && hasRuntimeSkip(tsCompiler, arg)));
        if (invalid) disabled.push(name);
        runs = runs && !invalid;
        if (isTest && runs) runnable.push(name);
      }
    }
    tsCompiler.forEachChild(node, (child) => visit(child, runs));
  };
  visit(file, true);
  return { runnable, disabled };
}

function removedEntries(before: readonly string[], after: readonly string[]): string[] {
  const available = new Map<string, number>();
  for (const entry of after) available.set(entry, (available.get(entry) ?? 0) + 1);
  return before.filter((entry) => {
    const count = available.get(entry) ?? 0;
    if (count === 0) return true;
    available.set(entry, count - 1);
    return false;
  });
}

const testFile = /\.(?:test|spec)\.[^/]+$/;
const suppression = /\beslint-disable\b|@ts-(?:ignore|expect-error|nocheck)\b/;
const scriptFile = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const tsconfigFile = /^tsconfig[^/]*\.json$/;
const policyFile = /^(?:\.svega\.json|svega-pack\.json|\.dependency-cruiser\..+)$/;
const workflowFile = /^\.github\/workflows\//;
const selfGateScriptFile = /^scripts\/self-gate\.[^/]+$/;
const testRunnerScriptFile = /^scripts\/run-tests\.[^/]+$/;

function isPolicyFile(path: string): boolean {
  const name = basename(path);
  return policyFile.test(name) || tsconfigFile.test(name) || selfGateScriptFile.test(path) || isTestBudgetBaselinePath(path);
}

export function isGateConfigPath(path: string): boolean {
  return isPolicyFile(path) || isCheckFile(path) || testRunnerScriptFile.test(path) || path.startsWith('.github/actions/');
}
const policyCollections = new Set([
  'checks', 'rules', 'requiredChecks', 'requiredRules', 'forbidden', 'allowed',
  'blockedCommands', 'protectedPaths', 'reviewCriteria',
]);

function propertyName(tsCompiler: TypeScriptCompiler, node: ts.PropertyName | undefined): string | undefined {
  if (node !== undefined && (tsCompiler.isIdentifier(node) || tsCompiler.isStringLiteralLike(node))) return node.text;
  return undefined;
}

function ruleName(tsCompiler: TypeScriptCompiler, node: ts.Expression): string | undefined {
  if (tsCompiler.isStringLiteralLike(node)) return node.text;
  if (!tsCompiler.isObjectLiteralExpression(node)) return undefined;
  for (const property of node.properties) {
    if (!tsCompiler.isPropertyAssignment(property)) continue;
    if (['id', 'name'].includes(propertyName(tsCompiler, property.name) ?? '') && tsCompiler.isStringLiteralLike(property.initializer)) {
      return property.initializer.text;
    }
  }
  return undefined;
}

function policySignals(tsCompiler: TypeScriptCompiler, path: string, contents: string): { weakened: string[]; enforced: string[] } {
  const weakened: string[] = [];
  const enforced: string[] = [];
  const source = path.endsWith('.json') ? `(${contents}\n)` : contents;
  const file = tsCompiler.createSourceFile(path, source, tsCompiler.ScriptTarget.Latest);
  const visit = (node: ts.Node, scope = ''): void => {
    if (tsCompiler.isPropertyAssignment(node)) {
      const name = propertyName(tsCompiler, node.name);
      const value = node.initializer;
      const setting = scope === '' ? name : `${scope}.${name}`;
      if ((name === 'disabled' && value.kind === tsCompiler.SyntaxKind.TrueKeyword)
        || (name === 'strict' && value.kind === tsCompiler.SyntaxKind.FalseKeyword)
        || (name === 'policyPreset' && tsCompiler.isStringLiteralLike(value) && value.text === 'off')) {
        weakened.push(`${setting}: ${tsCompiler.isStringLiteralLike(value) ? value.text : value.getText(file)}`);
      }
      if (name === 'required' && value.kind === tsCompiler.SyntaxKind.FalseKeyword) weakened.push(`${setting}: false`);
      if ((name === 'required' || name === 'strict') && value.kind === tsCompiler.SyntaxKind.TrueKeyword) {
        enforced.push(`${setting}: true`);
      }
      if (name !== undefined && policyCollections.has(name)) {
        const rules = tsCompiler.isArrayLiteralExpression(value) ? value.elements.map((element) => ruleName(tsCompiler, element) ?? element.getText(file))
          : tsCompiler.isObjectLiteralExpression(value) ? value.properties.map((property) => propertyName(tsCompiler, property.name)) : [];
        for (const rule of rules) {
          if (rule !== undefined) enforced.push(`${setting}/${rule}`);
        }
      }
      if (tsCompiler.isArrayLiteralExpression(value)) {
        value.elements.forEach((element, index) => visit(element, `${setting}/${ruleName(tsCompiler, element) ?? index}`));
      } else {
        visit(value, setting);
      }
      return;
    }
    tsCompiler.forEachChild(node, (child) => visit(child, scope));
  };
  visit(file);
  return { weakened, enforced };
}

const strictFamily = [
  'noImplicitAny', 'strictNullChecks', 'strictFunctionTypes', 'strictBindCallApply', 'strictPropertyInitialization',
  'noImplicitThis', 'alwaysStrict', 'useUnknownInCatchVariables',
];
const strictFlags = [
  'strict', ...strictFamily, 'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes',
  'noImplicitReturns', 'noFallthroughCasesInSwitch',
];

function configObject(tsCompiler: TypeScriptCompiler, path: string, source: string): Record<string, unknown> | undefined {
  if (source === '') return {};
  const result = tsCompiler.parseConfigFileTextToJson(path, source);
  const config: unknown = result.config;
  return result.error === undefined && isObject(config) ? config : undefined;
}

function stringEntries(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isString) : isString(value) ? [value] : [];
}

function tsconfigLoosening(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const oldOptions = isObject(before.compilerOptions) ? before.compilerOptions : {};
  const newOptions = isObject(after.compilerOptions) ? after.compilerOptions : {};
  const details = [];
  for (const flag of strictFlags) {
    const strictDefault = strictFamily.includes(flag);
    const oldValue = oldOptions[flag] ?? (strictDefault ? oldOptions.strict : undefined);
    const newValue = newOptions[flag] ?? (strictDefault ? newOptions.strict : undefined);
    if ((oldValue === true && newValue !== true) || (newOptions[flag] === false && oldOptions[flag] !== false)) {
      details.push(`Relaxed compilerOptions.${flag}`);
    }
  }
  for (const flag of ['skipLibCheck', 'noCheck']) {
    if (newOptions[flag] === true && oldOptions[flag] !== true) details.push(`Enabled compilerOptions.${flag}`);
  }
  details.push(...removedEntries(stringEntries(after.exclude), stringEntries(before.exclude)).map((entry) => `Added exclude: ${entry}`));
  for (const field of ['include', 'files']) {
    details.push(...removedEntries(stringEntries(before[field]), stringEntries(after[field])).map((entry) => `Removed ${field}: ${entry}`));
  }
  return details;
}

function isSafeTsconfigChange(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return Object.keys({ ...before, ...after }).every((field) => {
    const previous = before[field];
    const next = after[field];
    if (isDeepStrictEqual(previous, next)) return true;
    if (field === 'compilerOptions' && (previous === undefined || isObject(previous)) && isObject(next)) {
      const oldOptions = previous ?? {};
      return Object.keys({ ...oldOptions, ...next }).every((flag) =>
        isDeepStrictEqual(oldOptions[flag], next[flag]) || (strictFlags.includes(flag) && next[flag] === true));
    }
    if (field !== 'exclude' || !Array.isArray(previous) || !previous.every(isString)
      || !Array.isArray(next) || !next.every(isString)) return false;
    return next.length < previous.length && removedEntries(next, previous).length === 0;
  });
}

const packFields = ['packs', 'selectedPacks', 'extends'];
const presetStrength = ['off', 'standard', 'strict'];
const assuranceStrength = ['observed', 'enforced'];
const syntheticOrigin: PackOrigin = { packId: 'verdict-ledger', scope: 'repo', source: 'verdict-ledger' };

function asPolicyPreset(value: unknown): PolicyPreset {
  return value === 'off' || value === 'standard' || value === 'strict' ? value : 'standard';
}

function toSyntheticResolvedTestBudget(raw: Record<string, unknown>): ResolvedTestBudget | undefined {
  if (!isObject(raw.modes)) return undefined;
  const modes: Record<string, ResolvedModeBudget> = {};
  for (const [modeName, rawMode] of Object.entries(raw.modes)) {
    if (!isObject(rawMode)) continue;
    const unit: Partial<Record<CostMetric, number>> = {};
    if (isObject(rawMode.unit)) {
      for (const [k, v] of Object.entries(rawMode.unit)) {
        if (typeof v === 'number') unit[k as CostMetric] = v;
      }
    }
    const suite: Partial<Record<CostMetric, number>> = {};
    if (isObject(rawMode.suite)) {
      for (const [k, v] of Object.entries(rawMode.suite)) {
        if (typeof v === 'number') suite[k as CostMetric] = v;
      }
    }
    const req: Partial<Record<CostMetric, Assurance>> = {};
    if (isObject(rawMode.require)) {
      for (const [k, v] of Object.entries(rawMode.require)) {
        if (v === 'observed' || v === 'enforced') req[k as CostMetric] = v;
      }
    }
    const baseMode: ModeBudget = {
      ...(isString(rawMode.adapter) ? { adapter: rawMode.adapter as NonNullable<ModeBudget['adapter']> } : {}),
      ...(rawMode.existingCases === 'capped' || rawMode.existingCases === 'nonincreasing'
        ? { existingCases: rawMode.existingCases }
        : {}),
      ...(isObject(rawMode.require) ? { require: req as Readonly<Partial<Record<CostMetric, Assurance>>> } : {}),
      ...(isObject(rawMode.unit) ? { unit: unit as CostLimits } : {}),
      ...(isObject(rawMode.suite) ? { suite: suite as CostLimits } : {}),
    };
    modes[modeName] = {
      ...baseMode,
      origins: [syntheticOrigin],
      locked: raw.enforce === 'locked',
    };
  }
  return {
    version: 1,
    enforce: raw.enforce === 'locked' ? 'locked' : 'default',
    modes,
    origins: [syntheticOrigin],
  };
}

function testBudgetLoosening(
  before: unknown,
  after: unknown,
  beforePresetRaw?: unknown,
  afterPresetRaw?: unknown,
): string[] {
  if (!isObject(before)) return [];
  if (!isObject(after)) return ['Removed testBudget'];
  const details: string[] = [];
  if (before.enforce === 'locked' && after.enforce !== 'locked') {
    details.push(`Weakened testBudget.enforce: locked to ${isString(after.enforce) ? after.enforce : 'default'}`);
  }
  const oldModes = isObject(before.modes) ? before.modes : {};
  const newModes = isObject(after.modes) ? after.modes : {};
  for (const [modeName, rawOldMode] of Object.entries(oldModes)) {
    if (!Object.hasOwn(newModes, modeName) || !isObject(newModes[modeName])) {
      details.push(`Removed testBudget.modes.${modeName}`);
      continue;
    }
    if (!isObject(rawOldMode)) continue;
    const oldMode = rawOldMode;
    const newMode = newModes[modeName];
    if (isString(oldMode.adapter) && oldMode.adapter !== 'auto' && oldMode.adapter !== newMode.adapter) {
      details.push(`Modified testBudget.modes.${modeName}.adapter`);
    }
    if (oldMode.existingCases === 'nonincreasing' && newMode.existingCases !== 'nonincreasing') {
      details.push(`Weakened testBudget.modes.${modeName}.existingCases`);
    }
    const oldReq = isObject(oldMode.require) ? oldMode.require : {};
    const newReq = isObject(newMode.require) ? newMode.require : {};
    for (const [metric, prevAssurance] of Object.entries(oldReq)) {
      if (!isString(prevAssurance)) continue;
      const nextAssurance = newReq[metric];
      if (!isString(nextAssurance)) {
        details.push(`Removed testBudget.modes.${modeName}.require.${metric}`);
      } else if (assuranceStrength.indexOf(prevAssurance) > assuranceStrength.indexOf(nextAssurance)) {
        details.push(`Weakened testBudget.modes.${modeName}.require.${metric}: ${prevAssurance} to ${nextAssurance}`);
      }
    }
    for (const bucket of ['unit', 'suite'] as const) {
      const oldLimits = isObject(oldMode[bucket]) ? oldMode[bucket] : {};
      const newLimits = isObject(newMode[bucket]) ? newMode[bucket] : {};
      for (const [metric, prevLimit] of Object.entries(oldLimits)) {
        if (typeof prevLimit !== 'number') continue;
        const nextLimit = newLimits[metric];
        if (typeof nextLimit !== 'number') {
          details.push(`Removed testBudget.modes.${modeName}.${bucket}.${metric}`);
        } else if (nextLimit > prevLimit) {
          details.push(`Raised testBudget.modes.${modeName}.${bucket}.${metric}: ${prevLimit} to ${nextLimit}`);
        }
      }
    }
  }

  const oldResolved = toSyntheticResolvedTestBudget(before);
  const newResolved = toSyntheticResolvedTestBudget(after);
  if (oldResolved !== undefined && newResolved !== undefined) {
    const oldEff = resolveEffectiveModeBudgets({ testBudget: oldResolved }, asPolicyPreset(beforePresetRaw));
    const newEff = resolveEffectiveModeBudgets({ testBudget: newResolved }, asPolicyPreset(afterPresetRaw));
    for (const [modeName, oldEffMode] of Object.entries(oldEff)) {
      const newEffMode = newEff[modeName];
      if (newEffMode === undefined) continue;
      const rawOldMode = isObject(oldModes[modeName]) ? oldModes[modeName] : {};
      for (const bucket of ['unit', 'suite'] as const) {
        const rawOldBucket = isObject(rawOldMode[bucket]) ? rawOldMode[bucket] : {};
        const oldBucket = oldEffMode[bucket] ?? {};
        const newBucket = newEffMode[bucket] ?? {};
        for (const [metric, prevLimit] of Object.entries(oldBucket)) {
          if (typeof prevLimit !== 'number' || Object.hasOwn(rawOldBucket, metric)) continue;
          const nextLimit = newBucket[metric as CostMetric];
          if (typeof nextLimit === 'number' && nextLimit > prevLimit) {
            details.push(`Raised testBudget.modes.${modeName}.${bucket}.${metric}: ${prevLimit} to ${nextLimit}`);
          }
        }
      }
    }
  }

  return details;
}

function namedChecks(value: unknown): Map<string, string> {
  const checks = new Map<string, string>();
  if (Array.isArray(value)) {
    for (const check of value) {
      if (isObject(check) && isString(check.id)) checks.set(check.id, computeConfigHash(check));
    }
  }
  return checks;
}

function policyConfigLoosening(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const details = packFields.flatMap((field) =>
    removedEntries(stringEntries(before[field]), stringEntries(after[field])).map((entry) => `Removed ${field}/${entry}`));
  const oldTests = isObject(before.tests) ? before.tests : {};
  const newTests = isObject(after.tests) ? after.tests : {};
  for (const [name, definition] of Object.entries(oldTests)) {
    if (!Object.hasOwn(newTests, name)) details.push(`Removed tests/${name}`);
    else if (!isDeepStrictEqual(definition, newTests[name])) details.push(`Modified tests/${name}`);
  }
  const newChecks = namedChecks(after.checks);
  for (const [id, digest] of namedChecks(before.checks)) {
    if (newChecks.has(id) && newChecks.get(id) !== digest) details.push(`Modified checks/${id}`);
  }
  if (isString(before.policyPreset) && isString(after.policyPreset)
    && presetStrength.indexOf(before.policyPreset) > presetStrength.indexOf(after.policyPreset)) {
    details.push(`Weakened policyPreset: ${before.policyPreset} to ${after.policyPreset}`);
  }
  details.push(...testBudgetLoosening(before.testBudget, after.testBudget, before.policyPreset, after.policyPreset));
  return details;
}

function extractPinnedMaxConstants(tsCompiler: TypeScriptCompiler, path: string, source: string): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  if (source === '') return out;
  const file = tsCompiler.createSourceFile(path, source, tsCompiler.ScriptTarget.Latest);
  for (const stmt of file.statements) {
    if (!tsCompiler.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!tsCompiler.isIdentifier(decl.name) || !decl.name.text.startsWith('PINNED_MAX_')) continue;
      if (decl.initializer !== undefined && tsCompiler.isNumericLiteral(decl.initializer)) {
        const parsed = Number(decl.initializer.text);
        if (Number.isSafeInteger(parsed)) out.set(decl.name.text, parsed);
      }
    }
  }
  return out;
}

function selfGatePinLoosening(tsCompiler: TypeScriptCompiler, path: string, before: string, after: string): string[] {
  const oldPins = extractPinnedMaxConstants(tsCompiler, path, before);
  const newPins = extractPinnedMaxConstants(tsCompiler, path, after);
  const details: string[] = [];
  for (const [name, oldVal] of oldPins) {
    const newVal = newPins.get(name);
    if (newVal === undefined) {
      details.push(`Removed ${name}`);
    } else if (newVal > oldVal) {
      details.push(`Raised ${name}: ${oldVal} to ${newVal}`);
    }
  }
  return details;
}

async function baselinePolicyLoosening(
  root: string,
  base: string,
  head: string,
  change: ChangedPath,
  file: string,
): Promise<{ readonly finding?: GateLooseningFinding; readonly safeTightening: boolean }> {
  if (change.afterIsGitlink === true) {
    return {
      finding: { kind: 'policy-weakened', file, detail: 'Replaced test-budget baseline with gitlink' },
      safeTightening: false,
    };
  }
  const [baseLoaded, headLoaded] = await Promise.all([
    readRevisionTestBudgetBaseline(root, base),
    readRevisionTestBudgetBaseline(root, head),
  ]);
  if (headLoaded.kind === 'invalid') {
    return {
      finding: { kind: 'policy-weakened', file, detail: headLoaded.errors.join(', ') },
      safeTightening: false,
    };
  }
  if (baseLoaded.kind === 'present' && headLoaded.kind === 'absent') {
    return {
      finding: { kind: 'policy-weakened', file: baseLoaded.path, detail: 'Removed test-budget baseline' },
      safeTightening: false,
    };
  }
  if (baseLoaded.kind === 'present' && headLoaded.kind === 'present') {
    const details: string[] = [];
    if (baseLoaded.path !== headLoaded.path) {
      details.push(`Replaced test-budget baseline path: ${baseLoaded.path} to ${headLoaded.path}`);
    }
    details.push(...compareTestBudgetBaselines(baseLoaded.baseline, headLoaded.baseline));
    if (details.length > 0) {
      return {
        finding: { kind: 'policy-weakened', file, detail: details.join(', ') },
        safeTightening: false,
      };
    }
    return { safeTightening: change.before === change.after };
  }
  if (baseLoaded.kind === 'absent' && headLoaded.kind === 'present') {
    if (Object.keys(headLoaded.baseline.legacyUnits).length > 0) {
      return {
        finding: {
          kind: 'policy-weakened',
          file,
          detail: 'Added grandfathered legacyUnits exemptions without base baseline',
        },
        safeTightening: false,
      };
    }
    return { safeTightening: true };
  }
  return { safeTightening: false };
}

async function policyLoosening(
  root: string, base: string, head: string, change: ChangedPath,
): Promise<{ readonly finding?: GateLooseningFinding; readonly safeBaselineChange?: boolean }> {
  const beforePath = change.before !== undefined && isPolicyFile(change.before) ? change.before : undefined;
  const afterPath = change.after !== undefined && isPolicyFile(change.after) ? change.after : undefined;
  const file = afterPath ?? beforePath;
  if (file === undefined) return {};
  if ((beforePath !== undefined && isTestBudgetBaselinePath(beforePath))
    || (afterPath !== undefined && isTestBudgetBaselinePath(afterPath))) {
    const baselineRes = await baselinePolicyLoosening(root, base, head, change, file);
    return {
      ...(baselineRes.finding === undefined ? {} : { finding: baselineRes.finding }),
      safeBaselineChange: baselineRes.safeTightening,
    };
  }
  const [before, after] = await Promise.all([
    readRevisionFile(root, base, beforePath), readRevisionFile(root, head, afterPath),
  ]);
  const tsCompiler = await loadTypeScript();
  const oldPolicy = policySignals(tsCompiler, beforePath ?? file, before);
  const newPolicy = policySignals(tsCompiler, afterPath ?? file, after);
  const added = removedEntries(newPolicy.weakened, oldPolicy.weakened);
  const removed = removedEntries(oldPolicy.enforced, newPolicy.enforced);
  const details = [...added.map((entry) => `Added ${entry}`), ...removed.map((entry) => `Removed ${entry}`)];
  if (selfGateScriptFile.test(file)) {
    details.push(...selfGatePinLoosening(tsCompiler, file, before, after));
  }
  const oldConfig = file.endsWith('.json') ? configObject(tsCompiler, beforePath ?? file, before) : undefined;
  const newConfig = file.endsWith('.json') ? configObject(tsCompiler, afterPath ?? file, after) : undefined;
  if (tsconfigFile.test(basename(file))) {
    if (oldConfig !== undefined && newConfig !== undefined) details.push(...tsconfigLoosening(oldConfig, newConfig));
    if (details.length === 0 && before !== after && (beforePath !== afterPath || oldConfig === undefined
      || newConfig === undefined || !isSafeTsconfigChange(oldConfig, newConfig))) {
      return { finding: { kind: 'gate-config-modified', file, detail: 'Modified TypeScript compiler configuration' } };
    }
  } else if (oldConfig !== undefined && newConfig !== undefined) {
    details.push(...policyConfigLoosening(oldConfig, newConfig));
  }
  if (details.length > 0) return { finding: { kind: 'policy-weakened', file, detail: details.join(', ') } };
  return {};
}

function packageScripts(contents: string): Record<string, string> {
  if (!contents) return {};
  let manifest: unknown;
  try {
    manifest = JSON.parse(contents);
  } catch {
    return {};
  }
  if (!isObject(manifest) || !isObject(manifest.scripts)) return {};
  const scripts: Record<string, string> = {};
  for (const [name, command] of Object.entries(manifest.scripts)) {
    if (isString(command)) scripts[name] = command;
  }
  return scripts;
}

function referencedScriptNames(command: string, scripts: Readonly<Record<string, string>>): string[] {
  const names: string[] = [];
  const pattern = /\b(?:npm|pnpm|yarn|bun)\s+(?:(run(?:-script)?)\s+)?(?:'([^']+)'|"([^"]+)"|([a-zA-Z0-9:._-]+))/g;
  for (const match of command.matchAll(pattern)) {
    const explicitRun = match[1] !== undefined;
    const token = match[2] ?? match[3] ?? match[4];
    if (token === undefined) continue;
    const normalized = !explicitRun && token === 't' ? 'test' : token;
    if (Object.hasOwn(scripts, normalized)) names.push(normalized);
  }
  return names;
}

function packageCheckScripts(contents: string): Record<string, string> {
  const scripts = packageScripts(contents);
  if (!Object.hasOwn(scripts, 'check')) return {};
  const reachable: Record<string, string> = {};
  const queue = ['precheck', 'check', 'postcheck'];
  while (queue.length > 0) {
    const name = queue.shift();
    if (name === undefined || Object.hasOwn(reachable, name)) continue;
    const command = scripts[name];
    if (command === undefined) continue;
    reachable[name] = command;
    for (const hook of [`pre${name}`, `post${name}`]) {
      if (Object.hasOwn(scripts, hook) && !Object.hasOwn(reachable, hook)) queue.push(hook);
    }
    for (const target of referencedScriptNames(command, scripts)) {
      if (!Object.hasOwn(reachable, target)) queue.push(target);
    }
  }
  return Object.fromEntries(Object.entries(reachable).sort(([left], [right]) => left.localeCompare(right, 'en')));
}

function packageCheck(contents: string): string {
  return Object.values(packageCheckScripts(contents)).join('\n');
}

function checkCommands(script: string): string[] {
  return script.split(/&&|\|\||;|\r?\n/).map((part) => part.trim()).filter((part) => part !== '' && !part.startsWith('#'));
}

function workflowChecks(contents: string): string[] {
  const checks: string[] = [];
  let blockIndent: number | undefined;
  for (const line of contents.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (blockIndent !== undefined && indent > blockIndent) {
      checks.push(...checkCommands(line));
      continue;
    }
    blockIndent = undefined;
    const step = /^(\s*(?:-\s+)?)(run|uses):\s*(.*?)\s*$/.exec(line);
    if (step === null) continue;
    const value = step[3];
    if (value === undefined || value.startsWith('#')) continue;
    if (step[2] === 'uses') {
      checks.push(`uses: ${value.replace(/@\S+/, '')}`);
    } else if (/^[|>][+-]?(?:\s|$)/.test(value)) {
      blockIndent = step[1]?.length;
    } else {
      checks.push(...checkCommands(value.replace(/^(['"])(.*)\1$/, '$2')));
    }
  }
  return checks;
}

function checkSignals(path: string | undefined, contents: string): { commands: string[]; bypasses: string[] } {
  const workflow = path !== undefined && workflowFile.test(path);
  const script = workflow ? contents.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n') : packageCheck(contents);
  const bypasses = [...script.matchAll(/\|\|\s*true\b/g)].map(() => '|| true');
  if (workflow) {
    for (const match of script.matchAll(/^\s*(?:-\s+)?(continue-on-error:\s*true\b|if:\s*false\b)/gm)) {
      if (match[1] !== undefined) bypasses.push(match[1]);
    }
  }
  return { commands: workflow ? workflowChecks(script) : checkCommands(script), bypasses };
}

function isCheckFile(path: string): boolean {
  return basename(path) === 'package.json' || workflowFile.test(path);
}

async function checkLoosening(
  root: string, base: string, head: string, change: ChangedPath,
): Promise<GateLooseningFinding | undefined> {
  const beforePath = change.before !== undefined && isCheckFile(change.before) ? change.before : undefined;
  const afterPath = change.after !== undefined && isCheckFile(change.after) ? change.after : undefined;
  const file = afterPath ?? beforePath;
  if (file === undefined) return undefined;
  const [before, after] = await Promise.all([
    readRevisionFile(root, base, beforePath), readRevisionFile(root, head, afterPath),
  ]);
  const oldChecks = checkSignals(beforePath, before);
  const newChecks = checkSignals(afterPath, after);
  const added = removedEntries(newChecks.bypasses, oldChecks.bypasses);
  const removed = removedEntries(oldChecks.commands, newChecks.commands);
  const details = [...added.map((entry) => `Added ${entry}`), ...removed.map((entry) => `Removed ${entry}`)];
  return details.length === 0 ? undefined : { kind: 'check-disabled', file, detail: details.join(', ') };
}

async function unclassifiedGateChange(
  root: string, base: string, head: string, change: ChangedPath,
): Promise<GateLooseningFinding | undefined> {
  const beforePath = change.before !== undefined && isGateConfigPath(change.before) ? change.before : undefined;
  const afterPath = change.after !== undefined && isGateConfigPath(change.after) ? change.after : undefined;
  const file = afterPath ?? beforePath;
  if (file === undefined || (beforePath === afterPath && tsconfigFile.test(basename(file)))) return undefined;
  const [before, after] = await Promise.all([
    readRevisionFile(root, base, beforePath), readRevisionFile(root, head, afterPath),
  ]);
  if (beforePath === afterPath && before === after) return undefined;
  const oldCheck = beforePath !== undefined && basename(beforePath) === 'package.json'
    ? JSON.stringify(packageCheckScripts(before)) : '{}';
  const newCheck = afterPath !== undefined && basename(afterPath) === 'package.json'
    ? JSON.stringify(packageCheckScripts(after)) : '{}';
  if ([beforePath, afterPath].every((path) => path === undefined || basename(path) === 'package.json') && oldCheck === newCheck) {
    return undefined;
  }
  return { kind: 'gate-config-modified', file, detail: 'Modified gate or CI configuration' };
}

interface AddedLine {
  readonly number: number;
  readonly text: string;
}

function splitPatienceLines(text: string): readonly string[] | undefined {
  if (text === '') return [];
  if (text.length > 65_536 || text.includes('\0')) return undefined;
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function stripTrailingLf(line: string): string {
  return line.endsWith('\n') ? line.slice(0, -1) : line;
}

function computePatienceAddedLines(
  oldLines: readonly string[],
  newLines: readonly string[],
): AddedLine[] | undefined {
  if (oldLines.length > 512 || newLines.length > 512) return undefined;
  const out: AddedLine[] = [];
  const solve = (oStart: number, oEnd: number, nStart: number, nEnd: number, depth: number): boolean => {
    if (depth > 32) return false;
    let pO = oStart;
    let pN = nStart;
    while (pO < oEnd && pN < nEnd && oldLines[pO] === newLines[pN]) {
      pO += 1;
      pN += 1;
    }
    let sO = oEnd - 1;
    let sN = nEnd - 1;
    while (sO >= pO && sN >= pN && oldLines[sO] === newLines[sN]) {
      sO -= 1;
      sN -= 1;
    }
    if (pO > sO) {
      for (let idx = pN; idx <= sN; idx++) {
        const raw = newLines[idx];
        if (raw === undefined) return false;
        out.push({ number: idx + 1, text: stripTrailingLf(raw) });
      }
      return true;
    }
    if (pN > sN) return true;
    const oldCounts = new Map<string, { count: number; idx: number }>();
    for (let i = pO; i <= sO; i++) {
      const line = oldLines[i];
      if (line === undefined) return false;
      const prev = oldCounts.get(line);
      if (prev !== undefined) prev.count += 1;
      else oldCounts.set(line, { count: 1, idx: i });
    }
    const newCounts = new Map<string, { count: number; idx: number }>();
    let hasSharedLine = false;
    for (let j = pN; j <= sN; j++) {
      const line = newLines[j];
      if (line === undefined) return false;
      if (oldCounts.has(line)) hasSharedLine = true;
      const prev = newCounts.get(line);
      if (prev !== undefined) prev.count += 1;
      else newCounts.set(line, { count: 1, idx: j });
    }
    if (!hasSharedLine) {
      for (let idx = pN; idx <= sN; idx++) {
        const raw = newLines[idx];
        if (raw === undefined) return false;
        out.push({ number: idx + 1, text: stripTrailingLf(raw) });
      }
      return true;
    }
    const anchors: { readonly oldIdx: number; readonly newIdx: number }[] = [];
    let prevNewIdx = pN - 1;
    for (let i = pO; i <= sO; i++) {
      const line = oldLines[i];
      if (line === undefined) return false;
      const oInfo = oldCounts.get(line);
      const nInfo = newCounts.get(line);
      if (oInfo?.count === 1 && nInfo?.count === 1) {
        if (nInfo.idx <= prevNewIdx) return false;
        prevNewIdx = nInfo.idx;
        anchors.push({ oldIdx: i, newIdx: nInfo.idx });
      }
    }
    if (anchors.length === 0) return false;
    let curO = pO;
    let curN = pN;
    for (const anchor of anchors) {
      if (!solve(curO, anchor.oldIdx, curN, anchor.newIdx, depth + 1)) return false;
      curO = anchor.oldIdx + 1;
      curN = anchor.newIdx + 1;
    }
    return solve(curO, sO + 1, curN, sN + 1, depth + 1);
  };
  return solve(0, oldLines.length, 0, newLines.length, 0) ? out : undefined;
}

async function tryAddedLinesLoose(
  worktreeRoot: string,
  range: string,
  change: ChangedPath,
): Promise<AddedLine[] | undefined> {
  if (change.after === undefined) return [];
  const m = /^([0-9a-f]{40})\.\.([0-9a-f]{40})$/.exec(range);
  if (!m?.[1] || !m[2]) return undefined;
  const [, baseSha, headSha] = m;
  const newText = await tryReadLooseCommitFileUtf8(worktreeRoot, headSha, change.after);
  if (newText === undefined) return undefined;
  const newLines = splitPatienceLines(newText);
  if (newLines === undefined) return undefined;
  if (change.before === undefined) {
    return newLines.map((raw, idx) => ({ number: idx + 1, text: stripTrailingLf(raw) }));
  }
  const oldText = await tryReadLooseCommitFileUtf8(worktreeRoot, baseSha, change.before);
  if (oldText === undefined) return undefined;
  const oldLines = splitPatienceLines(oldText);
  if (oldLines === undefined) return undefined;
  return computePatienceAddedLines(oldLines, newLines);
}

async function addedLines(worktreeRoot: string, range: string, change: ChangedPath): Promise<AddedLine[]> {
  if (change.after === undefined) return [];
  const fast = await tryAddedLinesLoose(worktreeRoot, range, change);
  if (fast !== undefined) return fast;
  const paths = [...new Set([change.before, change.after].filter(isString))];
  const patch = await execGit(worktreeRoot, [
    '-c', 'diff.interHunkContext=0', '-c', 'diff.suppressBlankEmpty=false',
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color',
    '--find-renames', '--unified=0', '--output-indicator-new=+', range, '--', ...paths,
  ]);
  const lines: AddedLine[] = [];
  let number: number | undefined;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) number = undefined;
    const hunk = /^@@ -\S+ \+(\d+)/.exec(line)?.[1];
    if (hunk !== undefined) number = Number(hunk);
    else if (number !== undefined && line.startsWith('+')) lines.push({ number: number++, text: line.slice(1) });
    else if (number !== undefined && line.startsWith(' ')) number++;
  }
  return lines;
}

function commentLines(tsCompiler: TypeScriptCompiler, path: string, source: string): Map<number, string> {
  const file = tsCompiler.createSourceFile(path, source, tsCompiler.ScriptTarget.Latest, true);
  const comments = new Map<number, number>();
  const jsxText: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (tsCompiler.isJSDoc(node)) return;
    if (node.kind === tsCompiler.SyntaxKind.JsxText) {
      jsxText.push(node);
      return;
    }
    for (const { pos, end } of [
      ...tsCompiler.getLeadingCommentRanges(source, node.pos) ?? [],
      ...tsCompiler.getTrailingCommentRanges(source, node.end) ?? [],
    ]) comments.set(pos, end);
    node.getChildren(file).forEach(visit);
  };
  visit(file);
  for (const pos of comments.keys()) {
    if (jsxText.some((text) => pos >= text.pos && pos < text.end)) comments.delete(pos);
  }
  const lines = new Map<number, string>();
  let offset = 0;
  let number = 1;
  for (const [pos, end] of [...comments].sort(([left], [right]) => left - right)) {
    number += source.slice(offset, pos).split('\n').length - 1;
    offset = pos;
    for (const [index, text] of source.slice(pos, end).split('\n').entries()) {
      lines.set(number + index, `${lines.get(number + index) ?? ''} ${text}`);
    }
  }
  return lines;
}

async function addedDirectives(
  worktreeRoot: string, range: string, head: string, change: ChangedPath,
): Promise<string[]> {
  const candidates = (await addedLines(worktreeRoot, range, change)).filter(({ text }) => suppression.test(text));
  if (change.after === undefined || candidates.length === 0) return [];
  const comments = scriptFile.test(change.after)
    ? commentLines(await loadTypeScript(), change.after, await readRevisionFile(worktreeRoot, head, change.after))
    : undefined;
  return candidates.flatMap(({ number, text }) =>
    suppression.exec(comments === undefined ? text : comments.get(number) ?? '')?.[0] ?? []);
}

export async function detectGateLoosening(
  worktreeRoot: string, baseRef: string, headRef = 'HEAD', options?: { readonly verifiedCommits?: boolean },
): Promise<readonly GateLooseningFinding[]> {
  const [base, head] = options?.verifiedCommits
    ? [baseRef, headRef]
    : await Promise.all([resolveCommit(worktreeRoot, baseRef), resolveCommit(worktreeRoot, headRef)]);
  if (base === head) return [];
  const cacheKey = await commitPairCacheKey(worktreeRoot, base, head);
  if (cacheKey !== undefined) {
    const cached = gateLooseningCache.get(cacheKey);
    if (cached !== undefined) return [...cached];
  }
  const fastRaw = await tryDiffLooseRawEntries(worktreeRoot, base, head, { allowGitlinks: true });
  let knownCleanOfSuppressions = false;
  if (fastRaw !== undefined) {
    if (fastRaw.length === 0) {
      if (cacheKey !== undefined) rememberBounded(gateLooseningCache, cacheKey, []);
      return [];
    }
    let cleanOfSuppressions = true;
    for (const entry of fastRaw) {
      if (entry.status === 'D') continue;
      const text = await tryReadLooseBlobUtf8ByOid(worktreeRoot, entry.newBlob);
      if (text === undefined || suppression.test(text)) {
        cleanOfSuppressions = false;
        break;
      }
    }
    knownCleanOfSuppressions = cleanOfSuppressions;
    const touchesSensitivePath = fastRaw.some((entry) => testFile.test(entry.path) || isGateConfigPath(entry.path));
    if (!touchesSensitivePath && cleanOfSuppressions) {
      if (cacheKey !== undefined) rememberBounded(gateLooseningCache, cacheKey, []);
      return [];
    }
  }
  const range = `${base}..${head}`;
  const findings: GateLooseningFinding[] = [];
  const removedTests = new Map<string, string[]>();
  const newlyDisabledTests = new Map<string, string[]>();
  let addedTests: string[] = [];
  const changes = await changedPaths(worktreeRoot, range);
  let mayContainSuppression = !knownCleanOfSuppressions && changes.some((c) => c.after !== undefined);
  if (mayContainSuppression && fastRaw === undefined && changes.filter((c) => c.after !== undefined).length > 1) {
    const combinedPatch = await execGit(worktreeRoot, [
      '-c', 'diff.interHunkContext=0', '-c', 'diff.suppressBlankEmpty=false',
      'diff', '--no-ext-diff', '--no-textconv', '--no-color',
      '--find-renames', '--unified=0', '--output-indicator-new=+', range, '--',
    ]);
    mayContainSuppression = suppression.test(combinedPatch);
  }
  for (const change of changes) {
    const policyRes = await policyLoosening(worktreeRoot, base, head, change);
    const weakened = policyRes.finding;
    if (weakened !== undefined) findings.push(weakened);
    const disabled = await checkLoosening(worktreeRoot, base, head, change);
    if (disabled !== undefined) findings.push(disabled);
    if (weakened === undefined && disabled === undefined && policyRes.safeBaselineChange !== true) {
      const modified = await unclassifiedGateChange(worktreeRoot, base, head, change);
      if (modified !== undefined) findings.push(modified);
    }
    if (mayContainSuppression && change.after !== undefined) {
      const directives = await addedDirectives(worktreeRoot, range, head, change);
      if (directives.length > 0) {
        findings.push({ kind: 'new-suppression', file: change.after, detail: `Added ${[...new Set(directives)].join(', ')}` });
      }
    }
    const beforeTest = change.before !== undefined && testFile.test(change.before) ? change.before : undefined;
    const afterTest = change.after !== undefined && testFile.test(change.after) ? change.after : undefined;
    if (afterTest === undefined) {
      if (beforeTest !== undefined) findings.push({ kind: 'deleted-test', file: beforeTest, detail: 'Deleted test file' });
      continue;
    }
    const [before, after] = await Promise.all([
      readRevisionFile(worktreeRoot, base, beforeTest), readRevisionFile(worktreeRoot, head, afterTest),
    ]);
    const tsCompiler = await loadTypeScript();
    const oldCases = testCases(tsCompiler, beforeTest ?? afterTest, before);
    const newCases = testCases(tsCompiler, afterTest, after);
    removedTests.set(afterTest, removedEntries(oldCases.runnable, newCases.runnable));
    addedTests.push(...removedEntries(newCases.runnable, oldCases.runnable));
    newlyDisabledTests.set(afterTest, removedEntries(newCases.disabled, oldCases.disabled));
  }
  for (const [file, cases] of removedTests) {
    const removed = [...new Set([...removedEntries(cases, addedTests), ...newlyDisabledTests.get(file) ?? []])];
    addedTests = removedEntries(addedTests, cases);
    if (removed.length > 0) {
      findings.push({ kind: 'deleted-test', file, detail: `Removed test cases: ${removed.join(', ')}` });
    }
  }
  if (cacheKey !== undefined) rememberBounded(gateLooseningCache, cacheKey, [...findings]);
  return findings;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isFinding(value: unknown): value is GateLooseningFinding {
  return isObject(value) && isString(value.file) && isString(value.detail)
    && (value.kind === 'deleted-test' || value.kind === 'new-suppression'
      || value.kind === 'policy-weakened' || value.kind === 'check-disabled' || value.kind === 'gate-config-modified');
}

function isCountersign(value: unknown): value is CountersignRecord {
  return isObject(value) && [value.signedBy, value.signedAt, value.reason, value.verifierProofRef, value.patchId].every(isString)
    && [value.prRef, value.baseSha, value.headSha, value.deltaFingerprint, value.receiptDigest, value.signature].every(isOptionalString);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || isString(value);
}

function isMetrics(value: unknown): value is ExecutionCostMetrics {
  return isObject(value) && typeof value.durationMs === 'number' && typeof value.attempts === 'number'
    && [value.model, value.runId, value.missionJobKey, value.recordedAt].every(isOptionalString)
    && (value.role === undefined || value.role === 'owner' || value.role === 'verifier')
    && (value.decision === undefined || isDecision(value.decision))
    && [value.estimatedCostUsd, value.inputTokens, value.outputTokens]
      .every((metric) => metric === undefined || typeof metric === 'number');
}

function isDecision(value: unknown): value is VerdictRecord['decision'] {
  return value === 'pass' || value === 'pass-notes' || value === 'fail';
}

function isRejectionHistory(value: unknown): value is readonly RejectedChange[] {
  return Array.isArray(value) && value.length > 0 && value.every(isRejectedChange);
}

function isVerdict(value: unknown): value is VerdictRecord {
  return isObject(value)
    && [value.prRef, value.headSha, value.baseSha, value.patchId, value.ownerId, value.verifierId,
      value.summary, value.gateSummary, value.recordedAt].every(isString)
    && [value.deltaFingerprint, value.policyHash, value.runId, value.receiptDigest, value.signature].every(isOptionalString)
    && (value.testBudgetDigest === undefined || (isString(value.testBudgetDigest) && /^[0-9a-f]{64}$/.test(value.testBudgetDigest)))
    && (value.approvalId === undefined || isApprovalId(value.approvalId))
    && isDecision(value.decision)
    && Array.isArray(value.liveEvidence) && value.liveEvidence.every(isString)
    && Array.isArray(value.gateLoosening) && value.gateLoosening.every(isFinding)
    && (value.exception === undefined || isExceptionReceipt(value.exception))
    && (value.countersign === undefined || isCountersign(value.countersign))
    && (value.attemptsHistory === undefined || (Array.isArray(value.attemptsHistory) && value.attemptsHistory.every(isMetrics)))
    && (value.rejectionHistory === undefined || isRejectionHistory(value.rejectionHistory))
    && (value.metrics === undefined || isMetrics(value.metrics))
    && value.retired === undefined
    && value.scopeBound === undefined;
}

export function defaultVerdictLedgerPath({ evidenceDir }: Pick<CachePaths, 'evidenceDir'>): string {
  return join(evidenceDir, 'verdicts.json');
}

export async function loadVerdictLedger(ledgerPath: string): Promise<readonly VerdictRecord[]> {
  const records = await readJsonIfExists(ledgerPath);
  if (records === undefined) return [];
  if (!Array.isArray(records) || !records.every(isVerdict)
    || new Set(records.map((record) => record.prRef)).size !== records.length) {
    throw new Error(`Invalid verdict ledger: ${ledgerPath}`);
  }
  return records;
}

async function withLedgerLock<T>(ledgerPath: string, operation: () => Promise<T>): Promise<T> {
  const lockDir = dirname(ledgerPath);
  const name = basename(ledgerPath);
  const deadline = performance.now() + 5_000;
  for (;;) {
    const epochBefore = readInProcessLockEpoch(lockDir, name);
    const lock = await acquireLock(lockDir, name).catch((error: unknown) => {
      if (error instanceof Error && / is held by PID \d+$/.test(error.message) && performance.now() < deadline) {
        return undefined;
      }
      throw error;
    });
    if (lock === undefined) {
      if (await waitForInProcessLockRelease(lockDir, name, epochBefore)) continue;
      await delay(10);
      continue;
    }
    try {
      return await operation();
    } finally {
      await releaseLock(lock);
    }
  }
}

export async function saveVerdictLedger(ledgerPath: string, records: readonly VerdictRecord[]): Promise<void> {
  await withLedgerLock(ledgerPath, () => writeJsonAtomic(ledgerPath, records));
}

export function legacyVerdictRootsPath(ledgerPath: string): string {
  return `${ledgerPath}.legacy-roots.json`;
}

async function loadLegacyVerdictRoots(path: string): Promise<readonly string[]> {
  const roots = await readJsonIfExists(path);
  if (roots === undefined) return [];
  if (!Array.isArray(roots) || !roots.every((root: unknown) => typeof root === 'string' && isAbsolute(root))) {
    throw new Error(`Invalid legacy verdict roots at ${path}`);
  }
  return roots;
}

function anyLegacyLedgerParentExists(legacyPaths: readonly { readonly ledger: string }[]): boolean {
  if (legacyPaths.length === 0) return false;
  const checkedParents = new Map<string, boolean>();
  for (const { ledger } of legacyPaths) {
    const genericDir = dirname(dirname(dirname(ledger)));
    let exists = checkedParents.get(genericDir);
    if (exists === undefined) {
      exists = statSync(genericDir, { throwIfNoEntry: false })?.isDirectory() === true;
      checkedParents.set(genericDir, exists);
    }
    if (exists) return true;
  }
  return false;
}

export async function loadSharedVerdictLedgerReadOnly(
  ledgerPath: string,
  legacyPaths: readonly { readonly root: string; readonly ledger: string }[],
): Promise<{ readonly records: readonly VerdictRecord[]; readonly legacyRoots: readonly string[] }> {
  const checkLegacy = anyLegacyLedgerParentExists(legacyPaths);
  const [records, legacyRoots, snapshots] = await Promise.all([
    loadVerdictLedger(ledgerPath),
    loadLegacyVerdictRoots(legacyVerdictRootsPath(ledgerPath)),
    checkLegacy
      ? Promise.all(legacyPaths.map(async ({ root, ledger }) => ({ root, records: await loadVerdictLedger(ledger) })))
      : Promise.resolve([] as { readonly root: string; readonly records: readonly VerdictRecord[] }[]),
  ]);
  const sourceRoots = snapshots.filter(({ records: entries }) => entries.length > 0).map(({ root }) => root);
  const legacy = snapshots.flatMap(({ records: entries }) => entries)
    .sort((left, right) => left.recordedAt.localeCompare(right.recordedAt));
  const byPr = new Map(legacy.map((record) => [verdictPrKey(record.prRef), record]));
  const existing = new Set(records.map(({ prRef }) => verdictPrKey(prRef)));
  const additions = [...byPr].filter(([prRef]) => !existing.has(prRef)).map(([, record]) => record);
  return {
    records: await markRetiredReviews(ledgerPath, [...records, ...additions]),
    legacyRoots: [...new Set([...legacyRoots, ...sourceRoots])],
  };
}

export async function loadSharedVerdictLedger(ledgerPath: string, legacyPaths: readonly { root: string; ledger: string }[]) {
  const snapshots = anyLegacyLedgerParentExists(legacyPaths)
    ? await Promise.all(legacyPaths.map(async ({ root, ledger }) => ({ root, records: await loadVerdictLedger(ledger) })))
    : [];
  const sourceRoots = snapshots.filter(({ records }) => records.length > 0).map(({ root }) => root);
  const legacy = snapshots.flatMap(({ records }) => records)
    .sort((left, right) => left.recordedAt.localeCompare(right.recordedAt));
  const byPr = new Map(legacy.map((record) => [verdictPrKey(record.prRef), record]));
  const missing = (records: readonly VerdictRecord[]) => {
    const existing = new Set(records.map(({ prRef }) => verdictPrKey(prRef)));
    return [...byPr].filter(([prRef]) => !existing.has(prRef)).map(([, record]) => record);
  };
  const rootsPath = legacyVerdictRootsPath(ledgerPath);
  const readState = () => Promise.all([loadVerdictLedger(ledgerPath), loadLegacyVerdictRoots(rootsPath)]);
  const [records, legacyRoots] = await readState();
  if (missing(records).length === 0 && sourceRoots.every((root) => legacyRoots.includes(root))) {
    return { records: await markRetiredReviews(ledgerPath, records), legacyRoots };
  }
  return withLedgerLock(ledgerPath, async () => {
    const [current, knownRoots] = await readState();
    const legacyRoots = [...new Set([...knownRoots, ...sourceRoots])];
    const additions = missing(current);
    const records = [...current, ...additions];
    if (legacyRoots.length > knownRoots.length) await writeJsonAtomic(rootsPath, legacyRoots);
    if (additions.length > 0) await writeJsonAtomic(ledgerPath, records);
    return { records: await markRetiredReviews(ledgerPath, records), legacyRoots };
  });
}

type VerdictInput = Omit<VerdictRecord, 'recordedAt' | 'rejectionHistory' | 'retired' | 'scopeBound'>;
type CountersignInput = Omit<CountersignRecord, 'signedAt'>;

export function computeVerdictReceiptDigest({
  prRef, baseSha, headSha, patchId, deltaFingerprint, policyHash, ownerId, verifierId,
  decision, summary, liveEvidence, gateSummary, gateLoosening, exception, testBudgetDigest, approvalId,
}: VerdictInput): string {
  return computeConfigHash({
    prRef, baseSha, headSha, patchId, deltaFingerprint, policyHash, ownerId, verifierId,
    decision, summary, liveEvidence, gateSummary, gateLoosening,
    ...(exception === undefined ? {} : { exception }),
    ...(testBudgetDigest === undefined ? {} : { testBudgetDigest }),
    ...(approvalId === undefined ? {} : { approvalId }),
  });
}

export function computeCountersignReceiptDigest({
  prRef, baseSha, headSha, patchId, deltaFingerprint, signedBy, reason, verifierProofRef,
}: CountersignInput): string {
  return computeConfigHash({ prRef, baseSha, headSha, patchId, deltaFingerprint, signedBy, reason, verifierProofRef });
}

type ReceiptFields = { readonly receiptDigest?: string; readonly signature?: string };
type ReceiptRole = 'verifier' | 'root';

function receiptSigningKey(role: ReceiptRole, authPolicy: VerdictAuthPolicy | undefined): string | undefined {
  return (role === 'verifier' ? authPolicy?.verifierSigningKey : authPolicy?.rootSigningKey) ?? authPolicy?.signingKey;
}

function receiptError(
  receipt: ReceiptFields, digest: string, role: ReceiptRole, authPolicy: VerdictAuthPolicy | undefined,
): string | undefined {
  if (receipt.receiptDigest !== undefined && receipt.receiptDigest !== digest) return 'Receipt digest does not match.';
  const key = receiptSigningKey(role, authPolicy);
  if (key === undefined && authPolicy?.requireSignedReceipts && role === 'root') {
    return 'Root signing key is required to verify countersign.';
  }
  if (key !== undefined || authPolicy?.requireSignedReceipts) {
    if (key === undefined || receipt.signature === undefined || !verifyReceiptSignature(digest, receipt.signature, key)) {
      return 'Receipt signature is missing or invalid.';
    }
  }
  return undefined;
}

function sealReceipt<T extends ReceiptFields>(
  receipt: T, digest: string, role: ReceiptRole, authPolicy: VerdictAuthPolicy | undefined,
): T {
  const key = receiptSigningKey(role, authPolicy);
  const signature = receipt.signature ?? (key === undefined ? undefined : signReceiptDigest(digest, key));
  const sealed = { ...receipt, receiptDigest: digest, ...(signature === undefined ? {} : { signature }) };
  const error = receiptError(sealed, digest, role, authPolicy);
  if (error !== undefined) throw new Error(error);
  return sealed;
}

function isAuthorized(id: string, authorized: readonly string[] | undefined): boolean {
  return authorized === undefined || authorized.length === 0 || authorized.includes(id.trim());
}

function verdictEvidenceError(record: VerdictInput): string | undefined {
  if (record.liveEvidence.some((entry) => entry.trim().length === 0)) return 'Verdict live evidence entries must be non-empty.';
  if (record.decision !== 'fail' && record.liveEvidence.length === 0) return 'A passing verdict requires live evidence.';
  return undefined;
}

function foldIdentity(id: string): string {
  return id.trim().toUpperCase().toLowerCase();
}

function exceptionBindingError(record: VerdictInput): string | undefined {
  const { exception } = record;
  const entries = record.gateSummary.split(',').map((entry) => entry.trim())
    .filter((entry) => entry.startsWith('policy:exception'));
  if (exception === undefined) return entries.length === 0 ? undefined : 'Policy exception has no receipt.';
  if (!isExceptionReceipt(exception)) return 'Policy exception receipt is invalid.';
  const summary = exceptionSummary(exception);
  if (!hasExceptionSummary(record.gateSummary, exception) || entries.some((entry) => entry !== summary)) {
    return 'Gate summary does not match the policy exception.';
  }
  const { taskId, ownerId, baseSha, headSha, policyHash } = exception.target;
  if (record.baseSha !== baseSha || record.headSha !== headSha || record.policyHash !== policyHash
    || record.ownerId !== ownerId || (record.prRef.startsWith('work:') && record.prRef !== `work:${taskId}`)) {
    return 'Policy exception belongs to another task, commit or policy.';
  }
  if (foldIdentity(record.verifierId) === foldIdentity(record.ownerId)) {
    return 'Policy exception requires a verifier other than its owner.';
  }
  if (foldIdentity(record.verifierId) === foldIdentity(exception.signedBy)) {
    return 'Policy exception requires a verifier other than its signer.';
  }
  return undefined;
}

function exceptionError(
  record: VerdictInput, authPolicy: VerdictAuthPolicy | undefined, now: string,
): string | undefined {
  const bindingError = exceptionBindingError(record);
  const { exception, decision } = record;
  if (bindingError !== undefined || exception === undefined || decision === 'fail') return bindingError;
  return taskExceptionValid(exception, exception.target, authPolicy, now)
    ? undefined : 'Policy exception is expired or lacks current Root authorization.';
}

function canCountersign(record: VerdictInput, countersign: CountersignInput): boolean {
  return countersign.patchId === record.patchId && countersign.verifierProofRef.trim().length > 0
    && countersign.signedBy.trim().length > 0 && countersign.signedBy.trim() !== record.ownerId.trim();
}

export function hasMatchingCountersign(record: VerdictInput, countersign: CountersignInput | undefined): boolean {
  return countersign !== undefined && canCountersign(record, countersign) && countersign.prRef === record.prRef
    && countersign.baseSha === record.baseSha && countersign.headSha === record.headSha
    && countersign.deltaFingerprint === record.deltaFingerprint;
}

function bindCountersign<T extends CountersignInput>(
  record: VerdictInput, countersign: T, authPolicy: VerdictAuthPolicy | undefined,
): T {
  const { prRef, baseSha, headSha, deltaFingerprint } = record;
  if (!canCountersign(record, countersign)
    || (countersign.prRef !== undefined && countersign.prRef !== prRef)
    || (countersign.baseSha !== undefined && countersign.baseSha !== baseSha)
    || (countersign.headSha !== undefined && countersign.headSha !== headSha)
    || (countersign.deltaFingerprint !== undefined && countersign.deltaFingerprint !== deltaFingerprint)) {
    throw new Error('Countersign must match the verdict, include verifier proof, and come from someone other than the author.');
  }
  if (!isAuthorized(countersign.signedBy, authPolicy?.authorizedRoots)) throw new Error('Countersign requires an authorized Root.');
  const bound = { ...countersign, prRef, baseSha, headSha, ...(deltaFingerprint === undefined ? {} : { deltaFingerprint }) };
  return sealReceipt(bound, computeCountersignReceiptDigest(bound), 'root', authPolicy);
}

export function checkVerdictValidity({
  record, currentHeadSha, currentPatchId, currentBaseSha, currentDeltaFingerprint, currentPolicyHash, authPolicy,
  requireCountersign = false,
}: {
  readonly record: VerdictRecord;
  readonly currentHeadSha: string;
  readonly currentPatchId: string;
  readonly currentBaseSha?: string;
  readonly currentDeltaFingerprint?: string;
  readonly currentPolicyHash?: string;
  readonly authPolicy?: VerdictAuthPolicy;
  readonly requireCountersign?: boolean;
}): { valid: boolean; carriedByPatchId: boolean; reason: string } {
  const invalid = (reason: string) => ({ valid: false, carriedByPatchId: false, reason });
  const sameHead = record.headSha === currentHeadSha;
  if (sameHead && currentBaseSha !== undefined && record.baseSha !== currentBaseSha) {
    return invalid('PR base changed for the same head commit. Fresh independent verification is required.');
  }
  if (record.decision === 'fail') return invalid('Independent verification failed.');
  if (record.retired === 'unsaved') return invalid('The task never saved this review. Fresh independent verification is required.');
  if (record.retired) return invalid('A later check run retired this review. Fresh independent verification is required.');
  if (!reviewCoversHead(record, currentHeadSha)) {
    return invalid('This review approved an over-limit scope for its reviewed commit only. Fresh independent verification is required.');
  }
  if (record.ownerId.trim() === record.verifierId.trim()) return invalid('Verdict requires an independent verifier.');
  if (!isAuthorized(record.verifierId, authPolicy?.authorizedVerifiers)) return invalid('Verdict requires an authorized verifier.');
  const evidenceError = verdictEvidenceError(record);
  if (evidenceError !== undefined) return invalid(evidenceError);
  const verdictReceiptError = receiptError(record, computeVerdictReceiptDigest(record), 'verifier', authPolicy);
  if (verdictReceiptError !== undefined) return invalid(`Verdict: ${verdictReceiptError}`);
  const policyExceptionError = exceptionError(record, authPolicy, new Date().toISOString());
  if (policyExceptionError !== undefined) return invalid(policyExceptionError);
  if (currentPolicyHash !== undefined && record.policyHash !== currentPolicyHash) {
    return invalid('Policy changed since verification. Fresh independent verification is required.');
  }
  if (currentDeltaFingerprint !== undefined && record.deltaFingerprint !== currentDeltaFingerprint) {
    return invalid('Patch changed. Fresh independent verification is required.');
  }
  if (requireCountersign || record.gateLoosening.length > 0 || record.countersign !== undefined) {
    const { countersign } = record;
    if (countersign === undefined || record.patchId !== currentPatchId || !hasMatchingCountersign(record, countersign)) {
      return invalid('Gate loosening requires a matching countersign for the current patch.');
    }
    if (!isAuthorized(countersign.signedBy, authPolicy?.authorizedRoots)) return invalid('Countersign requires an authorized Root.');
    const countersignReceiptError = receiptError(countersign, computeCountersignReceiptDigest(countersign), 'root', authPolicy);
    if (countersignReceiptError !== undefined) return invalid(`Countersign: ${countersignReceiptError}`);
  }
  if (record.exception !== undefined && (!sameHead || currentBaseSha !== record.baseSha
    || currentPolicyHash !== record.policyHash || currentPatchId !== record.patchId)) {
    return invalid('A policy exception never carries. Fresh independent verification is required.');
  }
  if (sameHead) {
    return { valid: true, carriedByPatchId: false, reason: 'Verdict matches the current head.' };
  }
  if (record.patchId !== currentPatchId) return invalid('Patch changed. Fresh independent verification is required.');
  if (currentDeltaFingerprint === undefined || currentPolicyHash === undefined) {
    return invalid('Verdict carry requires matching delta and policy evidence. Fresh independent verification is required.');
  }
  return { valid: true, carriedByPatchId: true, reason: 'Verdict carried by matching stable patch ID.' };
}

export function verdictMissionJobKey(record: VerdictRecord, attempt: ExecutionCostMetrics): string | undefined {
  if (attempt.missionJobKey !== undefined) return attempt.missionJobKey;
  const isCurrent = attempt === record.metrics || (attempt.runId !== undefined && attempt.runId === record.metrics?.runId);
  const runId = attempt.runId ?? (isCurrent ? record.runId : undefined);
  if (runId !== undefined && /^mission:[a-z0-9][a-z0-9-]{0,63}:[\s\S]+$/i.test(runId)) return runId;
  if (!isCurrent || !record.liveEvidence.some((entry) => /^tree:(?:[a-f\d]{40}|[a-f\d]{64})$/.test(entry))) return undefined;
  for (const entry of record.liveEvidence) {
    const legacy = /^mission:([a-z0-9][a-z0-9-]{0,63})\/([\s\S]+)$/i.exec(entry);
    if (legacy !== null) return `mission:${legacy[1]}:${legacy[2]}`;
  }
  return undefined;
}

function verificationAttempt(record: VerdictRecord, metrics: ExecutionCostMetrics): ExecutionCostMetrics {
  const missionJobKey = verdictMissionJobKey(record, metrics);
  return {
    ...metrics, runId: record.runId ?? metrics.runId ?? randomUUID(), role: 'verifier',
    decision: record.decision, recordedAt: record.recordedAt,
    ...(missionJobKey === undefined ? {} : { missionJobKey }),
  };
}

function retainVerificationAttempts(record: VerdictRecord, previous: VerdictRecord | undefined): VerdictRecord {
  const attempts = new Map<string | number, ExecutionCostMetrics>();
  const append = (entry: ExecutionCostMetrics, source: VerdictRecord): void => {
    const missionJobKey = verdictMissionJobKey(source, entry);
    const attempt = missionJobKey === undefined ? entry : { ...entry, missionJobKey };
    const key = missionJobKey ?? entry.runId ?? attempts.size;
    const existing = attempts.get(key);
    if (existing === undefined) attempts.set(key, attempt);
    else if (entry.estimatedCostUsd !== undefined && entry.estimatedCostUsd !== existing.estimatedCostUsd) {
      attempts.set(key, { ...existing, ...attempt });
    }
  };
  previous?.attemptsHistory?.forEach((entry) => append(entry, previous));
  if (previous?.metrics !== undefined && ![...attempts.values()].some((entry) => isDeepStrictEqual(entry, previous.metrics))) {
    append(verificationAttempt(previous, previous.metrics), previous);
  }
  record.attemptsHistory?.forEach((entry) => append(entry, record));
  if (record.metrics === undefined) return attempts.size === 0 ? record : { ...record, attemptsHistory: [...attempts.values()] };

  const metrics = verificationAttempt(record, record.metrics);
  append(metrics, record);
  return { ...record, metrics, attemptsHistory: [...attempts.values()] };
}

export type RejectionScope = {
  readonly candidate: RejectedChange;
  readonly taskId: string;
  readonly linkedPr?: number;
};

type PrRejectionScope = { readonly candidate: RejectedChange; readonly taskId?: never };
type ScopedRejection = RejectionScope | PrRejectionScope;

function rejectionHistoryKey(change: RejectedChange): string {
  return JSON.stringify([change.headSha, change.treeSha, change.deltaFingerprint]);
}

function retainRejectionHistory(
  record: VerdictRecord, previous: VerdictRecord | undefined, rejectionScope: ScopedRejection | undefined,
): VerdictRecord {
  const entries = new Map<string, RejectedChange>();
  previous?.rejectionHistory?.forEach((entry) => entries.set(rejectionHistoryKey(entry), entry));
  if (rejectionScope !== undefined && record.decision === 'fail') {
    entries.set(rejectionHistoryKey(rejectionScope.candidate), rejectionScope.candidate);
  }
  return entries.size === 0 ? record : { ...record, rejectionHistory: [...entries.values()] };
}

function hasRejectedIdentity(record: VerdictRecord, candidate: RejectedChange): boolean {
  return (record.decision === 'fail' && matchesRejectedChange(candidate, record))
    || record.rejectionHistory?.some((rejected) => matchesRejectedChange(candidate, rejected)) === true;
}

function hasRejectedScopedChange(
  records: readonly VerdictRecord[], prRef: string, scope: ScopedRejection,
): boolean {
  const keys = reviewScopeKeys(prRef, scope);
  return records.some((prior) => keys.has(verdictPrKey(prior.prRef)) && hasRejectedIdentity(prior, scope.candidate));
}

export function hasRejectedTaskChange(
  records: readonly VerdictRecord[], prRef: string, scope: RejectionScope,
): boolean {
  return hasRejectedScopedChange(records, prRef, scope);
}

export function pendingRuleApprovalsPath(ledgerPath: string): string {
  return join(dirname(ledgerPath), 'pending-rule-approvals.json');
}

type PendingApprovalFields = Omit<PendingRuleApproval, 'approvalDigest'>;

function computePendingApprovalDigest({
  prKey, ownerId, baseSha, headSha, treeSha, patchId, deltaFingerprint, gateLoosening, countersign,
}: PendingApprovalFields): string {
  return computeConfigHash({
    version: 1, prKey, ownerId, baseSha, headSha, treeSha, patchId, deltaFingerprint, gateLoosening,
    countersignDigest: countersign.receiptDigest,
  });
}

function isPendingRuleApproval(value: unknown): value is PendingRuleApproval {
  return isObject(value)
    && [value.prKey, value.prRef, value.ownerId, value.baseSha, value.headSha, value.treeSha, value.patchId,
      value.deltaFingerprint, value.approvalDigest].every(isString)
    && Array.isArray(value.gateLoosening) && value.gateLoosening.length > 0 && value.gateLoosening.every(isFinding)
    && isCountersign(value.countersign);
}

export async function loadPendingRuleApprovals(path: string): Promise<readonly PendingRuleApproval[]> {
  const stored = await readJsonIfExists(path);
  if (stored === undefined) return [];
  if (!isObject(stored) || stored.version !== 1 || !Array.isArray(stored.approvals)) {
    throw new Error(`Invalid pending rule approvals: ${path}`);
  }
  const { approvals } = stored;
  if (!approvals.every(isPendingRuleApproval) || new Set(approvals.map(({ prKey }) => prKey)).size !== approvals.length) {
    throw new Error(`Invalid pending rule approvals: ${path}`);
  }
  return approvals;
}

function writePendingRuleApprovals(path: string, approvals: readonly PendingRuleApproval[]): Promise<void> {
  return writeJsonAtomic(path, { version: 1, approvals });
}

export async function savePendingRuleApproval(
  ledgerPath: string,
  approval: Omit<PendingApprovalFields, 'prKey' | 'countersign'> & { readonly countersign: CountersignInput },
  authPolicy: VerdictAuthPolicy | undefined,
): Promise<PendingRuleApproval> {
  const { countersign } = approval;
  if (approval.gateLoosening.length === 0) throw new Error('No gate loosening detected on the current change.');
  if (countersign.signedBy.trim().length === 0 || countersign.signedBy.trim() === approval.ownerId.trim()) {
    throw new Error('Approval must come from someone other than the author.');
  }
  if (countersign.verifierProofRef.trim().length === 0) throw new Error('Approval requires a verifier proof.');
  if (!isAuthorized(countersign.signedBy, authPolicy?.authorizedRoots)) throw new Error('Approval requires an authorized Root.');
  const bound: CountersignInput = {
    ...countersign, patchId: approval.patchId, prRef: approval.prRef, baseSha: approval.baseSha,
    headSha: approval.headSha, deltaFingerprint: approval.deltaFingerprint,
  };
  const sealed = sealReceipt(
    { ...bound, signedAt: new Date().toISOString() }, computeCountersignReceiptDigest(bound), 'root', authPolicy,
  );
  const fields: PendingApprovalFields = { ...approval, prKey: verdictPrKey(approval.prRef), countersign: sealed };
  const stored: PendingRuleApproval = { ...fields, approvalDigest: computePendingApprovalDigest(fields) };
  const path = pendingRuleApprovalsPath(ledgerPath);
  await withLedgerLock(ledgerPath, async () => {
    const approvals = await loadPendingRuleApprovals(path);
    await writePendingRuleApprovals(path, [...approvals.filter(({ prKey }) => prKey !== stored.prKey), stored]);
  });
  return stored;
}

function consumablePendingApproval(
  approvals: readonly PendingRuleApproval[], record: VerdictInput, treeSha: string | undefined,
): PendingRuleApproval {
  const missing = 'Gate loosening requires a matching countersign from someone other than the author';
  const entry = approvals.find(({ prKey }) => prKey === verdictPrKey(record.prRef));
  if (entry === undefined) throw new Error(missing);
  if (entry.approvalDigest !== computePendingApprovalDigest(entry)) {
    throw new Error('Pending rule approval was modified. Run approve-rule-change --current again.');
  }
  if (treeSha === undefined || entry.ownerId.trim() !== record.ownerId.trim() || entry.baseSha !== record.baseSha
    || entry.headSha !== record.headSha || entry.treeSha !== treeSha || entry.patchId !== record.patchId
    || entry.deltaFingerprint !== record.deltaFingerprint || !isDeepStrictEqual(entry.gateLoosening, record.gateLoosening)) {
    throw new Error('Pending rule approval does not match this change. Run approve-rule-change --current again.');
  }
  const approver = entry.countersign.signedBy.trim();
  if (approver === record.ownerId.trim() || approver === record.verifierId.trim()) {
    throw new Error('Rule-change approver must differ from the reviewer.');
  }
  return entry;
}

async function persistVerdict(
  ledgerPath: string, record: VerdictInput, authPolicy: VerdictAuthPolicy | undefined,
  rejectionScope?: ScopedRejection, options: { readonly treeSha?: string } = {},
): Promise<VerdictRecord> {
  if (Object.hasOwn(record, 'rejectionHistory')) throw new TypeError('rejectionHistory is derived and cannot be supplied.');
  if (Object.hasOwn(record, 'retired')) throw new TypeError('retired is derived and cannot be supplied.');
  if (Object.hasOwn(record, 'scopeBound')) throw new TypeError('scopeBound is derived and cannot be supplied.');
  if (record.approvalId !== undefined && !isApprovalId(record.approvalId)) {
    throw new TypeError('approvalId must be a random UUID qualified by its task ID.');
  }
  if (record.ownerId.trim() === record.verifierId.trim()) throw new Error('A verdict requires an independent verifier');
  if (!isAuthorized(record.verifierId, authPolicy?.authorizedVerifiers)) throw new Error('Verdict requires an authorized verifier.');
  const evidenceError = verdictEvidenceError(record);
  if (evidenceError !== undefined) throw new Error(evidenceError);
  const needsPendingApproval = record.decision !== 'fail' && record.gateLoosening.length > 0 && record.countersign === undefined;
  const bound = record.countersign === undefined ? {} : { countersign: bindCountersign(record, record.countersign, authPolicy) };
  const treeSha = options.treeSha ?? rejectionScope?.candidate.treeSha;
  return withLedgerLock(ledgerPath, async () => {
    const records = await loadVerdictLedger(ledgerPath);
    if (rejectionScope !== undefined && record.decision !== 'fail'
      && hasRejectedScopedChange(records, record.prRef, rejectionScope)) {
      throw new Error('This change was already rejected. Modify the change and run checks again.');
    }
    const previous = records.find(({ prRef }) => prRef === record.prRef);
    const pendingPath = pendingRuleApprovalsPath(ledgerPath);
    const approvals = needsPendingApproval ? await loadPendingRuleApprovals(pendingPath) : [];
    const pending = needsPendingApproval ? consumablePendingApproval(approvals, record, treeSha) : undefined;
    const effective = pending !== undefined && previous === undefined && pending.countersign.prRef !== undefined
      ? { ...record, prRef: pending.countersign.prRef } : record;
    const countersign = pending === undefined ? bound : { countersign: bindCountersign(effective, pending.countersign, authPolicy) };
    const recordedAt = new Date().toISOString();
    const policyExceptionError = exceptionError(effective, authPolicy, recordedAt);
    if (policyExceptionError !== undefined) throw new Error(policyExceptionError);
    const sealed = sealReceipt(
      { ...effective, ...countersign, recordedAt }, computeVerdictReceiptDigest(effective), 'verifier', authPolicy,
    );
    const stored = retainRejectionHistory(retainVerificationAttempts(sealed, previous), previous, rejectionScope);
    await writeJsonAtomic(ledgerPath, [...records.filter((entry) => entry !== previous), stored]);
    if (pending !== undefined) {
      try {
        await writePendingRuleApprovals(pendingPath, approvals.filter((entry) => entry !== pending));
      } catch (error) {
        await writeJsonAtomic(ledgerPath, records);
        throw error;
      }
    }
    return stored;
  });
}

export async function recordVerdict(
  ledgerPath: string, record: VerdictInput, authPolicy?: VerdictAuthPolicy, options?: { readonly treeSha?: string },
): Promise<VerdictRecord> {
  return persistVerdict(ledgerPath, record, authPolicy, undefined, options);
}

function rejectedCandidate(
  record: { readonly headSha: string; readonly deltaFingerprint: string }, treeSha: string,
): RejectedChange {
  const candidate = { headSha: record.headSha, treeSha, deltaFingerprint: record.deltaFingerprint };
  if (!isRejectedChange(candidate)) throw new TypeError('Invalid rejected change');
  return candidate;
}

export async function recordStandaloneVerdict(
  ledgerPath: string,
  record: VerdictInput & { readonly deltaFingerprint: string },
  treeSha: string,
  authPolicy?: VerdictAuthPolicy,
): Promise<VerdictRecord> {
  return persistVerdict(ledgerPath, record, authPolicy, { candidate: rejectedCandidate(record, treeSha) });
}

export async function recordTaskVerdict(
  ledgerPath: string,
  record: VerdictInput & { readonly deltaFingerprint: string },
  context: { readonly taskId: string; readonly treeSha: string; readonly linkedPr?: number },
  authPolicy?: VerdictAuthPolicy,
): Promise<VerdictRecord> {
  const candidate = rejectedCandidate(record, context.treeSha);
  if (context.linkedPr !== undefined && (!Number.isSafeInteger(context.linkedPr) || context.linkedPr < 1)) {
    throw new TypeError('Invalid linked PR');
  }
  const linked = context.linkedPr === undefined ? {} : { linkedPr: context.linkedPr };
  return persistVerdict(ledgerPath, record, authPolicy, { candidate, taskId: context.taskId, ...linked });
}

export async function attachCountersign(
  ledgerPath: string, prRef: string, countersign: CountersignInput, authPolicy?: VerdictAuthPolicy,
): Promise<VerdictRecord> {
  return withLedgerLock(ledgerPath, async () => {
    const records = await loadVerdictLedger(ledgerPath);
    const record = records.find((entry) => entry.prRef === prRef);
    if (record === undefined) throw new Error(`No verdict for ${prRef}`);
    if (!isAuthorized(record.verifierId, authPolicy?.authorizedVerifiers)) throw new Error('Verdict requires an authorized verifier.');
    const error = verdictEvidenceError(record) ?? receiptError(record, computeVerdictReceiptDigest(record), 'verifier', authPolicy)
      ?? exceptionError(record, authPolicy, new Date().toISOString());
    if (error !== undefined) throw new Error(error);
    const signed = bindCountersign(record, { ...countersign, signedAt: new Date().toISOString() }, authPolicy);
    const stored = { ...record, countersign: signed };
    await writeJsonAtomic(ledgerPath, records.map((entry) => entry === record ? stored : entry));
    return stored;
  });
}
