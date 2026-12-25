import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readJsonIfExists } from '../core/cache.js';
import { execGit, tryReadLooseCommitTree } from '../core/git.js';
import { ambientEnv } from '../core/signing-env.js';
import {
  compareBudgetObservations, observationFromStructuralInventory, resolveEffectiveModeBudgets,
  type SuiteBudgetObservation,
} from '../core/test-budget.js';
import {
  compareTestBudgetBaselines, readRevisionTestBudgetBaseline, readWorkingTreeTestBudgetBaseline,
} from '../core/test-budget-baseline.js';
import {
  computeBaselineObservationCacheKey, computePortableTestBudgetPolicyDigest, createTestBudgetReceipt,
  readCachedBaselineObservation, readStoredTestBudgetReceipt, testBudgetReceiptFilePath,
  verifyTestBudgetReceipt, writeCachedBaselineObservation, writeStoredTestBudgetReceipt,
  type TestBudgetReceiptVerification,
} from '../core/test-budget-receipt.js';
import {
  collectRevisionTestInventory, collectWorkingTreeTestInventory, type TestInventorySnapshot,
} from '../core/test-inventory.js';
import type {
  CostMetric, ModeBudget, PackOrigin, ResolvedPolicySet, TestBudgetModeReceipt, TestBudgetReceipt,
} from '../types.js';
import { withCandidate } from './candidate.js';
import { observeNodeTestTree } from './test-budget-node.js';
import { parseDirectNodeTestInvocation, type DirectNodeTestLaunch } from './test-plan.js';

export interface CandidateTestBudgetOptions {
  readonly repoRoot: string;
  readonly cacheRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly ownerId: string;
  readonly verifierId: string;
  readonly signingKey?: string;
  readonly requireSignature?: boolean;
  readonly policy: Pick<ResolvedPolicySet, 'policyPreset' | 'testBudget' | 'tests'>;
  readonly isTrusted?: (origin: PackOrigin) => boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface CandidateTestBudgetResult {
  readonly valid: boolean;
  readonly candidateTreeSha: string;
  readonly policyDigest: string;
  readonly reasons: readonly string[];
  readonly receipt?: TestBudgetReceipt;
  readonly receiptPath?: string;
  readonly baselineCacheHits: readonly string[];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function foldIdentity(value: string): string {
  return value.trim().toUpperCase().toLowerCase();
}

async function resolveCommitTreeSha(repoRoot: string, commitSha: string): Promise<string> {
  const fast = await tryReadLooseCommitTree(repoRoot, commitSha);
  if (fast !== undefined) return fast;
  return (await execGit(repoRoot, ['--no-replace-objects', 'rev-parse', '--verify', `${commitSha}^{tree}`])).trim();
}

async function resolveModeDirectNodeLaunch(
  treeRoot: string,
  modeName: string,
  policy: Pick<ResolvedPolicySet, 'tests'>,
  isTrusted: ((origin: PackOrigin) => boolean) | undefined,
  env: NodeJS.ProcessEnv,
): Promise<
  | { readonly kind: 'untrusted'; readonly reason: string }
  | { readonly kind: 'node-test'; readonly command: string; readonly launch: DirectNodeTestLaunch }
  | { readonly kind: 'opaque'; readonly command: string }
> {
  const spec = Object.hasOwn(policy.tests, modeName) ? policy.tests[modeName] : undefined;
  if (spec !== undefined) {
    if (isTrusted !== undefined && !isTrusted(spec.origin)) {
      return { kind: 'untrusted', reason: `${modeName}: test command requires trust approval (${spec.origin.packId})` };
    }
    const launch = parseDirectNodeTestInvocation(spec.command, env);
    if (launch !== undefined) {
      return { kind: 'node-test', command: spec.command, launch };
    }
    return { kind: 'opaque', command: spec.command };
  }

  if (modeName !== 'unit') {
    return { kind: 'opaque', command: `unconfigured:${modeName}` };
  }

  const pkg = await readJsonIfExists(join(treeRoot, 'package.json'));
  const scripts = isRecord(pkg) && isRecord(pkg.scripts) ? pkg.scripts : undefined;
  const rawScript = scripts !== undefined && typeof scripts.test === 'string' ? scripts.test.trim() : undefined;
  if (rawScript !== undefined && rawScript !== '') {
    const scriptLaunch = parseDirectNodeTestInvocation(rawScript, env);
    if (scriptLaunch !== undefined) {
      return { kind: 'node-test', command: rawScript, launch: scriptLaunch };
    }
    return { kind: 'opaque', command: rawScript };
  }

  return {
    kind: 'node-test',
    command: 'node --test',
    launch: {
      executable: process.execPath,
      nodeArgs: ['--test'],
      explicitFiles: [],
      stdoutReporter: 'tap',
    },
  };
}

function validateCandidateIdentity(options: CandidateTestBudgetOptions): readonly string[] {
  const reasons: string[] = [];
  const owner = options.ownerId.trim();
  const verifier = options.verifierId.trim();
  if (owner === '' || verifier === '' || foldIdentity(owner) === foldIdentity(verifier)) {
    reasons.push('Owner and verifier must be two distinct named identities.');
  }
  const requireSig = options.requireSignature === true || options.signingKey !== undefined;
  if (requireSig && (options.signingKey === undefined || options.signingKey.trim() === '')) {
    reasons.push('A verifier signing key is required.');
  }
  return reasons;
}

export async function issueCandidateTestBudget(
  options: CandidateTestBudgetOptions & { readonly recoveryDigest?: string },
): Promise<CandidateTestBudgetResult> {
  const policyDigest = computePortableTestBudgetPolicyDigest(options.policy);
  const identityErrors = validateCandidateIdentity(options);
  if (identityErrors.length > 0) {
    return { valid: false, candidateTreeSha: '', policyDigest, reasons: identityErrors, baselineCacheHits: [] };
  }

  const effectiveModes = resolveEffectiveModeBudgets(options.policy, options.policy.policyPreset);
  const env: NodeJS.ProcessEnv = { ...(options.env ?? ambientEnv()), NODE_OPTIONS: undefined };
  const cacheRoot = resolve(options.cacheRoot);
  const baselineCacheHits: string[] = [];

  try {
    return await withCandidate({
      repoRoot: options.repoRoot,
      cacheRoot,
      baseSha: options.baseSha,
      headSha: options.headSha,
      trunkSha: options.trunkSha,
      materialize: true,
    }, async (candidate): Promise<CandidateTestBudgetResult> => {
      const candidateTreeSha = candidate.candidateTreeSha;
      const trunkTreeSha = await resolveCommitTreeSha(options.repoRoot, options.trunkSha);
      const [trunkBaseline, candBaseline] = await Promise.all([
        readRevisionTestBudgetBaseline(options.repoRoot, options.trunkSha),
        readWorkingTreeTestBudgetBaseline(candidate.repoRoot),
      ]);
      const baselineRatchetFailures: string[] = [];
      if (candBaseline.kind === 'invalid') {
        baselineRatchetFailures.push(...candBaseline.errors.map((e) => `${candBaseline.path}: ${e}`));
      } else if (trunkBaseline.kind === 'present' && candBaseline.kind === 'absent') {
        baselineRatchetFailures.push(`${trunkBaseline.path}: test-budget baseline cannot be deleted once established on trunk.`);
      } else if (trunkBaseline.kind === 'present' && candBaseline.kind === 'present') {
        if (trunkBaseline.path !== candBaseline.path) {
          baselineRatchetFailures.push(`${candBaseline.path}: test-budget baseline path changed from ${trunkBaseline.path}.`);
        }
        baselineRatchetFailures.push(
          ...compareTestBudgetBaselines(trunkBaseline.baseline, candBaseline.baseline).map((v) => `${candBaseline.path}: ${v}`),
        );
      } else if (trunkBaseline.kind === 'absent' && candBaseline.kind === 'present' && Object.keys(candBaseline.baseline.legacyUnits).length > 0) {
        baselineRatchetFailures.push(`${candBaseline.path}: new test-budget baseline cannot introduce grandfathered legacyUnits exemptions.`);
      }
      if (baselineRatchetFailures.length > 0) {
        return {
          valid: false,
          candidateTreeSha,
          policyDigest,
          reasons: baselineRatchetFailures,
          baselineCacheHits,
        };
      }
      const scratchParent = join(cacheRoot, 'test-budget', 'v1', 'scratch');
      await mkdir(scratchParent, { recursive: true, mode: 0o700 });
      const scratchRoot = await mkdtemp(join(scratchParent, 'run-'));

      try {
        const modeReceipts: Record<string, TestBudgetModeReceipt> = {};
        const failureReasons: string[] = [];

        for (const [modeName, modeBudget] of Object.entries(effectiveModes)) {
          const resolvedCand = await resolveModeDirectNodeLaunch(
            candidate.repoRoot, modeName, options.policy, options.isTrusted, env,
          );
          if (resolvedCand.kind === 'untrusted') {
            failureReasons.push(resolvedCand.reason);
            continue;
          }

          const configuredAdapter = modeBudget.adapter ?? 'auto';
          const canObserveNode = resolvedCand.kind === 'node-test'
            && (configuredAdapter === 'auto' || configuredAdapter === 'node-test');

          if (canObserveNode) {
            const cacheKey = computeBaselineObservationCacheKey({
              treeSha: trunkTreeSha,
              mode: modeName,
              command: resolvedCand.command,
              nodeVersion: process.version,
            });

            let trunkInventory: TestInventorySnapshot;
            let trunkObservation: SuiteBudgetObservation;

            const cachedBaseline = await readCachedBaselineObservation(cacheRoot, cacheKey, trunkTreeSha, modeName);
            if (cachedBaseline !== undefined) {
              baselineCacheHits.push(modeName);
              trunkInventory = cachedBaseline.inventory;
              trunkObservation = cachedBaseline.observation;
            } else {
              const trunkMeasured = await withCandidate({
                repoRoot: options.repoRoot,
                cacheRoot,
                baseSha: options.trunkSha,
                headSha: options.trunkSha,
                trunkSha: options.trunkSha,
                materialize: true,
              }, async (trunkCandidate) => {
                const trunkLaunchRes = await resolveModeDirectNodeLaunch(
                  trunkCandidate.repoRoot, modeName, options.policy, options.isTrusted, env,
                );
                const launch = trunkLaunchRes.kind === 'node-test' ? trunkLaunchRes.launch : resolvedCand.launch;
                return observeNodeTestTree({
                  worktreeRoot: trunkCandidate.repoRoot,
                  scratchDir: join(scratchRoot, `trunk-${modeName}`),
                  executable: launch.executable,
                  nodeArgs: launch.nodeArgs,
                  explicitFiles: launch.explicitFiles,
                  stdoutReporter: launch.stdoutReporter,
                  env,
                  mode: modeName,
                  budget: modeBudget,
                  baselineMode: true,
                  ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
                });
              });

              if (trunkMeasured.streamErrors.length > 0) {
                failureReasons.push(...trunkMeasured.streamErrors.map((e) => `trunk ${e}`));
                continue;
              }
              if (trunkMeasured.plannedUnits.length > 0 && trunkMeasured.anyChildFailed) {
                failureReasons.push(`${modeName}: trunk baseline test suite failed before candidate comparison`);
                continue;
              }
              trunkInventory = trunkMeasured.inventory;
              trunkObservation = trunkMeasured.observation;
              await writeCachedBaselineObservation(cacheRoot, cacheKey, {
                version: 1,
                treeSha: trunkTreeSha,
                mode: modeName,
                adapter: 'node-test',
                inventory: trunkInventory,
                observation: trunkObservation,
                totalCases: trunkMeasured.totalCases,
              });
            }

            const candMeasured = await observeNodeTestTree({
              worktreeRoot: candidate.repoRoot,
              scratchDir: join(scratchRoot, `cand-${modeName}`),
              executable: resolvedCand.launch.executable,
              nodeArgs: resolvedCand.launch.nodeArgs,
              explicitFiles: resolvedCand.launch.explicitFiles,
              stdoutReporter: resolvedCand.launch.stdoutReporter,
              env,
              mode: modeName,
              budget: modeBudget,
              baselineMode: false,
              ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            });

            if (candMeasured.plannedUnits.length === 0) {
              failureReasons.push(`${modeName}: zero test units matched candidate selection`);
              continue;
            }
            if (candMeasured.streamErrors.length > 0) {
              failureReasons.push(...candMeasured.streamErrors);
              continue;
            }

            const decision = compareBudgetObservations({
              mode: modeName,
              budget: modeBudget,
              scope: 'candidate',
              baseInventory: trunkInventory,
              headInventory: candMeasured.inventory,
              baseObservation: trunkObservation,
              headObservation: candMeasured.observation,
            });

            if (decision.kind === 'violation') {
              for (const finding of decision.findings) {
                const metric = finding.ruleId.replace('test-budget/', '') as CostMetric;
                const first = candMeasured.firstEffects[finding.file]?.find((e) => e.metric === metric);
                const loc = first?.callerLocation ? ` (first request at ${first.callerLocation}: ${first.detail})` : '';
                failureReasons.push(`${finding.message}${loc}`);
              }
              continue;
            }
            if (decision.kind === 'incomplete') {
              failureReasons.push(...decision.reasons);
              continue;
            }
            if (candMeasured.anyChildFailed || candMeasured.execution.status !== 'success') {
              failureReasons.push(`${modeName}: candidate test execution did not succeed (${candMeasured.execution.status})`);
              continue;
            }

            modeReceipts[modeName] = {
              adapter: 'node-test',
              coverage: decision.coverage,
              scope: 'candidate',
              evidenceDigest: decision.evidenceDigest,
              decision: 'pass',
              totalUnits: candMeasured.inventory.totalUnits,
              totalCases: candMeasured.totalCases,
            };
            continue;
          }

          if (configuredAdapter !== 'auto' && configuredAdapter !== 'generic') {
            failureReasons.push(
              `${modeName}: command "${resolvedCand.command}" cannot be certified by required adapter "${configuredAdapter}"`,
            );
            continue;
          }

          const [trunkInventory, candInventory] = await Promise.all([
            collectRevisionTestInventory(options.repoRoot, options.trunkSha),
            collectWorkingTreeTestInventory(candidate.repoRoot),
          ]);
          const trunkObs = observationFromStructuralInventory(trunkInventory);
          const candObs = observationFromStructuralInventory(candInventory);
          const hasRuntimeRequire = Object.keys(modeBudget.require ?? {}).some((k) => k !== 'units' && k !== 'sourceBytes');

          const decision = compareBudgetObservations({
            mode: modeName,
            budget: modeBudget,
            scope: 'candidate',
            structuralOnly: !hasRuntimeRequire,
            baseInventory: trunkInventory,
            headInventory: candInventory,
            baseObservation: trunkObs,
            headObservation: candObs,
          });

          if (decision.kind === 'violation') {
            failureReasons.push(...decision.findings.map((f) => f.message));
            continue;
          }
          if (decision.kind === 'incomplete') {
            failureReasons.push(...decision.reasons.map((r) => `${r} (opaque command "${resolvedCand.command}")`));
            continue;
          }

          modeReceipts[modeName] = {
            adapter: 'generic',
            coverage: decision.coverage,
            scope: 'candidate',
            evidenceDigest: decision.evidenceDigest,
            decision: 'pass',
            totalUnits: candInventory.totalUnits,
          };
        }

        if (failureReasons.length > 0) {
          return {
            valid: false,
            candidateTreeSha,
            policyDigest,
            reasons: failureReasons,
            baselineCacheHits,
          };
        }

        const receipt = createTestBudgetReceipt({
          policyDigest,
          baseSha: options.baseSha,
          headSha: options.headSha,
          trunkSha: options.trunkSha,
          candidateTreeSha,
          ownerId: options.ownerId,
          verifierId: options.verifierId,
          modes: modeReceipts,
          ...(options.recoveryDigest === undefined ? {} : { recoveryDigest: options.recoveryDigest }),
          ...(options.signingKey === undefined ? {} : { signingKey: options.signingKey }),
        });

        const verification = verifyTestBudgetReceipt(receipt, {
          baseSha: options.baseSha,
          headSha: options.headSha,
          trunkSha: options.trunkSha,
          candidateTreeSha,
          policyDigest,
          ownerId: options.ownerId,
          verifierId: options.verifierId,
          requiredModes: effectiveModes as Readonly<Record<string, ModeBudget>>,
          ...(options.signingKey === undefined ? {} : { signingKey: options.signingKey }),
          ...(options.requireSignature === undefined ? {} : { requireSignature: options.requireSignature }),
        });
        if (!verification.valid) {
          return {
            valid: false,
            candidateTreeSha,
            policyDigest,
            reasons: [verification.reason],
            baselineCacheHits,
          };
        }

        const receiptPath = await writeStoredTestBudgetReceipt(cacheRoot, receipt);
        return {
          valid: true,
          candidateTreeSha,
          policyDigest,
          reasons: [],
          receipt,
          receiptPath,
          baselineCacheHits,
        };
      } finally {
        await rm(scratchRoot, { recursive: true, force: true });
      }
    });
  } catch (error) {
    return {
      valid: false,
      candidateTreeSha: '',
      policyDigest,
      reasons: [error instanceof Error ? error.message : String(error)],
      baselineCacheHits,
    };
  }
}

export async function verifyStoredCandidateTestBudget(
  options: CandidateTestBudgetOptions,
  candidateTreeSha: string,
): Promise<TestBudgetReceiptVerification> {
  const stored = await readStoredTestBudgetReceipt(resolve(options.cacheRoot), options.headSha, candidateTreeSha);
  return verifyTestBudgetReceipt(stored, {
    baseSha: options.baseSha,
    headSha: options.headSha,
    trunkSha: options.trunkSha,
    candidateTreeSha,
    policyDigest: computePortableTestBudgetPolicyDigest(options.policy),
    ownerId: options.ownerId,
    verifierId: options.verifierId,
    requiredModes: resolveEffectiveModeBudgets(options.policy, options.policy.policyPreset),
    ...(options.signingKey === undefined ? {} : { signingKey: options.signingKey }),
    ...(options.requireSignature === undefined ? {} : { requireSignature: options.requireSignature }),
  });
}

export async function checkCandidateTestBudget(
  options: CandidateTestBudgetOptions,
): Promise<CandidateTestBudgetResult> {
  const policyDigest = computePortableTestBudgetPolicyDigest(options.policy);
  const identityErrors = validateCandidateIdentity(options);
  if (identityErrors.length > 0) {
    return { valid: false, candidateTreeSha: '', policyDigest, reasons: identityErrors, baselineCacheHits: [] };
  }

  const cacheRoot = resolve(options.cacheRoot);

  try {
    return await withCandidate({
      repoRoot: options.repoRoot,
      cacheRoot,
      baseSha: options.baseSha,
      headSha: options.headSha,
      trunkSha: options.trunkSha,
    }, async (candidate): Promise<CandidateTestBudgetResult> => {
      const candidateTreeSha = candidate.candidateTreeSha;
      const verification = await verifyStoredCandidateTestBudget(options, candidateTreeSha);

      if (!verification.valid) {
        return {
          valid: false,
          candidateTreeSha,
          policyDigest,
          reasons: [verification.reason],
          baselineCacheHits: [],
        };
      }

      return {
        valid: true,
        candidateTreeSha,
        policyDigest,
        reasons: [],
        receipt: verification.receipt,
        receiptPath: testBudgetReceiptFilePath(cacheRoot, options.headSha, candidateTreeSha),
        baselineCacheHits: [],
      };
    });
  } catch (error) {
    return {
      valid: false,
      candidateTreeSha: '',
      policyDigest,
      reasons: [error instanceof Error ? error.message : String(error)],
      baselineCacheHits: [],
    };
  }
}
