import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { constants, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import type { ParseArgsOptionsConfig } from 'node:util';
import { ALL_HARNESSES, detectInstalledHarnesses, harnessHookEvents, installHarnesses, listHarnessHookPaths, uninstallHarnesses } from './adapters/harness-installer.js';
import { evaluateHookEvent, parseHookPayload, parseSessionStartCwd, renderHookVerdict, renderSessionStart, scopePolicyForHook } from './adapters/hook-bridge.js';
import type { SessionStartHarness } from './adapters/hook-bridge.js';
import { checkRemoteVersion, formatRemoteVersionText, type DetectedInstallInfo } from './adapters/remote-version.js';
import { generateScheduleArtifact, isScheduleMode, isScheduleTarget } from './adapters/schedules.js';
import { ALL_ORCHESTRATORS, createIsolatedWorktree, detectOrchestrators, formatOrchestratorStatusText,
  removeIsolatedWorktree, renderOrchestratorIntegration, resolveExecutionRoute } from './adapters/orchestrators.js';
import { createAutoAgentRoutingConfig, formatRoutingPlan, isAgentHarness, loadAgentRoutingConfig, parseRatioSpec, resolveCommandLaunch, resolveShellCommandLaunch, routeJobs, saveAgentRoutingConfig } from './core/agent-router.js';
import type { AgentJobSpec, AgentTarget, HarnessCommandSpec } from './core/agent-router.js';
import { createDefaultSvegaConfig, defaultSvegaConfigDir, loadSvegaConfig, resolvePstackConfig, saveSvegaConfig } from './core/config.js';
import { appendGateLog, appendTestTiming, loadFormalLastRun, readGateLog, saveFormalLastRun } from './core/audit-log.js';
import { ensureDir, readJsonIfExists, resolveCachePaths, resolveCacheRoot, resolveRepoStateDir, writeJsonAtomic } from './core/cache.js';
import { automationHoldDir } from './cli-feature-decision.js';
import { carriedReviewForGate, reopenCarriedReviewForGate, reopenChecksPassedForGate } from './core/work-gate-claim.js';
import { reconcileObservedSnapshot } from './cli-work-snapshot.js';
import { parseFeatureArguments } from './cli-feature-arguments.js';
import { assertHoldRecordingOptions } from './cli-hold-options.js';
import { landedIncidents } from './cli-landed-incidents.js';
import { runTaskRecords, type TaskRecordAction } from './cli-interventions.js';
import { projectSplitNextAction, runTaskSplit } from './cli-task-split.js';
import { runPackEvolution, type PackEvolutionAction } from './cli-evolution.js';
import { addDetectorBacktest, backtestFile, defaultBacktestStorePath, defaultStructuralFixStorePath, loadRecords, parseBacktestOrigin, withBacktestRecorder, type DetectorBacktest, type DetectorBacktestInput } from './core/evolution-store.js';
import { checkReviewedCandidate, issueReviewedCandidate, type FeaturePatch } from './cli-features.js';
import { assertFeatureSources } from './cli-feature-sources.js';
import { prepareLandedSources } from './cli-feature-sources.js';
import { toLandedPolicy } from './cli-landed-policy.js';
import { assessLandedResult, landedSummaryText } from './cli-landed-result.js';
import { listAutomationHolds, resolveAutomationHold } from './core/automation-hold.js';
import { assertHoldOperator } from './cli-hold-operator.js';
import { parseHoldResolution } from './cli-hold-resolution.js';
import { recordLandedHolds } from './core/landed-hold-store.js';
import { assertOutsideResolvedWorktrees, assertOutsideWorktree, enterDoctorCliTurnScope, environmentForHome, featureCoverageCheck, formatDoctorReportText, inspectUpgradeState, isInsideAnyGitWorktree, leaveDoctorCliTurnScope, listWorktreeRoots, prospectivePath, readRepoConfigText, runDoctor } from './core/doctor.js';
import type { DoctorReport } from './core/doctor.js';
import { applyEvolvedRulesToPack, auditRedundantProse, buildEvolveReport, formatEvolveReportMarkdown,
  formatEvolveReportText, mineMistakeClasses } from './core/evolve.js';
import { applyWorkflowSuggestion, buildConventionSummary, discoverRepoSkills, formatExtensionsText, formatWorkflowSuggestionText,
  loadExtensionsConfig, resolveRepoExtensions, saveExtensionsConfig, suggestRepoExtensions } from './core/extensions.js';
import { applyFleetObservations, auditFleetLiveness, computeFleetMetrics, defaultFleetStorePath, formatParallelTasksSummaryMarkdown, loadFleetStore,
  saveFleetStore, transitionFleetStage, upsertFleetItem } from './core/fleet.js';
import type { FleetStore, SideEffectObservation } from './core/fleet.js';
import {
  computeChangedScope, computeModelTriggerPaths, enterGitCliTurnScope, execGit, gitPrimaryRepoRoot, gitWorktreeRoot, gitWorktreeRootSync,
  leaveGitCliTurnScope, readRemoteOriginUrlFast, resolveLocalGitDirs, tryAddLinkedWorktreeInProcess, tryDiffLooseRawEntries, tryDiffLooseTreeNumstat,
  tryFindUniqueLooseMergeBase, tryIsLooseCommitAncestor, tryIsWorktreeCleanAtHead, tryListWorktreeFilesFast,
  tryReadLooseCommitTree, tryRemoveLinkedWorktreeInProcess, tryResolveLooseCommit, tryResolveSymbolicRef,
} from './core/git.js';
import { detectLandingCommands, evaluateBashCommand, evaluateWritePath } from './core/guard-engine.js';
import type { PullRequestSelector } from './core/guard-engine.js';
import { runCliLanding, type CliLandingInput } from './cli-landing-admission.js';
import { assessLandingBudget, type LandingBudget } from './cli-landing-budget.js';
import {
  isCommandSafeRef, landingBudgetRecovery, landingCheckCommand, landingMergeCommand, landingRecovery, landingResultForDisplay,
  stackedPreviewAdvice, unresolvedCheckCommand,
} from './cli-landing-guidance.js';
import { candidateVerdict, findVerdict } from './core/candidate-verdict.js';
import { rejectedLinkedWorkChangeReason } from './core/review-history.js';
import type { LandingRiskVerdict } from './core/risk-policy.js';
import { evaluateTrunkImpact, formatLandingReportText, mergeCommitBlockedReason } from './core/landing.js';
import { claimLandingAttempt, findLandingAttempt, landingAttemptReason, type LandingAttemptHold } from './core/landing-attempt.js';
import { blockingGateDisplayIds } from './core/gate-admission.js';
import { mergeHold, type MergeHold } from './core/merge-hold.js';
import { assessPatchRisk } from './cli-patch-risk.js';
import { rejectedLinkedWorkReason } from './cli-review-read.js';
import { resolveLinkedWorkItem } from './cli-review-task.js';
import { parseWaveTasks } from './cli-wave-tasks.js';
import { partitionTaskWaves } from './core/task-wave-planner.js';
import { evaluateLandingGuard } from './core/landing-guard.js';
import type { ResolvedPullRequest } from './core/landing-guard.js';
import { readPrRequiredCi } from './core/pr-required-ci.js';
import type { RequiredCiVerdict } from './core/required-ci.js';
import { acquireLock, releaseLock } from './core/lock.js';
import { discoverModelCatalog, matchCoveredPaths } from './core/model-catalog.js';
import { appendOutcomeTrail, buildMorningDigest, formatMorningDigestMarkdown, formatMorningDigestText,
  loadCandidates, readOutcomeTrail, resolveOutcomeDir, saveCandidates } from './core/outcome-trail.js';
import { buildBootstrapManifest, derivePackId, formatBootstrapText, parseBootstrapState, scanRepository, validatePackId } from './core/pack-bootstrap.js';
import { migratePackManifest } from './core/pack-migrate.js';
import { promotePolicyPack } from './core/pack-promote.js';
import { bundlePolicyPack, computeDirectorySha256, computeFileSha256, inspectPackAssets, loadPackRegistry, parsePackSource,
  publishLocalPackSnapshot, readVerifiedPinnedPackManifest, readWorktreeDirectoryPack, resolvePackSource, resolvePackSourceReadOnly,
  resolvePolicyAsset, savePackRegistry } from './core/pack-sources.js';
import { runPatternAudit } from './core/pattern-audit.js';
import { evaluatePostMergeWatch } from './core/post-merge-watch.js';
import type { LandedChecks } from './core/post-merge-watch.js';
import { readCheckRuns, readLanding, verifyRevertCommand } from './cli-post-merge.js';
import { recheckLandedFeatures } from './runners/post-merge-recheck.js';
import type { LandedPolicy, LandedRecheck } from './runners/post-merge-recheck.js';
import { checkCandidateTestBudget, issueCandidateTestBudget } from './runners/test-budget-candidate.js';
import { backtestPatternRule, type PatternBacktestSample, promoteVerifiedPatternRule } from './core/pattern-rule-backtest.js';
import { synthesizePatternRule } from './core/pattern-rule-synth.js';
import { compareExperiment } from './core/experiment.js';
import { appendModelRunSample, economicsSamplesPath, readModelRunSamples, recordMeasuredCost } from './core/economics-store.js';
import { parseCostEntry } from './cli-cost-entry.js';
import { executionCostsPath } from './core/execution-path.js';
import { parseExecutionRecord, readExecutionCosts, recordExecutionCost } from './core/execution-store.js';
import { summarizeExecutionCosts } from './core/execution-summary.js';
import { summarizeHarnessModels } from './core/harness-economics.js';
import { recommendTargetForTask, summarizeActualModels, summarizeModelEconomics, type ModelRunSample } from './core/routing-economics.js';
import { actualModelLines, averageCostText, costAdvantageNote } from './cli-economics-display.js';
import { countLockedManifestRules, expandPackVars, formatPolicyExplainText, hasPackMatch, matchesPack, mergePolicyPacks, scaffoldPolicyPack, validatePolicyPack } from './core/policy-pack.js';
import type { PackMatchContext, PolicyPackEntry } from './core/policy-pack.js';
import { createDefaultProjectScopeConfig, loadProjectScopeConfig, matchWorkspaceScope, parseRepoOverlayConfig, readRepoOverlayConfig, repoIdentity, saveProjectScopeConfig } from './core/project-config.js';
import { applyRatchet, buildBaselineSnapshot, buildGateReport, findingFingerprint, loadBaseline, saveBaseline } from './core/ratchet.js';
import type { BaselineSnapshot } from './core/ratchet.js';
import { formatReadinessLevelLabel, inspectReadiness, SETUP_NEXT_STEP } from './core/readiness.js';
import type { ReadinessExecutable, ReadinessPack } from './core/readiness.js';
import { formatAgentFixFeedback, repeatedReviewAdvice } from './core/agent-fix-feedback.js';
import { resolveEffectiveModeBudgets, runStructuralTestBudgetGate } from './core/test-budget.js';
import { selectAffectedTestUnits } from './core/test-impact.js';
import { formatGateReportText, formatUngatedList, uiChangeAdvisories } from './core/report.js';
import { exceptionTargetId } from './core/task-exception-target.js';
import { exceptionFindingText, exceptionSummary } from './core/task-exception-text.js';
import { taskExceptionValid } from './core/task-exception.js';
import { newApprovalId } from './core/task-review-commit.js';
import { appendTaskException } from './core/work-exception.js';
import { matchesRejectedChange } from './core/review-rejection.js';
import { DEFAULT_HARD_MAX_DIFF_LINES, DEFAULT_MAX_DIFF_LINES } from './core/scope-budget.js';
import { evaluateScopeReviewTrigger } from './core/scope-review-trigger.js';
import { recordScopeReview, scopeReviewApplies } from './core/scope-review-record.js';
import { makeScopeDecision, scopeTargetKey } from './core/scope-decision.js';
import type { ScopeDecision } from './core/scope-decision.js';
import { discoverSkillEcosystem } from './core/skill-ecosystem.js';
import { ambientEnv, withAmbientEnv } from './core/signing-env.js';
import { buildGateRuntimeReceipt, captureGateRuntime } from './core/gate-runtime-snapshot.js';
import { computeWorktreeId, dependencyCruiserConfigs, detectPackageManager, detectStack, detectWorkspaceRoots, playwrightConfigs } from './core/stack-detector.js';
import { nextActionAfterImpact } from './core/next-hold.js';
import { planNextRound } from './core/next-plan.js';
import { classifyTaskModel, requireTaskIdentity } from './core/task-model.js';
import { parseUniqueObservationJson } from './core/observation-json.js';
import { reconcileWorkerIdentity, type WorkerIdentity } from './core/worker-identity.js';
import { acquireWorkLockWithRetry, allocateWorkId, applyGate, applyLanding, applyRepro, applyVerdict, assertActiveRunToken, claimActiveRun,
  clearActiveRun, clearStaleActiveRun, computeWorkMetrics, createWork, decodeStopReason, defaultWorkStorePath,
  formatTaskDisplayId, formatTaskLabel, formatTaskStageLabel, formatWorkNextText, formatWorkStatusText, isOpenWorkItem,
  loadWorkStore, markLandingPending, nextAction, resolveWorkItem, stopWork, stuckFindings, updateWorkStore,
  verifierKickoff, workArtifactsDir, gateScopeReview, scopeTargetForReview, validateReviewScope, withScopeReview } from './core/work.js';
import type { GateOutcome, WorkVerdictInput } from './core/work.js';
import { readObservationFile } from './core/observation-file.js';
import { exportGithubRulesetConfig } from './core/review-proof.js';
import { dispatchAgentJobs, parseJobsManifest } from './runners/agent-dispatch.js';
import { loadDispatch, updateDispatch } from './core/dispatch-store.js';
import { parseDispatchAction } from './core/dispatch-state.js';
import { verifyDispatchTarget } from './core/dispatch-target.js';
import { observeTaskPool } from './runners/work-observation-pool.js';
import { ratchetAssertionSites, ratchetStrictAssertionSites } from './runners/ts-assertion-ratchet.js';
import { runFlutterStaticChecks } from './runners/flutter.js';
import { formatFormalReportText, runFormalChecks, runFormalGateChecks, type FormalTypedExecutor } from './runners/formal.js';
import { runGenericCustomChecks, runGenericTest, withoutReceiptSigningKeys } from './runners/generic.js';
import { finalizeMissionJob, formatMissionReportText, loadPreparedMissionRun, prepareMission, runMission, runMissionGate, snapshotTreeSha } from './runners/mission.js';
import type { MissionReport } from './runners/mission.js';
import type { MissionGateOptions } from './runners/mission.js';
import { formatScoutReportText, runScout } from './runners/scout.js';
import type { ScoutLens, ScoutSuggestion } from './runners/scout.js';
import { readTrackerTickets } from './runners/tracker-tickets.js';
import { runTerraformStaticChecks } from './runners/terraform.js';
import { runArchitectureAudit } from './runners/architecture.js';
import { runGateArchitectureCheck } from './runners/architecture-worktree.js';
import { formatArchitectureAuditText } from './core/architecture-audit-text.js';
import { enforcesArchitecture, parseArchitecturePolicy } from './core/architecture-policy.js';
import { MISSION_PROCESS_LIMITS, previewTsJsTestCommand, runGenericJsSyntaxCheck, runTsJsPolicyAudit, runTsJsStaticChecks, runTsJsTest } from './runners/ts-js.js';
import { formatVerifyReportText, runUiVerify } from './runners/verify.js';
import { checkReproCommandGuard, defaultWorkExecutor, immediateWorkExecResult, isImmediateWorkExecutor, markImmediateWorkExecutor, observeWork, readImmediateWorkExecResult, runReproCommand, runWorkGate, writeReproArtifacts } from './runners/work.js';
import { isUnreadableNodeFailure, matchRecordedFailure } from './runners/repro-node-match.js';
import type { WorkExecResult, WorkExecutor } from './runners/work.js';
import { runSuppressionAudit } from './core/suppression-audit.js';
import { addTrustedSource, approveRepoTrust, computeConfigHash, evaluateRepoTrust, isTrustedSource, loadTrustStore,
  removeTrustedSource, revokeRepoTrust, saveTrustStore } from './core/trust.js';
import { attachCountersign, checkVerdictValidity, computeDeltaFingerprint, computeGitPatchId, defaultVerdictLedgerPath, detectGateLoosening,
  hasMatchingCountersign, legacyVerdictRootsPath, loadSharedVerdictLedger, loadSharedVerdictLedgerReadOnly, recordStandaloneVerdict, recordTaskVerdict, resolveCommit, resolveFirstExistingCommitRef, savePendingRuleApproval, verdictPrKey } from './core/verdict-ledger.js';
import { executeUpgradeReconciliation } from './core/upgrade-apply.js';
import { formatUpgradeApplyText, formatUpgradePlanText, type PreparedUpgradeUnit } from './core/upgrade.js';
import type { BootstrapSelection, ChangedScope, ExceptionTarget, GateReport, GateSeverity, LandingAction, ModelReadinessSummary, PackLayer, PackOrigin,
  PackRegistration, PackScope, PatternCheckDefinition, PolicyPackManifest, PolicyPreset, PstackMode, RatchetMode,
  RatchetedCheckResult, RawCheckOutput, RejectedChange, StackId, TestBudgetReadinessSummary, TestImpactSelection, TestRunMode, TestRunResult, UpgradeAction, UpgradeUnitResult, VerdictAuthPolicy, VerdictRecord, WorkBinding, WorkItem,
  WorkKind, WorkNext, WorkObservation, WorkRemoteObservation, WorkStore } from './types.js';

export function cliVersion(): string {
  const manifest: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (!isRecord(manifest) || typeof manifest.version !== 'string') throw new Error('Missing package version');
  return manifest.version;
}

type Output = ((data: string) => void) | { readonly write: (data: string) => unknown };

export interface CliIO {
  readonly stdout?: Output;
  readonly stderr?: Output;
  readonly stdin?: AsyncIterable<string | Uint8Array>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly remoteFetch?: typeof fetch;
  readonly remoteInstallInfo?: DetectedInstallInfo;
  readonly workExecutor?: WorkExecutor;
  readonly formalTypedExecutor?: FormalTypedExecutor;
  readonly commandExecutor?: (
    spec: HarnessCommandSpec & { readonly env?: NodeJS.ProcessEnv },
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

export function shellInvocation(
  cmd: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env,
): readonly [string, readonly string[], { readonly windowsVerbatimArguments?: true }] {
  const { command, args, ...options } = resolveShellCommandLaunch(cmd, platform, env);
  return [command, args, options];
}

const svegaRoot = fileURLToPath(new URL('../', import.meta.url));

function write(output: Output, data: string): void {
  if (typeof output === 'function') output(data + '\n');
  else output.write(data + '\n');
}

const flag = { type: 'boolean' } as const;
const option = { type: 'string' } as const;
const globalOptions = {
  cwd: option, home: option, json: flag, help: { ...flag, short: 'h' },
};
const pstackOptions = { pstack: flag, 'no-pstack': flag };
const repeated = { ...option, multiple: true } as const;
const jobOptions = { jobs: option, prompt: option, 'job-id': option, role: option, target: option };
const scoutOptions = { source: repeated, lens: repeated, tracker: option, base: option, backlog: option, 'business-context': option, 'dry-run': flag };
const scoutUsage = '[--source <bugs|tickets|maintenance|impact>] [--tracker <github|linear>] [--base <ref>] [--backlog <path|->] [--business-context <text>] [--dry-run]';
const dispatchOptions = { ...jobOptions, 'dry-run': flag, base: option, parallel: flag, concurrency: option, 'keep-branches': option };
const prOptions = { pr: option, base: option, head: option };
const measurementOptions = { cost: option, attempts: option, 'duration-ms': option };
const measuredCostOptions = { 'run-id': repeated, 'job-id': repeated, attempt: repeated, 'cost-usd': repeated };
type CommandGroup = 'setup' | 'repository' | 'checks' | 'tasks' | 'automation' | 'advanced';

interface CommandDefinition {
  readonly usage: string;
  readonly options: ParseArgsOptionsConfig;
  readonly summary: string;
  readonly group: CommandGroup;
  readonly primary?: true;
}

const commandGroupOrder: readonly { readonly id: CommandGroup; readonly heading: string }[] = [
  { id: 'setup', heading: 'Setup' },
  { id: 'repository', heading: 'Repository' },
  { id: 'checks', heading: 'Checks' },
  { id: 'tasks', heading: 'Tasks' },
  { id: 'automation', heading: 'Automation' },
  { id: 'advanced', heading: 'Advanced' },
];

const commands = {
  init: {
    usage: '[--pstack | --no-pstack] [--preset <strict|standard|off>] [--svega-bin <path>] [--dry-run] [--yes]',
    options: { ...pstackOptions, preset: option, 'svega-bin': option, 'dry-run': flag, yes: flag },
    summary: 'Set up Vega and install its integration in detected coding tools.',
    group: 'setup',
    primary: true,
  },
  doctor: {
    usage: '[--pstack | --no-pstack] [--svega-bin <path>] [--base <ref>]',
    options: { ...pstackOptions, 'svega-bin': option, base: option },
    summary: 'Find problems with the installation or this repository’s settings.',
    group: 'setup',
    primary: true,
  },
  integrations: {
    usage: '[install | remove] [--tool <name|all>] [--svega-bin <path>] [--dry-run]',
    options: { tool: repeated, harness: repeated, uninstall: flag, 'svega-bin': option, 'dry-run': flag },
    summary: 'Install or remove integrations for chosen coding tools.',
    group: 'setup',
  },
  config: {
    usage: 'show | set pstack <auto|on|off> | set policy-preset <strict|standard|off> | add-resolver <scheme> --command <cmd...> | remove-resolver <scheme>',
    options: {},
    summary: 'Show or change user settings.',
    group: 'setup',
  },
  upgrade: {
    usage: '[--apply] [--all-packs] [--skip-generated-rules] [--skip-integrations] [--svega-bin <path>] [--check-remote [--channel <github-main|npm-latest>]]',
    options: {
      apply: flag, 'all-packs': flag, 'skip-generated-rules': flag, 'no-bootstrap': flag,
      'skip-integrations': flag, 'no-harnesses': flag, 'svega-bin': option,
      'check-remote': flag, channel: option,
    },
    summary: 'Preview or apply updates to installed integrations and rule files.',
    group: 'setup',
  },
  help: {
    usage: '[<command>] [--all]',
    options: { all: flag },
    summary: 'Show commands and options.',
    group: 'setup',
  },
  status: {
    usage: '',
    options: {},
    summary: 'Show check settings, open tasks and the next step.',
    group: 'repository',
    primary: true,
  },
  context: {
    usage: '[--pstack | --no-pstack] [--worker-launch <auto|direct|orca>]',
    options: { ...pstackOptions, 'worker-launch': repeated },
    summary: 'Print machine-readable repository settings and execution route.',
    group: 'repository',
  },
  repositories: {
    usage: 'show | init | add-org <org> | add-dir <dir> | exclude-dir <dir>',
    options: {},
    summary: 'Choose which organizations and folders Vega applies to.',
    group: 'repository',
  },
  extensions: {
    usage: 'list | suggest [--apply | --print-repo-config] | init | add-skill <id> <path> | add-workflow <id> --command <cmd> | add-convention <id> <path> | remove <id>',
    options: {
      apply: flag, 'print-repo-config': flag, 'emit-overlay': flag, command: option, path: option,
      stage: option, description: option, 'repo-match': option, required: flag,
    },
    summary: 'Register repository instructions, procedures and conventions.',
    group: 'repository',
  },
  check: {
    usage: '[--base <ref>] [--files <file...>] [--full] [--preset <strict|standard|off>] [--agent-feedback]',
    options: { base: option, files: repeated, full: flag, preset: option, 'agent-feedback': flag },
    summary: 'Run static checks on the current changes.',
    group: 'checks',
    primary: true,
  },
  'audit-architecture': {
    usage: '--policy <json-file> --base <rev> [--head <rev>]',
    options: { policy: option, base: option, head: option },
    summary: 'Audit architecture rules between two committed revisions.',
    group: 'checks',
  },
  pack: {
    usage: 'list | generate [--apply] [--include <id,...>] [--exclude <id,...>] [--id <rule-set-id>] [--no-baseline] [--skip-history] [--model-hints]\n'
      + '       svega pack create <id> --scope <scope> [--match-repo <pattern>] [--extends <id>] [--out <dir>]\n'
      + '       svega pack register <source> [--id <id>] [--scope <scope>] [--sha256 <hash>] [--header <K=env:VAR>] [--trust]\n'
      + '       svega pack unregister <id> | validate <path> | show-active | bundle <dir> --out <file.tgz>\n'
      + '       svega pack sync [<pack-id>] [--update-checksum] [--update-all-checksums] [--ttl-seconds <n>]\n'
      + '       svega pack update <id-or-dir> --from <file|-> [--dry-run] [--force]\n'
      + '       svega pack migrate [<id-or-dir>] [--apply] [--match-repo <org/name>] [--all]\n'
      + '       svega pack add-pattern-check <id> --id <rule-id> --pattern <text> [--regex] [--files <glob>] --reason <text> [--fix <hint>] [--severity <error|warn>] [--finding-scope <mode>] [--locked]\n'
      + '       svega pack synth-rule --id <rule-id> --pattern <text> --reason <text> [--regex] [--files <glob>] [--suggested-fix <hint>] [--severity <error|warn>] [--ratchet-mode <diff-lines|diff-files|baseline-fingerprint>] [--samples <path> [--promote <pack-dir>] [--cause <cause-id>] [--at <UTC>] [--no-record]]\n'
      + '       svega pack backtests [--rule <rule-id>] [--cause <cause-id>]\n'
      + '       svega pack record-fix --cause <cause-id> --layer <design|types|static-rules|runtime-checks|formal-models|review> --by <operator> --summary <text> [--rule <rule-id>] [--pr <n>] [--commit <sha>] [--at <UTC>]\n'
      + '       svega pack fixes [--cause <cause-id>] [--layer <layer>]\n'
      + '       svega pack test-restriction <path> (--command <cmd> | --write <file>)\n'
      + '       svega pack export-shared <id> --to <team|org> [--out <dir-or-tgz>] [--id <new-id>] [--match-org <org>] [--match-repo <org/name>] [--include-checks-tests-and-verify]\n'
      + '       svega pack find-recurring-issues [--lookback <n>] [--min-occurrences <n>] [--format <text|markdown>]\n'
      + '       svega pack add-suggestions --rules-file <dir-or-file> [--ids <id1,id2>] [--lookback <n>] [--min-occurrences <n>] [--dry-run]\n'
      + '       svega pack find-covered-instructions',
    options: {
      scope: option, extends: repeated, out: option, id: option, sha256: option, header: repeated,
      'match-repo': repeated, 'match-org': repeated, trust: flag,
      'update-all-checksums': flag, 'update-checksum': flag, from: option, force: flag, 'ttl-seconds': option, command: option, write: option,
      apply: flag, all: flag, include: repeated, exclude: repeated, 'no-baseline': flag, 'skip-history': flag, 'no-mine': flag,
      'model-hints': flag,
      to: option, 'include-checks-tests-and-verify': flag, 'keep-executables': flag,
      pattern: option, regex: flag, files: repeated, reason: option, message: option, fix: option,
      'finding-scope': option, ratchet: option, severity: option, locked: flag,
      lookback: option, 'min-occurrences': option, format: option, 'rules-file': option, pack: option, ids: option, 'dry-run': flag,
      samples: option, promote: option, 'suggested-fix': option, 'ratchet-mode': option,
      'no-record': flag, cause: option, rule: option, layer: option, by: option, at: option, summary: option, pr: option, commit: option,
    },
    summary: 'Create and manage rule packs for checks, tests and restricted operations.',
    group: 'checks',
    primary: true,
  },
  trust: {
    usage: 'status | approve | revoke | add-source <pattern> | remove-source <pattern>',
    options: {},
    summary: 'Manage approvals to run commands from this repository or a rule source.',
    group: 'checks',
    primary: true,
  },
  test: {
    usage: '--mode <name> [--isolated] [--file <file> | --affected [--base <ref>]] [--dry-run]',
    options: { mode: option, isolated: flag, file: option, affected: flag, base: option, 'dry-run': flag },
    summary: 'Run a configured test suite.',
    group: 'checks',
  },
  'test-ui': {
    usage: '[--config <path>] [--spec <filter>] [--dry-run]',
    options: { config: option, spec: option, 'dry-run': flag },
    summary: 'Run configured UI or custom verification.',
    group: 'checks',
  },
  'check-api': {
    usage: '[--spec <path>] [--api-cwd <dir>] [--route-extractor <cmd>] [--client-root <dir>] [--base <ref>] [--changed]',
    options: { spec: option, 'api-cwd': option, 'route-extractor': option, 'client-root': option, base: option, changed: flag },
    summary: 'Check API clients against OpenAPI and server routes.',
    group: 'checks',
  },
  'check-model': {
    usage: '[--dir <path>] [--spec <id> | --all] [--verify-mutants]',
    options: { dir: repeated, spec: option, all: flag, 'verify-mutants': flag },
    summary: 'Verify Quint models.',
    group: 'checks',
  },
  baseline: {
    usage: '[show | record] [--dry-run] [--base <ref>]',
    options: { update: flag, 'dry-run': flag, base: option },
    summary: 'Show or record saved existing findings.',
    group: 'checks',
  },
  task: {
    usage: 'add "<title>" [--bug | --change] [--expected-result <text>] [--owner <id>] [--harness <id>] [--model <full-id>] [--branch <name>] [--worktree <path>] [--base <ref>]\n'
      + '       svega task reproduce <id> [--accept-passing-base] [--timeout-ms <n>] -- <command...>\n'
      + '       svega task run-checks <id> [--test-mode <name>] [--max-diff-lines <n>] [--hard-max-diff-lines <n>] [--harness <id> --model <full-id>]\n'
      + '       svega task record-review <id> (--pass | --pass-with-notes | --fail) --by <reviewerId> --evidence <text> [--evidence <text> ...] [--summary <text>] [--scope-target <key> --scope-decision <approve|split> --scope-reason <text>]\n'
      + '       svega task split <id> --children <file|-> [--base <ref>]\n'
      + '       svega task approve-exception <id> --finding <id> --by <id> --reason <text> --proof <text> --expires-at <UTC>\n'
      + '       svega task check-merge <id> [--merge-commit | [--stacked] [--auto-merge] [--merge-queue] [--risk-auto]] [--trunk <ref>]\n'
      + '       svega task merge <id> [--merge-commit | [--auto-merge] [--merge-queue] [--risk-auto]] [--dry-run] [--trunk <ref>]\n'
      + '       svega task stop <id> --reason <cannot-reproduce|expected-behavior|high-risk|user-requested-stop> [--note <text>]\n'
      + '       svega task status\n'
      + '       svega task next\n'
      + '       svega task dispatch [--action -] [--json]\n'
      + '       svega task check-worker <task-id> <worker-id> <observation-file>\n'
      + '       svega task intervention start <task-id> --by <operator> [--reason <text>] [--cause <cause-id>] [--at <UTC>]\n'
      + '       svega task intervention end <task-id> [--id <int-id>] [--by <operator>] [--outcome <resolved|handed-back|stopped>] [--cause <cause-id>] [--reason <text>] [--at <UTC>]\n'
      + '       svega task intervention list [<task-id>]\n'
      + '       svega task record-regression <task-id> --by <operator> [--detected-at <UTC>] [--merged-at <UTC>] [--pr <n>] [--cause <cause-id>] [--fix-pr <n>] [--revert-sha <sha>] [--summary <text>]\n'
      + '       svega task regressions [<task-id>]\n'
      + '       svega task plan-next --json\n'
      + '       svega task plan-waves --tasks <file|->',
    options: {
      tasks: option, bug: flag, change: flag, 'expected-result': option, contract: option, owner: option, model: option, harness: option, branch: option, worktree: option,
      base: option, 'accept-passing-base': flag, 'allow-pass': flag, 'timeout-ms': option, 'test-mode': option, 'max-diff-lines': option, 'hard-max-diff-lines': option,
      children: option,
      pass: flag, 'pass-with-notes': flag, 'pass-notes': flag, fail: flag, by: option, evidence: repeated, summary: option,
      finding: option, proof: option, 'expires-at': option,
      'scope-target': option, 'scope-decision': option, 'scope-reason': option,
      stacked: flag, 'auto-merge': flag, merge: flag, 'merge-commit': flag, mode: option, trunk: option, 'merge-queue': flag, 'risk-auto': flag, 'dry-run': flag, reason: option, note: option,
      at: option, id: option, outcome: option, cause: option, 'detected-at': option, 'merged-at': option, pr: option,
      'fix-pr': option, 'revert-sha': option,
    },
    summary: 'Track a bug fix or change from creation through review and merge.',
    group: 'tasks',
    primary: true,
  },
  'run-summary': {
    usage: '[--since <date>] [--markdown]',
    options: { since: option, markdown: flag },
    summary: 'Summarize past runs and suggested tasks since a date.',
    group: 'tasks',
  },
  'check-history': {
    usage: '[--limit <n>]',
    options: { limit: option },
    summary: 'Show recent static check runs.',
    group: 'tasks',
  },
  agents: {
    usage: 'list | init | use <target> | set-role <role> <target> | set-weights <spec> | economics [--samples <path>] [--recommend] | compare --input <path> | identities [--samples <path>] [--json] | executions [--json] | record-execution <file> [--json] | record-cost --run-id <id> --job-id <id> --attempt <n> --cost-usd <usd>',
    options: { samples: option, recommend: flag, input: option, ...measuredCostOptions },
    summary: 'Configure which coding tool handles each role.',
    group: 'automation',
  },
  'select-agent': {
    usage: '[--jobs <manifest>] [--role <role>] [--target <id>] [--economics [--samples <path>]]',
    options: { ...jobOptions, economics: flag, samples: option },
    summary: 'Preview which coding tool would handle a job.',
    group: 'automation',
  },
  'run-agent': {
    usage: '[<prompt> | --prompt <text>] [--role <role>] [--target <id>] [--dry-run]',
    options: dispatchOptions,
    summary: 'Run one prompt noninteractively with a coding tool.',
    group: 'automation',
  },
  'run-jobs': {
    usage: '[<manifest> | --jobs <manifest>] [--parallel | --concurrency <n>] [--dry-run]',
    options: dispatchOptions,
    summary: 'Run a manifest of prompt jobs noninteractively.',
    group: 'automation',
  },
  'suggest-tasks': {
    usage: scoutUsage,
    options: scoutOptions,
    summary: 'Suggest tasks from bugs, tickets, maintenance or impact.',
    group: 'automation',
  },
  schedule: {
    usage: '[generate] --target <github-actions|launchd|cron|systemd|docker> --mode <full-check|fix-suggestions|suggest-tickets|suggest-by-impact> [--hour <n>] [--minute <n>]',
    options: { target: option, mode: option, slug: option, hour: option, minute: option, 'svega-bin': option, 'cache-root': option },
    summary: 'Print scheduler configuration for recurring checks or jobs.',
    group: 'automation',
  },
  'fix-suggestions': {
    usage: '[--base <ref>]',
    options: { base: option },
    summary: 'Run noninteractive fixes for suggested tasks.',
    group: 'automation',
  },
  'worker-tools': {
    usage: 'list | setup-example <kind> [--svega-bin <path>]',
    options: { 'svega-bin': option },
    summary: 'List detected worktree and agent managers or print setup examples.',
    group: 'automation',
  },
  pr: {
    usage: 'record-review --pr <ref> --owner <id> --verifier <id> --decision <pass|pass-notes|fail> --summary <text> --evidence <text> [--evidence <text> ...] [--base <ref>] [--head <ref>] [--gate-summary <text>] [--run-id <id>] [--signature <hex>] [--model <m>] [--cost <usd>] [--attempts <n>] [--duration-ms <ms>]\n'
      + '       svega pr check-review --pr <ref> [--base <ref>] [--head <ref>]\n'
      + '       svega pr list-reviews\n'
      + '       svega pr approve-rule-change --pr <ref> --by <approverId> --reason <text> --proof <ref> [--signature <hex>]\n'
      + '       svega pr approve-rule-change --current --pr <ref> [--owner <id>] [--base <ref>] [--head <ref>] --by <approverId> --reason <text> --proof <ref> [--signature <hex>]\n'
      + '       svega pr check-merge --pr <ref> [--stacked] [--base <ref>] [--head <ref>] [--trunk <ref>] [--rebased <n>] [--auto-merge] [--merge-queue] [--risk-auto]\n'
      + '       svega pr merge --pr <n> [--base <ref>] [--head <ref>] [--trunk <ref>] [--rebased <n>] [--auto-merge] [--merge-queue] [--risk-auto] [--dry-run]\n'
      + '       svega pr watch-post-merge <pr> [--expected-check <name> ...] [--release-check <name> ...] [--recheck-features] [--record-holds] [--json]\n'
      + '       svega pr list-holds [--json]\n'
      + '       svega pr resolve-hold <full-id> --by <login> --reason <text> --recheck-ref <sha256:...|https://...> [--json] [--home <path>] [--cwd <path>]\n'
      + '       svega pr verify-features --pr <n> --by <reviewer> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]\n'
      + '       svega pr check-features --pr <n> --mode <shadow|enforce> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]\n'
      + '       svega pr verify-budget --pr <n> [--by <reviewer>] [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]\n'
      + '       svega pr check-budget --pr <n> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]\n'
      + '       svega pr export-ruleset [--name <name>] [--branch <branch> ...] [--required-check <context> ...] [--required-approvals <0-10>]',
    options: {
      ...prOptions, ...measurementOptions, owner: option, verifier: option, decision: option, summary: option,
      'from-mission': option, 'job-id': option, 'fleet-id': option,
      evidence: repeated, 'gate-summary': option, 'run-id': option, signature: option, model: option,
      by: option, reason: option, proof: option, current: flag,
      trunk: option, rebased: option, mode: option, stacked: flag, 'auto-merge': flag, 'merge-queue': flag, 'risk-auto': flag, 'dry-run': flag,
      name: option, branch: repeated, 'required-check': repeated, 'required-approvals': option,
      'expected-check': repeated, 'release-check': repeated, 'recheck-features': flag, 'record-holds': flag,
    },
    summary: 'Record and check PR reviews, rule-change approvals and merges.',
    group: 'advanced',
  },
  'job-run': {
    usage: 'prepare | run-checks <run-id> <job-id> | finish <run-id> <job-id> --verdict <approve|reject|escalate> --summary <text> [--owner <id>] [--verifier <id>] | run\n'
      + 'Prepare/run options: --jobs <manifest> | --prompt <text>, --base <ref>, --mode <harness-native|orchestrator-native|headless>, --worktree <path>, --keep-branches <verified-only|all|none>, --test-mode <name>, [--allow-same-verifier], [--open-draft-pr]\n'
      + 'Run options: --parallel <n>, --max-diff-lines <n>. Manifest jobs may set ownedPaths, dependsOn, features and resources',
    options: {
      ...pstackOptions, ...jobOptions, base: option, mode: option, 'run-id': option, 'keep-branches': option,
      worktree: option, 'test-mode': option, summary: option, verdict: option, 'blocking-reason': repeated, 'open-draft-pr': flag,
      'max-fix-rounds': option, 'svega-bin': option, builder: option, owner: option, verifier: option,
      'allow-same-verifier': flag, 'require-distinct-verifier': flag, parallel: option, 'max-diff-lines': option,
    },
    summary: 'Run an automated implementation, check and review cycle.',
    group: 'advanced',
  },
  'parallel-tasks': {
    usage: 'list | metrics | refresh [--observations <file.json>] [--now <iso>] | summary [--observations <file.json>]\n'
      + '       svega parallel-tasks add --id <id> --title <text> --branch <branch> --owner <id> [--model <m>] [--pr <n>] [--stage <stage>] [--stuck-after-ms <ms>]\n'
      + '       svega parallel-tasks update --id <id> [--owner <id>] [--model <name>] [--stage <stage>] [--stop-reason <reason>] [--repro <text>] [--non-bug] [--pushed-sha <sha>] [--trail-at <iso>] [--pr <n>] [--attempts <n>] [--rebased <n>] [--cost <usd>] [--duration-ms <ms>] [--reverted]',
    options: {
      ...measurementOptions, id: option, title: option, branch: option, owner: option, model: option,
      pr: option, stage: option, 'stuck-after-ms': option, 'stop-reason': option, repro: option, 'non-bug': flag,
      'pushed-sha': option, 'trail-at': option, rebased: option, reverted: flag, observations: option, now: option,
    },
    summary: 'Existing parallel-task records.',
    group: 'advanced',
  },
  hook: {
    usage: '<claude|codex|cursor|build|gemini|devin> | session-start <claude|codex|gemini|devin>',
    options: {},
    summary: 'Coding-tool hook callback entry point.',
    group: 'advanced',
  },
} satisfies Record<string, CommandDefinition>;

type CanonicalCommand = keyof typeof commands;

const commandAliases: Readonly<Record<string, CanonicalCommand>> = {
  work: 'task',
  rules: 'pack',
  evolve: 'pack',
  install: 'integrations',
  verify: 'test-ui',
  contract: 'check-api',
  formal: 'check-model',
  scope: 'repositories',
  extend: 'extensions',
  digest: 'run-summary',
  log: 'check-history',
  route: 'select-agent',
  run: 'run-agent',
  batch: 'run-jobs',
  scout: 'suggest-tasks',
  'ticket-harvester': 'suggest-tasks',
  'impact-scout': 'suggest-tasks',
  'nightly-audit': 'check',
  'nightly-fix': 'fix-suggestions',
  orchestrators: 'worker-tools',
  fleet: 'parallel-tasks',
  verdict: 'pr',
  land: 'pr',
  mission: 'job-run',
};

function isCommand(command: string): command is CanonicalCommand {
  return Object.hasOwn(commands, command);
}

function resolveCommand(name: string): { readonly canonical: CanonicalCommand; readonly invokedAs: string } | undefined {
  if (isCommand(name)) return { canonical: name, invokedAs: name };
  if (Object.hasOwn(commandAliases, name)) {
    const target = commandAliases[name];
    if (target !== undefined) return { canonical: target, invokedAs: name };
  }
  return undefined;
}

function choose<const T extends string>(value: string, choices: readonly T[], label: string): T {
  const selected = choices.find((choice) => choice === value);
  if (selected === undefined) throw new Error(`${label} must be one of ${choices.join(', ')}`);
  return selected;
}

interface Invocation {
  readonly cwd: string;
  readonly home: string;
  readonly homeOverride?: string;
  readonly configDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly positionals: readonly string[];
  readonly io: CliIO;
  readonly commandArgs: readonly string[];
  readonly optionTokens: readonly string[];
  readonly value: (name: string) => string | undefined;
  readonly flag: (name: string) => boolean;
  readonly list: (name: string) => readonly string[];
  readonly print: (data: unknown, text?: string) => void;
}

function pstackOverride(args: Invocation): PstackMode | undefined {
  if (args.flag('pstack') && args.flag('no-pstack')) throw new Error('Choose either --pstack or --no-pstack');
  return args.flag('pstack') ? 'on' : args.flag('no-pstack') ? 'off' : undefined;
}

function preset(value: string): PolicyPreset {
  return choose(value, ['strict', 'standard', 'off'], 'Policy preset');
}

function doctorOptions(args: Invocation) {
  const mode = pstackOverride(args);
  const svegaBin = args.value('svega-bin');
  return {
    cwd: args.cwd, env: args.env, svegaRoot, currentVersion: cliVersion(),
    ...(args.homeOverride === undefined ? {} : { homeDir: args.homeOverride }),
    ...(mode === undefined ? {} : { pstackMode: mode }),
    ...(svegaBin === undefined ? {} : { svegaBin }),
    ...(args.io.formalTypedExecutor === undefined ? {} : { formalTypedExecutor: args.io.formalTypedExecutor }),
  };
}

async function repoRoot(cwd: string): Promise<string> {
  const syncRoot = gitWorktreeRootSync(cwd);
  if (syncRoot !== undefined) {
    if (syncRoot === '') throw new Error('fatal: not a git repository (or any of the parent directories): .git');
    return syncRoot;
  }
  return realpath(await gitWorktreeRoot(cwd));
}

async function assertStatePaths(args: Invocation, paths: readonly string[]): Promise<void> {
  const root = await repoRoot(args.cwd).catch(() => undefined);
  if (root !== undefined) await assertOutsideWorktree(root, ...paths);
}

function detectedRouting(args: Invocation, harnesses = detectInstalledHarnesses(args.home, args.env)) {
  return createAutoAgentRoutingConfig(harnesses.filter(isAgentHarness), {
    resolveBinary: () => undefined,
  });
}

function staticOptions(root: string, stack: StackId, scope: ChangedScope,
  policyPreset: PolicyPreset, env: NodeJS.ProcessEnv) {
  const worktreeId = computeWorktreeId(root);
  const packageManager = detectPackageManager(root);
  return {
    profile: {
      stack, worktreeRoot: root, worktreeId, baseRef: scope.baseRef, baseSha: scope.baseSha, scope,
      projectName: basename(root), workspaceRoots: detectWorkspaceRoots(root), policyPreset,
      ...(packageManager === undefined ? {} : { packageManager }),
    },
    cachePaths: resolveCachePaths(stack, worktreeId, env),
    svegaRoot,
  };
}

const jsStacks: ReadonlySet<StackId> = new Set(['node-ts', 'nextjs', 'nestjs', 'vue', 'mcp']);

async function onboardBaseline(args: Invocation, policyPreset: PolicyPreset) {
  const root = await repoRoot(args.cwd).catch(() => undefined);
  if (root === undefined) return undefined;
  const sha = await resolveCommit(root, 'HEAD').catch(() => undefined);
  if (sha === undefined) return undefined;
  const { stack } = await repository(args, root);
  const options = staticOptions(root, stack, { baseRef: 'HEAD', baseSha: sha, changedFiles: [], changedLines: new Map() },
    policyPreset, args.env);
  const path = join(options.cachePaths.baselineDir, `${sha}.json`);
  await assertOutsideWorktree(root, path);
  if (await loadBaseline(path) !== undefined) return path;
  const findings = jsStacks.has(stack) ? (await runTsJsPolicyAudit(options)).findings : [];
  await saveBaseline(path, buildBaselineSnapshot(findings));
  return path;
}

async function init(args: Invocation): Promise<number> {
  const configPath = join(args.configDir, 'config.json');
  const { config } = await loadSvegaConfig(configPath);
  const selectedPreset = args.value('preset');
  const currentVersion = cliVersion();
  const updated = {
    ...config,
    pstack: { mode: pstackOverride(args) ?? config.pstack.mode },
    policyPreset: selectedPreset === undefined ? config.policyPreset : preset(selectedPreset),
    lastInitVersion: currentVersion,
  };
  const harnesses = detectInstalledHarnesses(args.home, args.env);
  const agentsPath = join(args.configDir, 'agents.json');
  const routing = detectedRouting(args, harnesses);
  if (args.flag('dry-run')) {
    const hookEvents = Object.fromEntries(harnesses.map((harness) => [harness, harnessHookEvents(harness)]));
    const eventLines = harnesses.map((harness) => {
      const events = harnessHookEvents(harness);
      return `  Hook ${harness}: ${events.join(', ') || 'provider'}`;
    });
    args.print({ dryRun: true, config: updated, configPath, harnesses, hookEvents, routing },
      [`Svega init dry-run`,
        `  Config ${configPath}`,
        `  Harnesses ${harnesses.join(', ') || 'none detected'}`,
        ...eventLines].join('\n'));
    return 0;
  }
  await assertStatePaths(args, [configPath, agentsPath]);
  await assertHarnessPaths(args);
  const baseline = await onboardBaseline(args, updated.policyPreset);
  await saveSvegaConfig(updated, configPath);
  await saveAgentRoutingConfig(routing, agentsPath);
  const svegaBin = args.value('svega-bin');
  const installed = await installHarnesses({
    harnesses, homeDir: args.home, env: args.env, svegaRoot, currentVersion,
    ...(svegaBin === undefined ? {} : { svegaBin }),
  });
  const doctor = await inspectDoctor(args);
  const inRepo = (await repoRoot(args.cwd).catch(() => undefined)) !== undefined;
  const next = harnesses.length === 0
    ? `install an agent harness (${ALL_HARNESSES.join(', ')}), then run svega init again`
    : inRepo
      ? `open this repository in ${harnesses.join(' or ')} and type /svega`
      : `open a repository in ${harnesses.join(' or ')} and type /svega`;
  args.print({ dryRun: false, config: updated, configPath, agentsPath, harnesses: installed, routing, baseline, doctor, next },
    `Svega initialized
  Config ${configPath}
  Routing ${agentsPath}
${formatDoctorReportText(doctor)}
Next: ${next}`);
  return doctor.status === 'error' ? 1 : 0;
}

function required(value: string | undefined, label: string): string {
  if (!value?.trim()) throw new Error(`${label} is required`);
  return value;
}

async function configure(args: Invocation): Promise<number> {
  const [action = 'show', key, value] = args.positionals;
  const path = join(args.configDir, 'config.json');
  const { config } = await loadSvegaConfig(path);
  let updated = config;
  switch (action) {
    case 'show':
      args.print(config);
      return 0;
    case 'set':
      if (key === 'pstack') updated = {
        ...config, pstack: { mode: choose(required(value, 'pstack mode'), ['auto', 'on', 'off'], 'pstack mode') },
      };
      else if (key === 'policy-preset') updated = { ...config, policyPreset: preset(required(value, 'Policy preset')) };
      else throw new Error('Choose pstack or policy-preset');
      break;
    case 'add-resolver':
    case 'remove-resolver': {
      const scheme = required(key, 'Resolver scheme').toLowerCase();
      if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) throw new Error('Invalid resolver scheme');
      const packResolvers = config.packResolvers.filter((resolver) => resolver.scheme !== scheme);
      if (action === 'add-resolver') {
        required(args.commandArgs[0], '--command');
        packResolvers.push({ scheme, command: args.commandArgs });
      }
      updated = { ...config, packResolvers };
      break;
    }
    default: throw new Error(`Unknown config action: ${action}`);
  }
  await assertStatePaths(args, [path]);
  await saveSvegaConfig(updated, path);
  args.print(updated);
  return 0;
}

type RootDirentLike = { readonly name: string; isFile(): boolean; isSymbolicLink(): boolean };

function readRootEntriesSafe(root: string): readonly RootDirentLike[] | undefined {
  try {
    return readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

async function repositoryConfigHash(root: string, raw: string | undefined, preReadEntries?: readonly RootDirentLike[]) {
  const rootEntries = preReadEntries ?? readRootEntriesSafe(root) ?? [];
  const candidateNames = new Set<string>(
    rootEntries.filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => e.name),
  );
  const configs = [];
  for (const name of [...dependencyCruiserConfigs, ...playwrightConfigs]) {
    if (!candidateNames.has(name)) continue;
    const path = join(root, name);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const canonical = realpathSync(path);
    configs.push([name, isInside(root, canonical) ? computeConfigHash(readFileSync(canonical, 'utf8')) : canonical]);
  }
  return {
    configHash: computeConfigHash(configs.length === 0 ? raw ?? '' : [raw ?? null, configs]),
    hasExecutableConfig: raw !== undefined || configs.length > 0,
  };
}

async function repositoryTrust(root: string, inputs: Awaited<ReturnType<typeof repositoryConfigHash>>,
  store: Awaited<ReturnType<typeof loadTrustStore>>, identityRoot = root) {
  const primaryRoot = await gitPrimaryRepoRoot(identityRoot);
  const fallbackRepoRoots = primaryRoot === undefined ? [] : [primaryRoot];
  const hasRecordedTrust = [root, ...fallbackRepoRoots].some((candidate) => Object.hasOwn(store.repos, resolve(candidate)));
  return evaluateRepoTrust({
    repoRoot: root,
    store,
    ...inputs,
    hasExecutableConfig: inputs.hasExecutableConfig || hasRecordedTrust,
    fallbackRepoRoots,
  });
}

async function inspectDoctor(args: Invocation, includeFeatureCoverage = false): Promise<DoctorReport> {
  const report = await runDoctor(doctorOptions(args));
  const root = report.worktreeRoot;
  const checks = await Promise.all(report.checks.map(async (check): Promise<DoctorReport['checks'][number]> => {
    if (check.id !== 'trust' || check.status === 'error') return check;
    try {
      const [store, raw] = await Promise.all([loadTrustStore(join(args.configDir, 'trust.json')), readRepoConfigText(root)]);
      const details = await repositoryTrust(root, await repositoryConfigHash(root, raw), store);
      const status = details.status === 'untrusted' || details.status === 'changed' ? 'warn' : 'ok';
      return { ...check, status, message: details.status, details };
    } catch (error) {
      return { id: check.id, status: 'error', message: error instanceof Error ? error.message : String(error) };
    }
  }));
  if (includeFeatureCoverage) {
    try {
      const changedFiles = (await computeChangedScope(root, args.value('base') ?? 'HEAD')).changedFiles;
      if (changedFiles.length > 0) {
        const repo = await repository(args, root);
        const resolved = await resolvePolicy(args, repo, undefined, undefined, true);
        const coverage = featureCoverageCheck(changedFiles, {
          featureMap: resolved.policy.verify?.featureMap ?? [],
          drivers: resolved.policy.verify?.drivers ?? [],
          isTrusted: (origin) => isExecutableOriginTrusted(origin, repo, resolved),
          bug: false,
        });
        if (coverage !== undefined) checks.push(coverage);
      }
    } catch {
      checks.push({
        id: 'feature-coverage',
        status: 'warn',
        message: 'Feature coverage could not be checked. Review repository scope and policy configuration, then rerun svega doctor.',
      });
    }
  }
  const status = checks.some((check) => check.status === 'error') ? 'error'
    : checks.some((check) => check.status === 'warn') ? 'warn' : 'ok';
  return { ...report, status, checks };
}

async function inspectPackTrust(args: Invocation, root: string) {
  try {
    const repo = await repository(args, root);
    const resolved = await resolvePolicy(args, repo);
    const executables = readinessExecutables(repo, resolved)
      .filter((executable) => executable.layer !== 'core' && executable.layer !== 'repo');
    const appliedPacks = new Set(executables.map(({ packId }) => packId));
    const grouped = new Map<string, { readonly blocked: { readonly kind: 'check' | 'test' | 'workflow'; readonly id: string }[]; readonly fix: string }>();
    for (const executable of executables) {
      if (executable.trusted || executable.kind === 'pattern' || executable.kind === 'architecture') continue;
      const existing = grouped.get(executable.packId);
      const entry = { kind: executable.kind, id: executable.id };
      if (existing === undefined) {
        grouped.set(executable.packId, { blocked: [entry], fix: executable.fix ?? 'svega trust approve' });
      } else {
        existing.blocked.push(entry);
      }
    }
    const packs = [...grouped.entries()].map(([id, { blocked, fix }]) => ({ id, blocked, fix }));
    const lines: string[] = [];
    if (packs.length > 0) {
      lines.push(`Pack trust — ${packs.length} ${packs.length === 1 ? 'pack' : 'packs'} blocked`);
      for (const pack of packs) {
        const count = pack.blocked.length;
        lines.push(`  ${pack.id}: ${count} ${count === 1 ? 'command' : 'commands'} blocked. Run: ${pack.fix}`);
      }
    } else if (appliedPacks.size > 0) {
      lines.push(`Pack trust — ${appliedPacks.size} applied ${appliedPacks.size === 1 ? 'pack' : 'packs'} trusted`);
    }
    return { packs, lines };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { packs: [] as readonly { readonly id: string; readonly blocked: readonly { readonly kind: 'check' | 'test' | 'workflow'; readonly id: string }[]; readonly fix: string }[], lines: [`Pack trust — unavailable: ${message}`] };
  }
}

async function trust(args: Invocation): Promise<number> {
  const [action = 'status', pattern] = args.positionals;
  const path = join(args.configDir, 'trust.json');
  let store = await loadTrustStore(path);
  if (action === 'add-source' || action === 'remove-source') {
    const source = required(pattern, 'Source pattern');
    store = action === 'add-source' ? addTrustedSource(store, source) : removeTrustedSource(store, source);
    await assertStatePaths(args, [path]);
    await saveTrustStore(store, path);
    const root = await repoRoot(args.cwd).catch(() => undefined);
    if (root === undefined) {
      args.print({ trustedSources: store.trustedSources });
      return 0;
    }
    const inputs = await repositoryConfigHash(root, await readRepoConfigText(root));
    const packTrust = await inspectPackTrust(args, root);
    const result = {
      repoRoot: root, ...(await repositoryTrust(root, inputs, store)), trustedSources: store.trustedSources, packs: packTrust.packs,
    };
    args.print(result, [`Repository trust — ${result.status} (${root})`, ...packTrust.lines].join('\n'));
    return 0;
  }
  const root = await repoRoot(args.cwd);
  const inputs = await repositoryConfigHash(root, await readRepoConfigText(root));
  if (action === 'approve') {
    store = approveRepoTrust(store, root, inputs.configHash);
  } else if (action === 'revoke') {
    store = revokeRepoTrust(store, root);
  } else if (action !== 'status') {
    throw new Error(`Unknown trust action: ${action}`);
  }
  if (action !== 'status') {
    await assertOutsideWorktree(root, path);
    await saveTrustStore(store, path);
  }
  const packTrust = await inspectPackTrust(args, root);
  const result = {
    repoRoot: root, ...(await repositoryTrust(root, inputs, store)), trustedSources: store.trustedSources, packs: packTrust.packs,
  };
  args.print(result, [`Repository trust — ${result.status} (${root})`, ...packTrust.lines].join('\n'));
  return 0;
}

function packScope(value: string): PackScope {
  return choose(value, ['personal', 'org', 'team', 'product', 'project'], 'Pack scope');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function packResolverOptions(args: Invocation, worktreeRoot: string) {
  return { cachePacksDir: join(resolveCacheRoot(args.env), 'packs'), worktreeRoot, env: args.env };
}

async function repository(
  args: Invocation,
  cwd = args.cwd,
  approvalRoot?: string,
  identityRoot?: string,
  preResolved?: { readonly root: string; readonly roots: readonly string[] },
) {
  const root = preResolved?.root ?? await repoRoot(cwd);
  const identityBase = identityRoot ?? root;
  const configDirStat = lstatSync(args.configDir, { throwIfNoEntry: false });
  const configDirPresent = configDirStat !== undefined;
  const configOutsidePaths = configDirPresent
    ? [
      dirname(args.configDir),
      args.configDir,
      ...['config.json', 'trust.json', 'packs.json', 'agents.json', 'extensions.json'].map((file) => join(args.configDir, file)),
    ]
    : [dirname(args.configDir), args.configDir];
  if (preResolved !== undefined) {
    await assertOutsideResolvedWorktrees(preResolved.roots, ...configOutsidePaths);
  } else {
    await assertOutsideWorktree(root, ...configOutsidePaths);
  }
  const rootEntries = readRootEntriesSafe(root);
  const rootCandidateFiles = rootEntries === undefined
    ? undefined
    : new Set(rootEntries.filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => e.name));
  const configPath = join(args.configDir, 'config.json');
  const trustPath = join(args.configDir, 'trust.json');
  const projectsPath = join(args.configDir, 'projects.json');
  const [global, raw, store, projects, manifest, remote] = await Promise.all([
    configDirPresent
      ? loadSvegaConfig(configPath)
      : Promise.resolve({ config: createDefaultSvegaConfig(), source: 'default' as const, path: configPath }),
    rootCandidateFiles !== undefined && !rootCandidateFiles.has('.svega.json')
      ? Promise.resolve(undefined)
      : readRepoConfigText(root),
    configDirPresent
      ? loadTrustStore(trustPath)
      : Promise.resolve({ version: 1 as const, repos: {}, trustedSources: [] }),
    configDirPresent
      ? loadProjectScopeConfig(projectsPath)
      : Promise.resolve({ config: createDefaultProjectScopeConfig(), source: 'default' as const, path: projectsPath }),
    rootCandidateFiles !== undefined && !rootCandidateFiles.has('package.json')
      ? Promise.resolve(undefined)
      : readJsonIfExists(join(root, 'package.json')).catch(() => undefined),
    readRemoteOriginUrlFast(identityBase, args.home, args.env),
  ]);
  const overlay = raw === undefined ? undefined : parseRepoOverlayConfig(raw, join(root, '.svega.json'));
  const packageName = isRecord(manifest) && typeof manifest.name === 'string' ? manifest.name : undefined;
  const identity = repoIdentity({ root: identityBase, remoteUrl: remote, ...(packageName === undefined ? {} : { packageName }) });
  const scope = matchWorkspaceScope({
    cwd: identityBase, remoteUrl: remote, hasOverlayFile: overlay !== undefined, config: projects.config,
    ...(packageName === undefined ? {} : { packageName }),
  });
  const stack = overlay?.stack ?? (scope.managed ? scope.stack : undefined) ?? detectStack(root);
  const dependencies = isRecord(manifest)
    ? ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
      .flatMap((key) => isRecord(manifest[key]) ? Object.keys(manifest[key]) : [])
    : [];
  const inputs = await repositoryConfigHash(root, raw, rootEntries);
  return { root, ...(identityRoot === undefined ? {} : { identityRoot: identityBase }), global, overlay,
    trust: await repositoryTrust(approvalRoot ?? root, inputs, store, identityBase), store, projects, scope,
    stack, name: identity.repoName, org: identity.org, dependencies, configDirPresent };
}

async function missionPackRegistration(registration: PackRegistration, repoRoot: string): Promise<PackRegistration> {
  const parsed = parsePackSource(registration.source, repoRoot);
  if (parsed.kind !== 'file') return registration;
  const canonical = await prospectivePath(parsed.path);
  if (!isInside(repoRoot, canonical)) return registration;
  const path = isInside(repoRoot, parsed.path) ? parsed.path : canonical;
  return { ...registration, source: `./${relative(repoRoot, path)}` };
}

async function resolvePolicy(args: Invocation, repo: Awaited<ReturnType<typeof repository>>, files?: readonly string[],
  mission?: { readonly source: Pick<Repository, 'root' | 'name' | 'org'>; readonly forPreparation: boolean },
  readOnly: boolean | 'feature' | { readonly landedSourceRoot: string } = false) {
  const { root, global, overlay, stack, name, org, dependencies } = repo;
  const registrations: readonly PackRegistration[] = repo.configDirPresent === false
    ? []
    : await loadPackRegistry(join(args.configDir, 'packs.json'));
  if (readOnly === 'feature') await assertFeatureSources({ root, status: repo.trust.status, store: repo.store,
    overlayPacks: overlay?.packs ?? [], registrations });
  const sourceOptions = { ...packResolverOptions(args, root), offline: true };
  const requested = new Set(overlay?.packs);
  const registeredIds = new Set(registrations.map(({ id }) => id));
  const local = [...requested].filter((id) => !registeredIds.has(id)).map((source): PackRegistration => {
    if (parsePackSource(source, root).kind !== 'in-repo') {
      throw new Error(`Repository overlays may reference registered packs or repository-relative paths: ${source}`);
    }
    return { id: source, source, addedAt: '' };
  });
  if (registrations.length || local.length) await assertOutsideWorktree(root, sourceOptions.cachePacksDir);
  const landedRegistrations = typeof readOnly === 'object'
    ? await prepareLandedSources({ root, status: repo.trust.status, store: repo.store,
      overlayPacks: overlay?.packs ?? [], registrations }, readOnly.landedSourceRoot)
    : undefined;
  const failedPinned: { readonly registration: PackRegistration; readonly pinnedManifest: PolicyPackManifest; readonly error: unknown }[] = [];
  const resolved = (await Promise.all([...registrations, ...local].map(async (registration) => {
    const repoLocal = !registeredIds.has(registration.id);
    if (!repoLocal && registration.sha256 === undefined) throw new Error(`Pack ${registration.id} requires a SHA-256 pin. Run: svega pack sync`);
    const source = mission === undefined || repoLocal ? registration : await missionPackRegistration(registration, mission.source.root);
    const directory = mission?.forPreparation && repoLocal ? await readWorktreeDirectoryPack(source.source, root) : undefined;
    const landedRegistration = landedRegistrations === undefined ? undefined : landedRegistrations.get(registration.id);
    if (landedRegistrations !== undefined && !repoLocal && landedRegistration === undefined) {
      throw new Error(`Landed pack mapping is missing for ${registration.id}.`);
    }
    try {
      const resolved = directory ?? await (landedRegistration === undefined
        ? (readOnly ? resolvePackSourceReadOnly(source, sourceOptions) : resolvePackSource(source, sourceOptions))
        : resolvePackSourceReadOnly(landedRegistration, sourceOptions));
      return [{ ...resolved, registration, repoLocal }];
    } catch (error) {
      const pinnedManifest = repoLocal || mission !== undefined || landedRegistrations !== undefined
        ? undefined
        : await readVerifiedPinnedPackManifest(source, sourceOptions);
      if (pinnedManifest === undefined) throw error;
      failedPinned.push({ registration, pinnedManifest, error });
      return [];
    }
  }))).flat();
  const matchFiles = files ?? ([...resolved.map(({ manifest }) => manifest), ...failedPinned.map(({ pinnedManifest }) => pinnedManifest)]
    .some(({ match }) => match?.files?.length)
    ? ((await tryListWorktreeFilesFast(root, 'cached-and-others'))
      ?? (await execGit(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)) : []);
  const identity = mission?.source ?? { root: repo.identityRoot ?? root, name, org };
  const context = { cwd: identity.root, stack, repoName: identity.name, dependencies, files: matchFiles,
    ...(identity.org === undefined ? {} : { org: identity.org }) };
  for (const { registration, pinnedManifest, error } of failedPinned) {
    if (matchesPack(pinnedManifest, context) || (repo.trust.status === 'trusted' && requested.has(registration.id))) throw error;
  }
  const byId = new Map(resolved.map((entry) => [entry.registration.id, entry]));
  const ordered = new Map<string, typeof resolved[number]>();
  const visiting = new Set<string>();
  function include(entry: typeof resolved[number]): void {
    const id = entry.registration.id;
    if (ordered.has(id)) return;
    if (visiting.has(id)) throw new Error(`Circular policy pack inheritance at ${id}`);
    visiting.add(id);
    for (const parent of entry.manifest.extends ?? []) {
      if (parent === 'core') continue;
      const failedParent = failedPinned.find(({ registration }) => registration.id === parent)
        ?? (byId.has(parent) ? undefined : failedPinned.find(({ pinnedManifest }) => pinnedManifest.id === parent));
      if (failedParent !== undefined) throw failedParent.error;
      const parentEntry = byId.get(parent) ?? resolved.find(({ manifest }) => manifest.id === parent);
      if (parentEntry === undefined) throw new Error(`Policy pack ${id} extends an unknown pack: ${parent}`);
      include(parentEntry);
    }
    visiting.delete(id);
    ordered.set(id, entry);
  }
  for (const entry of resolved) {
    if (entry.repoLocal || matchesPack(entry.manifest, context)
      || (repo.trust.status === 'trusted' && requested.has(entry.registration.id))) include(entry);
  }
  const entries = [...ordered.values()].map((pack): PolicyPackEntry => ({
    manifest: pack.manifest, source: pack.registration.source, packDir: pack.packDir,
    layer: pack.repoLocal ? 'repo' : (pack.registration.scope ?? pack.manifest.scope),
    ...('sha256' in pack && typeof pack.sha256 === 'string' ? { sha256: pack.sha256 } : {}),
  }));
  if (overlay !== undefined) {
    const { stack: _stack, pstack: _pstack, packs: _packs, ...capabilities } = overlay;
    entries.push({
      manifest: { ...capabilities, version: 1, id: 'repo', name: 'Repository overlay', scope: 'project' },
      source: 'repo:overlay', layer: 'repo', packDir: root,
    });
  }
  const policy = mergeResolvedPolicy(entries, global.config.policyPreset);
  return { policy, entries, packs: [...ordered.values()] };
}

function mergeResolvedPolicy(entries: readonly PolicyPackEntry[], policyPreset: PolicyPreset) {
  const merged = mergePolicyPacks(entries, { policyPreset, currentVersion: cliVersion() });
  return {
    ...merged,
    workflows: merged.workflows.map((workflow) => ({
      ...workflow, command: expandPackVars(workflow.command, workflow.origin.packDir),
    })),
  };
}

function splitCommaValues(values: readonly string[]): readonly string[] {
  return values.flatMap((entry) => entry.split(',')).map((part) => part.trim()).filter(Boolean);
}

async function readBytesIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function restoreBytesOrRemove(path: string, previous: Buffer | undefined, mode = 0o600): Promise<void> {
  if (previous === undefined) {
    await rm(path, { force: true }).catch(() => undefined);
    return;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 }).catch(() => undefined);
  await writeFile(path, previous, { mode }).catch(() => undefined);
  await chmod(path, mode).catch(() => undefined);
}

async function assertWritableIfExists(path: string): Promise<void> {
  const info = statSync(path, { throwIfNoEntry: false });
  if (info === undefined) return;
  if (info.isDirectory()) throw new Error(`Expected a file but found a directory at ${path}`);
  await access(path, constants.W_OK);
}

async function assertOutsideAllWorktrees(root: string, ...paths: readonly string[]): Promise<void> {
  await assertOutsideWorktree(root, ...paths);
}

async function findCoveringProjectPacks(
  registrations: readonly PackRegistration[],
  excludePackId: string,
  root: string,
  matchContext: { readonly cwd: string; readonly stack: StackId; readonly repoName: string; readonly org?: string },
): Promise<readonly string[]> {
  const covered: string[] = [];
  for (const reg of registrations) {
    if (reg.id === excludePackId) continue;
    const parsed = parsePackSource(reg.source, root);
    if (parsed.kind !== 'file' && parsed.kind !== 'in-repo') continue;
    const manifestPath = statSync(parsed.path, { throwIfNoEntry: false })?.isDirectory()
      ? join(parsed.path, 'svega-pack.json')
      : parsed.path;
    const raw = await readJsonIfExists(manifestPath).catch(() => undefined);
    if (raw === undefined) continue;
    try {
      const manifest = validatePolicyPack(raw);
      if ((reg.scope ?? manifest.scope) === 'project' && matchesPack(manifest, matchContext)) {
        covered.push(reg.id);
      }
    } catch {
      continue;
    }
  }
  return covered;
}

async function collectMatchingPackFormalDirs(
  registrations: readonly PackRegistration[],
  root: string,
  matchContext: PackMatchContext,
  cachePacksDir: string,
  existing?: { readonly manifest: PolicyPackManifest; readonly packDir: string },
): Promise<readonly { readonly dir: string; readonly packId?: string; readonly packScope?: PackLayer }[]> {
  const dirs: { readonly dir: string; readonly packId?: string; readonly packScope?: PackLayer }[] = [];
  const seen = new Set<string>();
  const addDir = (dir: string, packId: string, packScope: PackLayer): void => {
    const resolvedDir = resolve(dir);
    if (seen.has(resolvedDir)) return;
    seen.add(resolvedDir);
    dirs.push({ dir: resolvedDir, packId, packScope });
  };

  for (const reg of registrations) {
    try {
      const resolved = await resolvePackSourceReadOnly(reg, { cachePacksDir, worktreeRoot: root });
      if (!matchesPack(resolved.manifest, matchContext)) continue;
      if (resolved.manifest.formalDir !== undefined) {
        addDir(
          resolvePolicyAsset(resolved.packDir, resolved.manifest.formalDir),
          resolved.manifest.id,
          reg.scope ?? resolved.manifest.scope,
        );
      }
    } catch {
      continue;
    }
  }

  if (existing !== undefined && existing.manifest.formalDir !== undefined) {
    try {
      addDir(
        resolvePolicyAsset(existing.packDir, existing.manifest.formalDir),
        existing.manifest.id,
        existing.manifest.scope,
      );
    } catch {
      // ignore missing/invalid formalDir during preview
    }
  }

  return dirs;
}

async function readBootstrapRepoIdentity(root: string): Promise<{ readonly org?: string; readonly name: string }> {
  const [pkgRaw, remoteUrl] = await Promise.all([
    readJsonIfExists(join(root, 'package.json')).catch(() => undefined),
    readRemoteOriginUrlFast(root, homedir()),
  ]);
  const packageName = isRecord(pkgRaw) && typeof pkgRaw.name === 'string' ? pkgRaw.name : undefined;
  const identity = repoIdentity({ root, remoteUrl, ...(packageName === undefined ? {} : { packageName }) });
  return {
    ...(identity.org === undefined ? {} : { org: identity.org }),
    name: identity.repoName,
  };
}

async function readPstackEnabledReadOnly(args: Invocation, root: string): Promise<boolean> {
  const [global, overlay] = await Promise.all([
    loadSvegaConfig(join(args.configDir, 'config.json')).catch(() => undefined),
    readRepoOverlayConfig(root).catch(() => undefined),
  ]);
  const skills = discoverSkillEcosystem({ homeDir: args.home, env: args.env, svegaRoot });
  const pstack = resolvePstackConfig({
    detected: skills.hasPstack,
    env: args.env,
    ...(overlay?.pstack === undefined ? {} : { repoEnabled: overlay.pstack.enabled }),
    ...(global !== undefined && global.source === 'file' ? { globalMode: global.config.pstack.mode } : {}),
    ...(skills.pstackSkillPath === undefined ? {} : { skillPath: skills.pstackSkillPath }),
    ...(skills.pstackAdapterPath === undefined ? {} : { adapterPath: skills.pstackAdapterPath }),
  });
  return pstack.enabled;
}

function formatPromoteMatch(match: PolicyPackManifest['match']): string {
  if (match === undefined) return '(none)';
  const parts: string[] = [];
  if (match.orgs?.length) parts.push(`orgs ${match.orgs.join(', ')}`);
  if (match.repos?.length) parts.push(`repos ${match.repos.join(', ')}`);
  if (match.stacks?.length) parts.push(`stacks ${match.stacks.join(', ')}`);
  if (match.paths?.length) parts.push(`paths ${match.paths.join(', ')}`);
  if (match.dependencies?.length) parts.push(`dependencies ${match.dependencies.join(', ')}`);
  if (match.files?.length) parts.push(`files ${match.files.join(', ')}`);
  return parts.join('; ') || '(none)';
}

function formatShellPath(value: string): string {
  return /\s/.test(value) ? quoteShellArg(value) : value;
}

async function packBootstrap(args: Invocation): Promise<number> {
  const root = await repoRoot(args.cwd).catch(() => undefined);
  if (root === undefined) throw new Error('Run svega pack generate inside a Git repository.');

  const apply = args.flag('apply');
  const explicitId = args.value('id');
  const repoInfo = await readBootstrapRepoIdentity(root);
  const packId = explicitId === undefined ? derivePackId(repoInfo) : validatePackId(explicitId);
  const packsRoot = join(args.configDir, 'packs');
  const packDir = join(packsRoot, packId);
  const manifestPath = join(packDir, 'svega-pack.json');
  const registryPath = join(args.configDir, 'packs.json');
  const trustPath = join(args.configDir, 'trust.json');
  const statePath = join(args.configDir, 'bootstrap', `${packId}.json`);

  const [existingRaw, stateRaw, registrations, pstackEnabled] = await Promise.all([
    readJsonIfExists(manifestPath),
    readJsonIfExists(statePath).catch(() => undefined),
    loadPackRegistry(registryPath),
    readPstackEnabledReadOnly(args, root),
  ]);

  const existing = existingRaw === undefined ? undefined : validatePolicyPack(existingRaw);
  if (existing !== undefined && existing.id !== packId) {
    throw new Error(`Existing manifest at ${manifestPath} has ID "${existing.id}", expected "${packId}".`);
  }
  const applied = parseBootstrapState(stateRaw);
  const stack = detectStack(root);
  const cachePaths = resolveCachePaths(stack, computeWorktreeId(root), args.env);
  const matchContext: PackMatchContext = {
    cwd: root,
    stack,
    repoName: repoInfo.name,
    ...(repoInfo.org === undefined ? {} : { org: repoInfo.org }),
  };
  const [mined, packFormalDirs] = await Promise.all([
    args.flag('skip-history') || args.flag('no-mine')
      ? Promise.resolve([])
      : mineMistakeClasses({ worktreeRoot: root, cachePaths }).catch(() => []),
    collectMatchingPackFormalDirs(
      registrations,
      root,
      matchContext,
      cachePaths.packsDir,
      existing === undefined ? undefined : { manifest: existing, packDir },
    ),
  ]);

  const proposal = scanRepository({
    worktreeRoot: root,
    repo: repoInfo,
    ...(existing === undefined ? {} : { existing }),
    ...(applied === undefined ? {} : { applied }),
    mined,
    pstackEnabled,
    packId,
    packFormalDirs,
    modelHints: args.flag('model-hints'),
  });

  const selection: BootstrapSelection = {
    include: splitCommaValues(args.list('include')),
    exclude: splitCommaValues(args.list('exclude')),
  };

  const now = new Date().toISOString();
  const currentVersion = cliVersion();
  const built = buildBootstrapManifest(proposal, selection, {
    ...(existing === undefined ? {} : { existing }),
    ...(applied === undefined ? {} : { applied }),
    now,
    bootstrapVersion: currentVersion,
  });

  if (!apply) {
    const alreadyCoveredBy = await findCoveringProjectPacks(registrations, packId, root, {
      cwd: root,
      stack,
      repoName: repoInfo.name,
      ...(repoInfo.org === undefined ? {} : { org: repoInfo.org }),
    });
    args.print(
      { proposal, selection, manifest: built.manifest, packDir },
      formatBootstrapText(proposal, selection, {
        packDir,
        ...(existing === undefined ? {} : { existing }),
        pstackEnabled,
        alreadyCoveredBy,
      }),
    );
    return 0;
  }

  if (dirname(packDir) !== packsRoot || basename(packDir) !== packId) {
    throw new Error(`Invalid pack directory path for ${packId}.`);
  }
  const resolverOptions = packResolverOptions(args, root);
  await assertOutsideAllWorktrees(root, packDir, registryPath, trustPath, statePath, resolverOptions.cachePacksDir);

  const existingReg = registrations.find((entry) => entry.id === packId);
  if (existingReg !== undefined) {
    const parsedSource = parsePackSource(existingReg.source, root);
    const sameTarget = (parsedSource.kind === 'file' || parsedSource.kind === 'in-repo')
      && await prospectivePath(parsedSource.path) === await prospectivePath(packDir);
    if (!sameTarget) {
      throw new Error(`Pack ${packId} is registered from ${existingReg.source}. Use --id or svega pack unregister ${packId}.`);
    }
  }

  const packDirExisted = statSync(packDir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  const [prevManifestBytes, prevRegistryBytes, prevTrustBytes, prevStateBytes, currentTrustStore] = await Promise.all([
    readBytesIfExists(manifestPath),
    readBytesIfExists(registryPath),
    readBytesIfExists(trustPath),
    readBytesIfExists(statePath),
    loadTrustStore(trustPath),
  ]);

  const currentDirSha = packDirExisted ? await computeDirectorySha256(packDir) : undefined;
  const alreadyCoherent = packDirExisted
    && built.written.length === 0
    && existingReg !== undefined
    && currentDirSha !== undefined
    && existingReg.sha256?.toLowerCase() === currentDirSha
    && isTrustedSource(packDir, currentTrustStore);

  let sha256 = currentDirSha ?? '';
  if (alreadyCoherent && applied?.bootstrapVersion !== currentVersion) {
    await assertWritableIfExists(statePath);
    await writeJsonAtomic(statePath, built.state);
  } else if (!alreadyCoherent) {
    let stagingDir: string | undefined;
    let createdPackDir = false;
    let modifiedManifest = false;
    let modifiedRegistry = false;
    let modifiedTrust = false;
    let modifiedState = false;

    try {
      if (!packDirExisted) {
        await mkdir(packsRoot, { recursive: true, mode: 0o700 });
        stagingDir = await mkdtemp(join(packsRoot, `.staging-${packId}-`));
        const stagedManifestPath = join(stagingDir, 'svega-pack.json');
        await writeFile(stagedManifestPath, JSON.stringify(built.manifest, null, 2) + '\n', { mode: 0o600 });
        await resolvePackSource(
          { id: packId, source: stagingDir, addedAt: now },
          { ...resolverOptions, inspectAssets: true },
        );
        await rename(stagingDir, packDir);
        stagingDir = undefined;
        createdPackDir = true;
      } else if (built.written.length > 0) {
        await mkdir(resolverOptions.cachePacksDir, { recursive: true, mode: 0o700 });
        stagingDir = await mkdtemp(join(resolverOptions.cachePacksDir, `.staging-${packId}-`));
        await cp(packDir, stagingDir, { recursive: true });
        await writeFile(join(stagingDir, 'svega-pack.json'), JSON.stringify(built.manifest, null, 2) + '\n', { mode: 0o600 });
        await resolvePackSource(
          { id: packId, source: stagingDir, addedAt: now },
          { ...resolverOptions, inspectAssets: true },
        );
        await rm(stagingDir, { recursive: true, force: true });
        stagingDir = undefined;
        await writeJsonAtomic(manifestPath, built.manifest);
        modifiedManifest = true;
      }

      sha256 = await computeDirectorySha256(packDir);
      const nextReg: PackRegistration = {
        id: packId,
        source: packDir,
        scope: 'project',
        sha256,
        addedAt: existingReg?.addedAt ?? now,
        lastSyncedAt: now,
      };
      const nextRegistrations = existingReg === undefined
        ? [...registrations, nextReg]
        : registrations.map((entry) => entry.id === packId ? nextReg : entry);
      await assertWritableIfExists(registryPath);
      await savePackRegistry(nextRegistrations, registryPath);
      modifiedRegistry = true;

      await assertWritableIfExists(trustPath);
      const nextTrust = addTrustedSource(currentTrustStore, packDir);
      await saveTrustStore(nextTrust, trustPath);
      modifiedTrust = true;

      await assertWritableIfExists(statePath);
      await writeJsonAtomic(statePath, built.state);
      modifiedState = true;

      const repoCheck = await repository(args, root);
      const resolvedCheck = await resolvePolicy(args, repoCheck);
      if (!resolvedCheck.policy.packs.some((entry) => entry.id === packId)) {
        throw new Error(`Applied pack ${packId} did not match repository ${root}.`);
      }
    } catch (error) {
      if (stagingDir !== undefined) await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      if (modifiedState) await restoreBytesOrRemove(statePath, prevStateBytes);
      if (modifiedTrust) await restoreBytesOrRemove(trustPath, prevTrustBytes);
      if (modifiedRegistry) await restoreBytesOrRemove(registryPath, prevRegistryBytes);
      if (createdPackDir) await rm(packDir, { recursive: true, force: true }).catch(() => undefined);
      else if (modifiedManifest) await restoreBytesOrRemove(manifestPath, prevManifestBytes);
      throw error;
    }
  }

  let baselineStatus: 'seeded' | 'skipped' | 'failed' = 'skipped';
  let baselineNote = 'baseline: skipped (--no-baseline)';
  let baselineError: string | undefined;

  if (!args.flag('no-baseline')) {
    const headSha = await resolveCommit(root, 'HEAD').catch(() => undefined);
    if (headSha === undefined) {
      baselineStatus = 'skipped';
      baselineNote = 'baseline: skipped (no commit)';
    } else {
      const repoForBaseline = await repository(args, root);
      const baselineFile = join(cacheFor(args, repoForBaseline).baselineDir, `${headSha}.json`);
      const existingBaseline = alreadyCoherent ? await loadBaseline(baselineFile).catch(() => undefined) : undefined;
      if (existingBaseline !== undefined) {
        baselineStatus = 'seeded';
        baselineNote = `baseline: seeded (${existingBaseline.fingerprints.length} fingerprints)`;
      } else {
        try {
          const { snapshot } = await updateBaselineForCommit(args, repoForBaseline, headSha);
          baselineStatus = 'seeded';
          baselineNote = `baseline: seeded (${snapshot.fingerprints.length} fingerprints)`;
        } catch (error) {
          baselineStatus = 'failed';
          baselineError = error instanceof Error ? error.message : String(error);
          baselineNote = `Pack applied. Baseline failed: ${baselineError}`;
        }
      }
    }
  }

  const commandLines: string[] = [];
  for (const checkDef of built.manifest.checks ?? []) {
    commandLines.push(`  check:${checkDef.id}   ${checkDef.command}`);
  }
  for (const [mode, spec] of Object.entries(built.manifest.tests ?? {})) {
    commandLines.push(`  test:${mode}   ${spec.command}`);
  }

  const payload = {
    applied: true,
    packId,
    packDir,
    sha256,
    written: built.written,
    baseline: baselineStatus,
    ...(baselineError === undefined ? {} : { baselineError }),
  };

  const textLines: string[] = alreadyCoherent
    ? ['Nothing to add.', `  pack: ${packDir}`, `  sha256: ${sha256}`, baselineNote]
    : [
      `Applied project pack ${packId}`,
      `  pack: ${packDir}`,
      `  sha256: ${sha256}`,
      ...(commandLines.length > 0 ? ['Will run on `svega check`:', ...commandLines] : []),
      baselineNote,
    ];
  textLines.push(baselineStatus === 'failed' ? 'next: svega baseline record' : 'next: svega check');

  args.print(payload, textLines.join('\n'));
  return baselineStatus === 'failed' ? 1 : 0;
}

async function packPromote(args: Invocation, operand: string | undefined): Promise<number> {
  const id = required(operand, 'Pack ID');
  const to = choose(required(args.value('to'), '--to'), ['team', 'org'], '--to');
  const registryPath = join(args.configDir, 'packs.json');
  const registrations = await loadPackRegistry(registryPath);
  const reg = registrations.find((entry) => entry.id === id);
  if (reg === undefined) throw new Error(`Pack is not registered: ${id}`);
  if (reg.sha256 === undefined) throw new Error(`Pack ${id} requires a SHA-256 pin. Run: svega pack sync`);

  const parsedSource = parsePackSource(reg.source, args.cwd);
  if (parsedSource.kind !== 'file' && parsedSource.kind !== 'in-repo') {
    throw new Error(`Pack ${id} must resolve to a local directory to promote: ${reg.source}`);
  }
  const sourceDir = await realpath(parsedSource.path);
  if (!(await lstat(sourceDir)).isDirectory()) {
    throw new Error(`Pack ${id} must be a local directory to promote: ${sourceDir}`);
  }

  const currentSha = await computeDirectorySha256(sourceDir);
  const expectedSha = reg.sha256.toLowerCase();
  if (currentSha !== expectedSha) {
    throw new Error(
      `SHA-256 mismatch for pack ${reg.id}: expected ${expectedSha}, got ${currentSha}. The pack changed after it was pinned. Review the diff, then run: svega pack sync --update-all-checksums`,
    );
  }

  const manifest = validatePolicyPack(await readJsonIfExists(join(sourceDir, 'svega-pack.json')));
  const explicitNewId = args.value('id');
  const promoted = promotePolicyPack(manifest, {
    to,
    ...(explicitNewId === undefined ? {} : { id: explicitNewId }),
    matchOrgs: splitCommaValues(args.list('match-org')),
    matchRepos: splitCommaValues(args.list('match-repo')),
    keepExecutables: args.flag('include-checks-tests-and-verify') || args.flag('keep-executables'),
    packDir: sourceDir,
  });

  const explicitOut = args.value('out');
  const outPath = explicitOut === undefined
    ? join(args.configDir, 'exports', `${promoted.manifest.id}.tgz`)
    : resolve(args.cwd, explicitOut);
  const isTgz = outPath.endsWith('.tgz');
  await assertStatePaths(args, isTgz ? [outPath, `${outPath}.sha256`] : [outPath]);

  const cacheRoot = resolve(resolveCacheRoot(args.env));
  await assertStatePaths(args, [cacheRoot]);
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(cacheRoot, '.promote-'));
  let sha256: string;
  try {
    const scratchPack = join(scratch, 'pack');
    await cp(sourceDir, scratchPack, { recursive: true });
    await writeFile(join(scratchPack, 'svega-pack.json'), JSON.stringify(promoted.manifest, null, 2) + '\n', { mode: 0o600 });
    const root = await repoRoot(args.cwd).catch(() => args.cwd);
    await resolvePackSource(
      { id: promoted.manifest.id, source: scratchPack, addedAt: '' },
      { ...packResolverOptions(args, root), inspectAssets: true },
    );

    if (isTgz) {
      const bundle = await bundlePolicyPack(scratchPack, outPath);
      sha256 = bundle.sha256;
    } else {
      const existingOut = statSync(outPath, { throwIfNoEntry: false });
      if (existingOut !== undefined) {
        if (!existingOut.isDirectory()) throw new Error(`Promote output path already exists and is not a directory: ${outPath}`);
        if ((await readdir(outPath)).length > 0) throw new Error(`Promote output directory must be empty: ${outPath}`);
      } else {
        await mkdir(outPath, { recursive: true, mode: 0o700 });
      }
      await cp(scratchPack, outPath, { recursive: true });
      sha256 = await computeDirectorySha256(outPath);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  const installTarget = formatShellPath(outPath);
  const installCommands = [
    `svega pack register ${installTarget} --sha256 ${sha256} --scope ${to}`,
    `svega trust add-source ${installTarget}`,
    'svega pack show-active',
  ];
  const leftSummary = promoted.dropped.length > 0 ? promoted.dropped.join(', ') : '(nothing)';
  const text = [
    `Promoted ${id} -> ${promoted.manifest.id} (${to})`,
    `  match: ${formatPromoteMatch(promoted.manifest.match)}`,
    `  ${isTgz ? 'bundle' : 'directory'}: ${outPath}`,
    `  sha256: ${sha256}`,
    '',
    'Share the bundle, then each teammate runs:',
    ...installCommands.map((cmd) => `  ${cmd}`),
    '',
    `Left in the project pack: ${leftSummary}`,
    'next: publish the bundle where your team can fetch it',
  ].join('\n');

  args.print({
    sourceId: id,
    id: promoted.manifest.id,
    scope: to,
    match: promoted.manifest.match,
    out: outPath,
    sha256,
    dropped: promoted.dropped,
    warnings: promoted.warnings,
    installCommands,
  }, text);
  return 0;
}

async function packAddRule(args: Invocation, operand: string | undefined): Promise<number> {
  const packId = required(operand, 'Pack ID');
  const ruleId = required(args.value('id'), '--id');
  const pattern = required(args.value('pattern'), '--pattern');
  const reason = required(args.value('reason') ?? args.value('message'), '--reason');
  const filesList = splitCommaValues(args.list('files'));
  const files = filesList.length > 0 ? filesList.join(',') : undefined;
  const suggestedFix = args.value('fix');
  const rawRatchet = args.value('finding-scope') ?? args.value('ratchet');
  const ratchetMode: RatchetMode | undefined = rawRatchet === undefined
    ? undefined
    : choose(rawRatchet, ['diff-lines', 'diff-files', 'baseline-fingerprint'], '--finding-scope');
  const rawSeverity = args.value('severity');
  const severity: GateSeverity | undefined = rawSeverity === undefined
    ? undefined
    : choose(rawSeverity === 'warning' ? 'warn' : rawSeverity, ['error', 'warn'], '--severity');

  const registryPath = join(args.configDir, 'packs.json');
  const registrations = await loadPackRegistry(registryPath);
  const reg = registrations.find((entry) => entry.id === packId);
  if (reg === undefined) throw new Error(`Pack is not registered: ${packId}`);

  const parsedSource = parsePackSource(reg.source, args.cwd);
  if (parsedSource.kind !== 'file' && parsedSource.kind !== 'in-repo') {
    throw new Error(`Pack ${packId} must resolve to a local directory to add a rule: ${reg.source}`);
  }
  const packDir = await realpath(parsedSource.path);
  if (!(await lstat(packDir)).isDirectory()) {
    throw new Error(`Pack ${packId} must be a local directory: ${packDir}`);
  }
  const manifestPath = join(packDir, 'svega-pack.json');
  const manifest = validatePolicyPack(await readJsonIfExists(manifestPath));
  const existingChecks = manifest.filePatternChecks ?? [];
  if (existingChecks.some((entry) => entry.id === ruleId)) {
    throw new Error(`Pattern check ${ruleId} already exists in pack ${packId}`);
  }

  const rule: PatternCheckDefinition = {
    id: ruleId,
    pattern,
    reason,
    ...(args.flag('regex') ? { isRegex: true } : {}),
    ...(files === undefined ? {} : { files }),
    ...(suggestedFix === undefined ? {} : { suggestedFix }),
    ...(severity === undefined ? {} : { severity }),
    ...(ratchetMode === undefined ? {} : { ratchetMode }),
    ...(args.flag('locked') ? { enforce: 'locked' as const } : {}),
  };

  const updated = validatePolicyPack({
    ...manifest,
    filePatternChecks: [...existingChecks, rule],
  });

  const { cachePacksDir } = packResolverOptions(args, args.cwd);
  await assertStatePaths(args, [manifestPath, registryPath, cachePacksDir]);
  await writeJsonAtomic(manifestPath, updated);
  const { sha256 } = await publishLocalPackSnapshot(packDir, cachePacksDir);
  const now = new Date().toISOString();
  const nextRegistrations = registrations.map((entry) =>
    entry.id === packId ? { ...entry, sha256, lastSyncedAt: now } : entry,
  );
  await savePackRegistry(nextRegistrations, registryPath);

  args.print(
    { packId, packDir, rule, sha256 },
    `Added pattern check ${rule.id} to ${packId} (re-pinned ${sha256.slice(0, 12)})\nnext: svega check`,
  );
  return 0;
}

function isPatternBacktestSample(value: unknown): value is PatternBacktestSample {
  if (!isRecord(value)) return false;
  const { file, content, expectMatch } = value;
  return typeof file === 'string' && typeof content === 'string' && typeof expectMatch === 'boolean';
}

async function loadPatternBacktestSamples(path: string): Promise<readonly PatternBacktestSample[]> {
  const source = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error(`--samples is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) throw new Error('--samples must contain a JSON array of backtest samples');
  return parsed.map((sample: unknown, index) => {
    if (isPatternBacktestSample(sample)) return sample;
    throw new Error(`--samples entry ${index} is malformed: expected string file and content and boolean expectMatch`);
  });
}

async function packSynthRule(args: Invocation): Promise<number> {
  const files = args.list('files');
  const suggestedFix = args.value('suggested-fix');
  const severity = args.value('severity');
  const ratchetMode = args.value('ratchet-mode');
  const rule = synthesizePatternRule({
    id: required(args.value('id'), '--id'),
    pattern: required(args.value('pattern'), '--pattern'),
    reason: required(args.value('reason'), '--reason'),
    ...(args.flag('regex') ? { isRegex: true } : {}),
    ...(files.length === 0 ? {} : { files: files.join(',') }),
    ...(severity === undefined ? {} : { severity: choose(severity, ['error', 'warn'], '--severity') }),
    ...(suggestedFix === undefined ? {} : { suggestedFix }),
    ...(ratchetMode === undefined ? {}
      : { ratchetMode: choose(ratchetMode, ['diff-lines', 'diff-files', 'baseline-fingerprint'], '--ratchet-mode') }),
  });
  const samplesPath = args.value('samples');
  const promoteArg = args.value('promote');
  if (promoteArg !== undefined && samplesPath === undefined) {
    throw new Error('--promote requires --samples so the rule is backtested before promotion');
  }
  const causeId = args.value('cause');
  const at = args.value('at');
  if (samplesPath === undefined) {
    const unused = causeId !== undefined ? '--cause' : at !== undefined ? '--at' : args.flag('no-record') ? '--no-record' : undefined;
    if (unused !== undefined) throw new Error(`${unused} requires --samples`);
    args.print({ rule }, JSON.stringify(rule, null, 2));
    return 0;
  }
  const origin = parseBacktestOrigin({ at: at ?? new Date().toISOString(), causeId });
  const samples = await loadPatternBacktestSamples(resolve(args.cwd, samplesPath));
  const backtest = backtestPatternRule(rule, samples);
  const evidenceDir = args.flag('no-record') ? undefined : await backtestEvidenceDir(args);
  const candidate = {
    ...origin,
    ruleId: rule.id,
    passed: backtest.passed,
    promoted: promoteArg !== undefined && backtest.passed,
    sampleCount: samples.length,
    truePositives: backtest.truePositives,
    trueNegatives: backtest.trueNegatives,
    falsePositives: backtest.falsePositives,
    falseNegatives: backtest.falseNegatives,
  };
  addDetectorBacktest([], candidate);
  const promoteThenRecord = async (record?: (input: DetectorBacktestInput) => Promise<DetectorBacktest>) => {
    const promotion = promoteArg === undefined || !backtest.passed
      ? undefined
      : await promoteSynthesizedRule(args, required(promoteArg, '--promote'), rule, samples);
    const recorded = await record?.({ ...candidate, promoted: promotion?.promoted === true });
    return { promotion, recorded };
  };
  const { promotion, recorded } = evidenceDir === undefined
    ? await promoteThenRecord()
    : await withBacktestRecorder(evidenceDir, promoteThenRecord);
  args.print({ rule, backtest, ...promotion, ...(recorded === undefined ? {} : { recorded }) }, [
    `Backtest ${backtest.passed ? 'passed' : 'failed'} for ${rule.id}: ${backtest.truePositives} true positives, `
      + `${backtest.trueNegatives} true negatives, ${backtest.falsePositives} false positives, ${backtest.falseNegatives} false negatives`,
    ...backtest.failures.map(({ file, expected }) => `  ${file}: expected ${expected ? 'a match' : 'no match'}`),
    ...(promotion === undefined ? [] : [promotion.notice]),
  ].join('\n'));
  return backtest.passed ? 0 : 1;
}

async function backtestEvidenceDir(args: Invocation): Promise<string | undefined> {
  const root = await repoRoot(args.cwd).catch(() => undefined);
  if (root === undefined) return undefined;
  const { evidenceDir } = await autopilotState(args, args.cwd, root, (dir) => [dirname(dir), defaultBacktestStorePath(dir), join(dir, 'work.lock')]);
  await loadRecords(evidenceDir, backtestFile);
  return evidenceDir;
}

async function packEvolution(action: PackEvolutionAction, args: Invocation): Promise<number> {
  const root = await repoRoot(args.cwd).catch(() => {
    throw new Error(`Run svega pack ${action} inside a Git repository.`);
  });
  const state = await autopilotState(args, args.cwd, root, (dir) => [
    dirname(dir),
    defaultBacktestStorePath(dir),
    defaultStructuralFixStorePath(dir),
    join(dir, 'work.lock'),
  ]);
  return runPackEvolution(action, args, state);
}

async function promoteSynthesizedRule(
  args: Invocation,
  promoteDir: string,
  rule: PatternCheckDefinition,
  samples: readonly PatternBacktestSample[],
) {
  const packDir = await realpath(resolve(args.cwd, promoteDir));
  const manifestPath = join(packDir, 'svega-pack.json');
  await assertRegularManifest(manifestPath);
  const root = await repoRoot(args.cwd).catch(() => undefined);
  const registryPath = join(args.configDir, 'packs.json');
  const registrations = await loadPackRegistry(registryPath);
  const pins = await findLocalPackPins(registrations, packDir, manifestPath, root ?? args.cwd);
  await assertStatePaths(args, pins.length === 0 ? [manifestPath] : [manifestPath, registryPath]);
  if (await isInsideAnyGitWorktree(packDir) || await isInsideAnyGitWorktree(manifestPath)) {
    throw new Error(`In-repo pack ${pins[0]?.registration.id ?? packDir} cannot be rewritten by Vega; edit it in the repository.`);
  }
  for (const { registration, target } of pins) {
    await assertPackMatchesPin(registration, target === 'directory' ? packDir : manifestPath);
  }
  const rawManifest = await readJsonIfExists(manifestPath);
  if (rawManifest === undefined) throw new Error(`Missing pack manifest: ${manifestPath}`);
  const manifest = validatePolicyPack(rawManifest);
  const updated = promoteVerifiedPatternRule(manifest, rule, samples);
  if (updated === manifest) {
    const sha256 = await computePromotedPackSha256(packDir, manifestPath, pins);
    const notice = `Pattern check ${rule.id} is already in ${manifestPath}; pack checksum unchanged (${sha256}).`;
    return { promoted: true, manifestPath, sha256, notice };
  }
  const { sha256 } = await applyPackManifestMigration(
    args, packDir, manifestPath, registryPath, registrations, pins, validatePolicyPack(updated), root,
  );
  const pinNotice = pins.length === 0
    ? 'Vega did not trust the new checksum; update any pin that references this pack after reviewing the change.'
    : `Re-pinned registered pack ${pins.map(({ registration }) => registration.id).join(', ')}. Command trust was not approved; if this pack needs it, review the change and run: svega trust approve`;
  const notice = `Added pattern check ${rule.id} to ${manifestPath}. Pack checksum changed to ${sha256}. ${pinNotice}`;
  return { promoted: true, manifestPath, sha256, notice };
}

async function assertRegularManifest(manifestPath: string): Promise<void> {
  const manifestStat = await lstat(manifestPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error(`Missing pack manifest: ${manifestPath}`);
    throw error;
  });
  if (manifestStat.isSymbolicLink()) {
    throw new Error(`Pack manifest ${manifestPath} is a symbolic link; Vega will not replace it. Promote into the directory that holds the real manifest.`);
  }
  if (!manifestStat.isFile()) {
    throw new Error(`Pack manifest ${manifestPath} must be a regular file.`);
  }
}

async function findLocalPackRegistration(
  registrations: readonly PackRegistration[],
  packDir: string,
  baseDir: string,
): Promise<PackRegistration | undefined> {
  for (const entry of registrations) {
    const parsed = parsePackSource(entry.source, baseDir);
    if (parsed.kind === 'file' || parsed.kind === 'in-repo') {
      if (await realpath(parsed.path).catch(() => undefined) === packDir) return entry;
    }
  }
  return undefined;
}

interface LocalPackPin {
  readonly registration: PackRegistration;
  readonly target: 'directory' | 'manifest';
}

async function findLocalPackPins(
  registrations: readonly PackRegistration[],
  packDir: string,
  manifestPath: string,
  baseDir: string,
): Promise<readonly LocalPackPin[]> {
  const canonicalPackDir = await realpath(packDir);
  const canonicalManifestPath = await realpath(manifestPath);
  const pins: LocalPackPin[] = [];
  for (const registration of registrations) {
    const parsed = parsePackSource(registration.source, baseDir);
    if (parsed.kind !== 'file' && parsed.kind !== 'in-repo') continue;
    const paths = [resolve(parsed.path), await realpath(parsed.path).catch(() => undefined)];
    if (paths.includes(canonicalPackDir)) pins.push({ registration, target: 'directory' });
    else if (paths.includes(canonicalManifestPath)) pins.push({ registration, target: 'manifest' });
  }
  return pins;
}

async function assertPackMatchesPin(registration: PackRegistration, path: string): Promise<void> {
  if (registration.sha256 === undefined) {
    throw new Error(`Pack ${registration.id} requires a SHA-256 pin. Run: svega pack sync`);
  }
  const currentSha = (await lstat(path)).isDirectory() ? await computeDirectorySha256(path) : await computeFileSha256(path);
  const expectedSha = registration.sha256.toLowerCase();
  if (currentSha !== expectedSha) {
    throw new Error(
      `SHA-256 mismatch for pack ${registration.id}: expected ${expectedSha}, got ${currentSha}. The pack changed after it was pinned. Review the diff, then run: svega pack sync --update-all-checksums`,
    );
  }
}

async function computePromotedPackSha256(
  packDir: string,
  manifestPath: string,
  pins: readonly LocalPackPin[],
): Promise<string> {
  if (pins.length > 0 && pins.every(({ target }) => target === 'manifest')) return computeFileSha256(manifestPath);
  return computeDirectorySha256(packDir);
}

async function applyPackManifestMigration(
  args: Invocation,
  packDir: string,
  manifestPath: string,
  registryPath: string,
  registrations: readonly PackRegistration[],
  pins: readonly LocalPackPin[],
  migratedManifest: PolicyPackManifest,
  repoRootPath: string | undefined,
): Promise<{ readonly sha256: string; readonly nextRegistrations: readonly PackRegistration[] }> {
  const { cachePacksDir } = packResolverOptions(args, repoRootPath ?? args.cwd);
  const pathsToProtect = [manifestPath, cachePacksDir, ...(pins.length === 0 ? [] : [registryPath])];
  await assertStatePaths(args, pathsToProtect);
  if (repoRootPath !== undefined) await assertOutsideAllWorktrees(repoRootPath, ...pathsToProtect);
  if (await isInsideAnyGitWorktree(packDir) || await isInsideAnyGitWorktree(manifestPath)) {
    throw new Error(`In-repo pack ${pins[0]?.registration.id ?? packDir} cannot be rewritten by Vega; edit it in the repository.`);
  }

  const [prevManifestBytes, prevRegistryBytes, manifestStat] = await Promise.all([
    readBytesIfExists(manifestPath),
    pins.length === 0 ? undefined : readBytesIfExists(registryPath),
    lstat(manifestPath),
  ]);
  const prevManifestMode = manifestStat.mode & 0o7777;
  let modifiedManifest = false;
  let modifiedRegistry = false;
  try {
    await assertWritableIfExists(manifestPath);
    await writeJsonAtomic(manifestPath, migratedManifest);
    modifiedManifest = true;
    const sha256 = pins.length > 0 && pins.every(({ target }) => target === 'manifest')
      ? await computeFileSha256(manifestPath)
      : (await publishLocalPackSnapshot(packDir, cachePacksDir)).sha256;
    if (pins.length === 0) {
      return { sha256, nextRegistrations: registrations };
    }
    const manifestSha256 = await computeFileSha256(manifestPath);
    const now = new Date().toISOString();
    const nextRegistrations = registrations.map((entry) => {
      const pin = pins.find(({ registration }) => registration.id === entry.id);
      if (pin === undefined) return entry;
      return { ...entry, sha256: pin.target === 'directory' ? sha256 : manifestSha256, lastSyncedAt: now };
    });
    await assertWritableIfExists(registryPath);
    await savePackRegistry(nextRegistrations, registryPath);
    modifiedRegistry = true;
    return { sha256, nextRegistrations };
  } catch (error) {
    if (modifiedRegistry) await restoreBytesOrRemove(registryPath, prevRegistryBytes);
    if (modifiedManifest) await restoreBytesOrRemove(manifestPath, prevManifestBytes, prevManifestMode);
    throw error;
  }
}

async function packMigrate(args: Invocation, operand: string | undefined): Promise<number> {
  const apply = args.flag('apply');
  const explicitRepos = splitCommaValues(args.list('match-repo'));
  const explicitRepo = explicitRepos[0];
  const root = await repoRoot(args.cwd).catch(() => undefined);
  const detectedIdentity = root === undefined ? undefined : await readBootstrapRepoIdentity(root);
  const defaultRepoIdentity = detectedIdentity === undefined
    ? undefined
    : detectedIdentity.org !== undefined
      ? `${detectedIdentity.org}/${detectedIdentity.name}`
      : detectedIdentity.name;
  const repoIdentityValue = explicitRepo ?? defaultRepoIdentity;
  const registryPath = join(args.configDir, 'packs.json');

  if (operand !== undefined) {
    const registrations = await loadPackRegistry(registryPath);
    let registration = registrations.find((entry) => entry.id === operand);
    let packDir: string;
    if (registration !== undefined) {
      const parsed = parsePackSource(registration.source, root ?? args.cwd);
      if (parsed.kind !== 'file') {
        throw new Error(
          parsed.kind === 'in-repo'
            ? `In-repo pack ${registration.id} cannot be rewritten by Vega; edit it in the repository.`
            : `Remote pack ${registration.id} (${registration.source}) cannot be migrated in place; update the remote source and run svega pack sync.`,
        );
      }
      packDir = await realpath(parsed.path);
    } else {
      const resolvedOperand = resolve(args.cwd, operand);
      const realOperand = await realpath(resolvedOperand);
      packDir = (await lstat(realOperand)).isDirectory() ? realOperand : dirname(realOperand);
      registration = await findLocalPackRegistration(registrations, packDir, root ?? args.cwd);
    }

    if (!(await lstat(packDir)).isDirectory()) {
      throw new Error(`Pack path must be a local directory: ${packDir}`);
    }
    const manifestPath = join(packDir, 'svega-pack.json');
    if (apply) {
      await assertStatePaths(args, registration === undefined ? [manifestPath] : [manifestPath, registryPath]);
      if (root !== undefined) await assertOutsideAllWorktrees(root, manifestPath);
      if (await isInsideAnyGitWorktree(packDir) || await isInsideAnyGitWorktree(manifestPath)) {
        throw new Error(`In-repo pack ${registration?.id ?? operand} cannot be rewritten by Vega; edit it in the repository.`);
      }
    }

    if (registration !== undefined) await assertPackMatchesPin(registration, packDir);

    const rawManifest = await readJsonIfExists(manifestPath);
    if (rawManifest === undefined) throw new Error(`Missing pack manifest: ${manifestPath}`);
    const migrated = migratePackManifest(rawManifest, {
      ...(repoIdentityValue === undefined ? {} : { repoIdentity: repoIdentityValue }),
    });

    if (!apply) {
      const lines = migrated.changed
        ? [
          `Migration plan for pack ${migrated.packId} (v${migrated.fromVersion} -> v${migrated.toVersion})`,
          ...migrated.changes.map((change) => `  + ${change}`),
          `next: svega pack migrate ${operand} --apply${explicitRepo === undefined ? '' : ` --match-repo ${explicitRepo}`}`,
        ]
        : [
          `Pack ${migrated.packId} is already up to date (v${migrated.toVersion}).`,
          'next: none — pack is up to date',
        ];
      args.print({ dryRun: true, ...migrated }, lines.join('\n'));
      return 0;
    }

    let sha256: string | undefined;
    if (migrated.changed) {
      const applied = await applyPackManifestMigration(
        args, packDir, manifestPath, registryPath, registrations,
        registration === undefined ? [] : [{ registration, target: 'directory' }], migrated.manifest, root,
      );
      sha256 = applied.sha256;
    }
    const lines = migrated.changed
      ? [
        `Migrated pack ${migrated.packId} (v${migrated.fromVersion} -> v${migrated.toVersion})`,
        ...migrated.changes.map((change) => `  + ${change}`),
        ...(sha256 === undefined ? [] : [`  sha256: ${sha256}`]),
        'next: svega check',
      ]
      : [
        `Pack ${migrated.packId} is already up to date (v${migrated.toVersion}).`,
        'next: none — pack is up to date',
      ];
    args.print({ dryRun: false, applied: migrated.changed, ...(sha256 === undefined ? {} : { sha256 }), ...migrated }, lines.join('\n'));
    return 0;
  }

  const state = await inspectUpgradeState({
    cwd: args.cwd,
    env: args.env,
    svegaRoot,
    currentVersion: cliVersion(),
    allPacks: args.flag('all'),
    skipHarnesses: true,
    skipBootstrap: true,
    ...(args.homeOverride === undefined ? {} : { homeDir: args.homeOverride }),
  });

  if (state.packs.length === 0) {
    args.print({ dryRun: !apply, results: [], skipped: [] }, 'No matching registered policy packs.\nnext: none');
    return 0;
  }

  const results: { readonly packId: string; readonly changed: boolean; readonly changes: readonly string[]; readonly sha256?: string }[] = [];
  const skipped: { readonly packId: string; readonly reason: string; readonly error?: boolean }[] = [];
  let registrations = await loadPackRegistry(registryPath);
  let hadError = false;

  for (const inspected of state.packs) {
    const id = inspected.registration.id;
    if (inspected.pinMismatchError !== undefined) {
      hadError = true;
      skipped.push({ packId: id, reason: inspected.pinMismatchError, error: true });
      continue;
    }
    if (inspected.kind !== 'local-external' || inspected.localPath === undefined) {
      const reason = inspected.skipReason ?? (inspected.kind === 'remote'
        ? 'Remote pack cannot be migrated in place; run svega pack sync.'
        : 'In-repo pack cannot be rewritten by Vega; edit it in the repository.');
      skipped.push({ packId: id, reason });
      continue;
    }
    const manifestPath = join(inspected.localPath, 'svega-pack.json');
    if (inspected.rawManifest === undefined) {
      hadError = true;
      skipped.push({ packId: id, reason: `Missing or unreadable manifest at ${manifestPath}`, error: true });
      continue;
    }
    let migrated;
    const batchRepoIdentity = explicitRepo ?? (args.flag('all') ? undefined : defaultRepoIdentity);
    try {
      migrated = migratePackManifest(inspected.rawManifest, {
        ...(batchRepoIdentity === undefined ? {} : { repoIdentity: batchRepoIdentity }),
      });
    } catch (error) {
      hadError = true;
      skipped.push({ packId: id, reason: error instanceof Error ? error.message : String(error), error: true });
      continue;
    }
    if (!apply) {
      results.push({ packId: migrated.packId, changed: migrated.changed, changes: migrated.changes });
      continue;
    }
    if (migrated.changed) {
      if (inspected.registration.sha256 === undefined) {
        hadError = true;
        skipped.push({ packId: id, reason: `Pack ${id} requires a SHA-256 pin. Run: svega pack sync`, error: true });
        continue;
      }
      const currentSha = await computeDirectorySha256(inspected.localPath);
      const expectedSha = inspected.registration.sha256.toLowerCase();
      if (currentSha !== expectedSha) {
        hadError = true;
        skipped.push({
          packId: id,
          reason: `SHA-256 mismatch for pack ${id}: expected ${expectedSha}, got ${currentSha}. The pack changed after it was pinned. Review the diff, then run: svega pack sync --update-all-checksums`,
          error: true,
        });
        continue;
      }
      const applied = await applyPackManifestMigration(
        args, inspected.localPath, manifestPath, registryPath, registrations,
        [{ registration: inspected.registration, target: 'directory' }], migrated.manifest, root,
      );
      registrations = applied.nextRegistrations;
      results.push({ packId: migrated.packId, changed: true, changes: migrated.changes, sha256: applied.sha256 });
    } else {
      results.push({ packId: migrated.packId, changed: false, changes: [] });
    }
  }

  const changedCount = results.filter((entry) => entry.changed).length;
  const next = hadError
    ? (skipped.some((entry) => entry.reason.includes('pack sync --update-all-checksums')) ? 'svega pack sync --update-all-checksums' : 'svega doctor')
    : !apply && changedCount > 0
      ? `svega pack migrate --apply${args.flag('all') ? ' --all' : ''}`
      : changedCount > 0
        ? 'svega check'
        : 'none — rule sets are up to date';
  const lines = [
    apply ? `Pack migration applied (${changedCount} updated, ${skipped.length} skipped)` : `Pack migration preview (${changedCount} to update, ${skipped.length} skipped)`,
    ...results.map((entry) => entry.changed
      ? `  ${entry.packId}: ${entry.changes.join('; ')}`
      : `  ${entry.packId}: up to date`),
    ...skipped.map((entry) => `  ${entry.error ? 'REFUSED' : 'SKIPPED'} ${entry.packId}: ${entry.reason}`),
    `next: ${next}`,
  ];
  args.print({ dryRun: !apply, results, skipped, next }, lines.join('\n'));
  return apply && hadError ? 1 : 0;
}

async function packUpdate(args: Invocation, operand: string | undefined): Promise<number> {
  const target = required(operand, 'Pack ID or directory');
  const from = required(args.value('from'), '--from');
  const root = await repoRoot(args.cwd).catch(() => undefined);
  const registryPath = join(args.configDir, 'packs.json');
  const registrations = await loadPackRegistry(registryPath);
  const registered = registrations.find(({ id }) => id === target);
  const parsed = registered === undefined ? undefined : parsePackSource(registered.source, root ?? args.cwd);
  if (parsed !== undefined && parsed.kind !== 'file' && parsed.kind !== 'in-repo') {
    throw new Error(`Remote pack ${target} cannot be updated in place; update the remote source and run svega pack sync ${target}.`);
  }
  const packDir = await realpath(parsed?.path ?? resolve(args.cwd, target));
  if (!(await lstat(packDir)).isDirectory()) throw new Error(`Pack path must be a local directory: ${packDir}`);
  const manifestPath = join(packDir, 'svega-pack.json');
  await assertRegularManifest(manifestPath);
  if (parsed?.kind === 'in-repo' || await isInsideAnyGitWorktree(packDir)) {
    throw new Error(`In-repo pack ${target} cannot be rewritten by Vega; edit it in the repository.`);
  }
  const pins = await findLocalPackPins(registrations, packDir, manifestPath, root ?? args.cwd);
  if (!args.flag('force')) {
    for (const { registration, target: pinned } of pins) {
      await assertPackMatchesPin(registration, pinned === 'directory' ? packDir : manifestPath);
    }
  }
  const text = from === '-' ? await readStreamText(args.io.stdin ?? process.stdin) : await readFile(resolve(args.cwd, from), 'utf8');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`--from is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const candidate = validatePolicyPack(json);
  const expectedId = pins[0]?.registration.id;
  if (expectedId !== undefined && candidate.id !== expectedId) {
    throw new Error(`Pack ID ${candidate.id} does not match registered pack ${expectedId}; keep the ID or register a new pack.`);
  }
  inspectPackAssets(candidate, packDir, from, pins.some(({ target: pinned }) => pinned === 'manifest'));
  if (args.flag('dry-run')) {
    args.print({ dryRun: true, packId: candidate.id, packDir, registered: pins.length > 0 },
      `Update for pack ${candidate.id} is valid; nothing was written.`);
    return 0;
  }
  const { sha256 } = await applyPackManifestMigration(args, packDir, manifestPath, registryPath, registrations, pins, candidate, root);
  args.print({ updated: true, packId: candidate.id, packDir, sha256 }, `Updated pack ${candidate.id}\n  sha256: ${sha256}\nnext: svega check`);
  return 0;
}

async function pack(args: Invocation, defaultAction = 'list'): Promise<number> {
  const [rawAction = defaultAction, operand] = args.positionals;
  const actionMap: Readonly<Record<string, string>> = {
    list: 'list',
    generate: 'bootstrap',
    bootstrap: 'bootstrap',
    create: 'init',
    init: 'init',
    register: 'add',
    add: 'add',
    unregister: 'remove',
    remove: 'remove',
    validate: 'validate',
    sync: 'sync',
    'show-active': 'explain',
    explain: 'explain',
    migrate: 'migrate',
    update: 'update',
    'add-pattern-check': 'add-rule',
    'add-rule': 'add-rule',
    'synth-rule': 'synth-rule',
    backtests: 'backtests',
    'record-fix': 'record-fix',
    fixes: 'fixes',
    'test-restriction': 'test-guard',
    'test-guard': 'test-guard',
    'export-shared': 'promote',
    promote: 'promote',
    bundle: 'bundle',
    'find-recurring-issues': 'mine',
    mine: 'mine',
    'add-suggestions': 'apply',
    apply: 'apply',
    'find-covered-instructions': 'audit-prose',
    'audit-prose': 'audit-prose',
  };
  const action = Object.hasOwn(actionMap, rawAction) ? actionMap[rawAction] : rawAction;
  if (action === 'mine' || action === 'apply' || action === 'audit-prose') {
    return evolve({ ...args, positionals: [action, ...args.positionals.slice(1)] });
  }
  const registryPath = join(args.configDir, 'packs.json');
  const registries = () => loadPackRegistry(registryPath);
  if (action === 'bootstrap') return packBootstrap(args);
  if (action === 'migrate') return packMigrate(args, operand);
  if (action === 'update') return packUpdate(args, operand);
  if (action === 'promote') return packPromote(args, operand);
  if (action === 'add-rule') return packAddRule(args, operand);
  if (action === 'synth-rule') return packSynthRule(args);
  if (action === 'backtests' || action === 'record-fix' || action === 'fixes') return packEvolution(action, args);
  if (action === 'list') {
    const entries = await registries();
    args.print(entries, entries.map(({ id, scope, source }) => `${id} (${scope ?? 'manifest'}) — ${source}`).join('\n') || 'No registered policy packs');
    return 0;
  }
  if (action === 'init') {
    const id = required(operand, 'Pack ID');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw new Error('Invalid pack ID');
    const scope = packScope(required(args.value('scope'), '--scope'));
    const output = args.value('out');
    const path = join(output === undefined ? join(args.configDir, 'packs', id) : resolve(args.cwd, output), 'svega-pack.json');
    const parents = args.list('extends');
    const explicitRepos = args.list('match-repo').map((value) => required(value, '--match-repo'));
    let matchRepos: readonly string[] | undefined = explicitRepos.length > 0 ? explicitRepos : undefined;
    let note: string | undefined;
    if (scope === 'project' && matchRepos === undefined) {
      const root = await repoRoot(args.cwd).catch(() => undefined);
      if (root !== undefined) {
        const [manifestJson, remoteUrl] = await Promise.all([
          readJsonIfExists(join(root, 'package.json')).catch(() => undefined),
          readRemoteOriginUrlFast(root, args.home, args.env),
        ]);
        const packageName = isRecord(manifestJson) && typeof manifestJson.name === 'string' ? manifestJson.name : undefined;
        const identity = repoIdentity({ root, remoteUrl, ...(packageName === undefined ? {} : { packageName }) });
        if (identity.org !== undefined) {
          matchRepos = [`${identity.org}/${identity.repoName}`];
        } else {
          matchRepos = [identity.repoName];
          note = `Matched by repository name "${identity.repoName}" because no origin remote was found. A repository with the same name also matches.`;
        }
      }
    }
    const manifest = scaffoldPolicyPack({
      id, name: id, scope,
      ...(parents.length ? { extends: parents } : {}),
      ...(matchRepos === undefined ? {} : { match: { repos: matchRepos } }),
    });
    await assertStatePaths(args, [path]);
    await ensureDir(dirname(path));
    await writeFile(path, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const lines = [`Created ${path}`];
    if (scope === 'project' && manifest.match?.repos?.length) {
      lines.push(`Applies to: ${manifest.match.repos.join(', ')}`);
    }
    if (note !== undefined) lines.push(note);
    args.print({ path, manifest }, lines.join('\n'));
    return 0;
  }
  if (action === 'bundle') {
    const dir = resolve(args.cwd, required(operand, 'Pack directory'));
    const output = resolve(args.cwd, required(args.value('out'), '--out'));
    await assertStatePaths(args, [output, output + '.sha256']);
    const bundle = await bundlePolicyPack(dir, output);
    args.print(bundle, `Bundled ${bundle.tgzPath}`);
    return 0;
  }
  if (action === 'explain') {
    const { policy } = await resolvePolicy(args, await repository(args));
    args.print(policy, formatPolicyExplainText(policy));
    return 0;
  }
  if (action === 'validate' || action === 'test-guard') {
    const source = resolve(args.cwd, required(operand, 'Pack path'));
    const root = await repoRoot(args.cwd).catch(() => undefined);
    const options = packResolverOptions(args, root ?? args.cwd);
    await assertOutsideWorktree(root ?? args.cwd, options.cachePacksDir);
    const { manifest, packDir } = await resolvePackSource({ id: 'preview', source, addedAt: '' }, {
      ...options, inspectAssets: action === 'validate',
    });
    if (action === 'validate') {
      args.print({ valid: true, manifest }, `Valid policy pack ${manifest.id}`);
      return 0;
    }
    const command = args.value('command');
    const write = args.value('write');
    if ((command === undefined) === (write === undefined)) throw new Error('Choose either --command or --write');
    const policy = mergePolicyPacks([{ manifest, source, packDir }], { currentVersion: cliVersion() });
    const verdict = command === undefined
      ? evaluateWritePath(resolve(args.cwd, required(write, '--write')), policy, root)
      : evaluateBashCommand(command, policy);
    args.print(verdict, verdict.action === 'allow' ? 'Allowed' : `Blocked — ${verdict.reason}. Try ${verdict.suggestedCommand}`);
    return verdict.action === 'allow' ? 0 : 2;
  }
  if (action === 'remove') {
    const id = required(operand, 'Pack ID');
    const entries = (await registries()).filter((entry) => entry.id !== id);
    await assertStatePaths(args, [registryPath]);
    await savePackRegistry(entries, registryPath);
    args.print(entries, `Removed registration for ${id}`);
    return 0;
  }
  if (action !== 'add' && action !== 'sync') throw new Error(`Unknown pack action: ${action}`);
  const root = await repoRoot(args.cwd).catch(() => args.cwd);
  const { config } = await loadSvegaConfig(join(args.configDir, 'config.json'));
  const options = { ...packResolverOptions(args, root), customResolvers: config.packResolvers };
  await assertStatePaths(args, [registryPath, options.cachePacksDir]);
  const entries = await registries();
  const now = new Date().toISOString();
  if (action === 'sync') {
    if (operand === undefined && args.flag('update-checksum')) {
      throw new Error('--update-checksum requires a pack ID (or use --update-all-checksums)');
    }
    const targets = operand === undefined ? entries : entries.filter(({ id }) => id === operand);
    if (operand !== undefined && targets.length === 0) throw new Error(`Unknown registered policy pack: ${operand}`);
    const force = args.flag('update-checksum') || args.flag('update-all-checksums') || args.flag('force');
    const ttl = args.value('ttl-seconds');
    const ttlSeconds = ttl === undefined ? undefined : integer(ttl, '--ttl-seconds');
    const syncOptions = force || ttlSeconds === undefined ? options : { ...options, ttlSeconds };
    const synced: { registration: PackRegistration; fromCache: boolean }[] = [];
    for (const entry of targets) {
      const { sha256: pin, ...unpinned } = entry;
      const { sha256, cached, fromCache = cached } = await resolvePackSource(force ? unpinned : entry, syncOptions);
      synced.push({ registration: { ...entry, sha256, lastSyncedAt: now }, fromCache });
    }
    const updated = new Map(targets.map((entry, index) => [entry, synced[index]?.registration]));
    await savePackRegistry(entries.map((entry) => updated.get(entry) ?? entry), registryPath);
    args.print(synced.map(({ registration, fromCache }) => ({ ...registration, fromCache })), [
      `Synced ${synced.length} policy packs`,
      ...synced.map(({ registration, fromCache }) => `  ${registration.id} — ${fromCache ? 'cache hit' : 'refreshed'}`),
    ].join('\n'));
    return 0;
  }
  const raw = required(operand, 'Pack source');
  const parsed = parsePackSource(raw, args.cwd);
  const source = parsed.kind === 'in-repo' || parsed.kind === 'file' ? parsed.path : raw;
  const trustSource = args.flag('trust');
  if (trustSource) {
    if (parsed.kind !== 'file') {
      throw new Error(
        parsed.kind === 'in-repo'
          ? '--trust applies only to local external packs outside the repository. Review the repository and run: svega trust approve'
          : '--trust applies only to local directory or archive packs. Register the remote pack first, inspect it, then run: svega trust add-source <source>',
      );
    }
    const repoRoot = await gitWorktreeRoot(args.cwd).catch(() => undefined);
    if (repoRoot !== undefined) {
      const [realRepoRoot, realPackPath] = await Promise.all([
        realpath(repoRoot).catch(() => repoRoot),
        realpath(parsed.path).catch(() => parsed.path),
      ]);
      const rel = relative(realRepoRoot, realPackPath);
      if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
        throw new Error('--trust applies only to local external packs outside the repository. Review the repository and run: svega trust approve');
      }
    }
  }
  const explicitScope = args.value('scope');
  const id = args.value('id');
  const pin = args.value('sha256');
  if (pin !== undefined && !/^[a-f0-9]{64}$/i.test(pin)) throw new Error('--sha256 must be a 64-digit hexadecimal checksum');
  const headers = Object.fromEntries(args.list('header').map((header) => {
    const match = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)=(env:[A-Za-z_]\w*)$/.exec(header);
    if (match?.[1] === undefined || match[2] === undefined) throw new Error('Use --header <name=env:VARIABLE>');
    return [match[1], match[2]];
  }));
  const proposed = { id: id ?? 'preview', source, addedAt: now,
    ...(pin === undefined ? {} : { sha256: pin }), ...(Object.keys(headers).length ? { headers } : {}) };
  const { manifest, sha256 } = await resolvePackSource(proposed, options);
  const registration = { ...proposed, id: id ?? manifest.id, sha256, lastSyncedAt: now,
    scope: explicitScope === undefined ? manifest.scope : packScope(explicitScope) };
  if (registration.id === 'core' || entries.some((entry) => entry.id === registration.id)) {
    throw new Error(`Pack ID is already registered: ${registration.id}`);
  }
  if (registration.id !== proposed.id && parsed.kind !== 'file' && parsed.kind !== 'in-repo') {
    await resolvePackSource(registration, options);
  }
  await savePackRegistry([...entries, registration], registryPath);
  if (trustSource) {
    const trustPath = join(args.configDir, 'trust.json');
    await assertStatePaths(args, [trustPath]);
    const store = addTrustedSource(await loadTrustStore(trustPath), source);
    await saveTrustStore(store, trustPath);
  }
  args.print(
    trustSource ? { ...registration, trusted: true } : registration,
    `Registered ${registration.id} (${registration.scope})${trustSource ? ' and trusted source' : ''}`,
  );
  return 0;
}

function skillContext(args: Invocation, repo: Awaited<ReturnType<typeof repository>>) {
  const skills = discoverSkillEcosystem({ homeDir: args.home, env: args.env, svegaRoot });
  const mode = pstackOverride(args);
  const pstack = resolvePstackConfig({
    detected: skills.hasPstack, env: args.env,
    ...(mode === undefined ? {} : { cliMode: mode }),
    ...(repo.overlay?.pstack === undefined ? {} : { repoEnabled: repo.overlay.pstack.enabled }),
    ...(repo.global.source === 'file' ? { globalMode: repo.global.config.pstack.mode } : {}),
    ...(skills.pstackSkillPath === undefined ? {} : { skillPath: skills.pstackSkillPath }),
    ...(skills.pstackAdapterPath === undefined ? {} : { adapterPath: skills.pstackAdapterPath }),
  });
  return { skills, pstack };
}

function outcomeDir(args: Invocation, repo: { readonly root: string; readonly stack: StackId }): string {
  return resolveOutcomeDir(resolveCachePaths(repo.stack, computeWorktreeId(repo.root), args.env));
}

async function agentRouting(args: Invocation) {
  return (await loadAgentRoutingConfig(join(args.configDir, 'agents.json'))) ?? detectedRouting(args);
}

async function context(args: Invocation): Promise<number> {
  const launches = args.list('worker-launch');
  if (launches.length > 1) throw new Error('--worker-launch may be given only once');
  const workerLaunch = choose(launches[0] ?? 'auto', ['auto', 'direct', 'orca'], '--worker-launch');
  const repo = await repository(args);
  const { root, name, stack, org, scope, trust } = repo;
  const dir = outcomeDir(args, repo);
  const hasBase = await resolveCommit(root, 'HEAD').then(() => true, () => false);
  const [resolved, routing, entries, candidates, changed, upgradeState] = await Promise.all([
    resolvePolicy(args, repo), agentRouting(args), readOutcomeTrail(dir), loadCandidates(dir),
    hasBase ? computeChangedScope(root) : undefined,
    inspectUpgradeState({
      cwd: root,
      env: args.env,
      svegaRoot,
      currentVersion: cliVersion(),
      ...(args.homeOverride === undefined ? {} : { homeDir: args.homeOverride }),
    }),
  ]);
  const { policy } = resolved;
  const extensions = resolveRepoExtensions(root, loadExtensionsConfig(join(args.configDir, 'extensions.json')));
  const skillsInfo = skillContext(args, repo);
  const orchestrators = detectOrchestrators({ homeDir: args.home, env: args.env });
  const execution = resolveExecutionRoute({ orchestrators, companions: skillsInfo.skills.companions, env: args.env, workerLaunch });
  const readiness = readinessFor(repo, resolved, undefined, changed?.changedFiles ?? []);
  const result = {
    repo: {
      root, name, stack, org, scope, trust, worktreeId: computeWorktreeId(root),
      packageManager: detectPackageManager(root), workspaceRoots: detectWorkspaceRoots(root),
      ...(changed === undefined ? {} : { baseRef: changed.baseRef, baseSha: changed.baseSha, changedFiles: changed.changedFiles }),
    },
    ...skillsInfo,
    policy,
    readiness,
    upgrade: upgradeState.plan,
    conventions: { files: extensions.conventions, summary: buildConventionSummary(root, extensions.conventions) },
    repoSkills: discoverRepoSkills(root),
    extensions,
    harnesses: upgradeState.harnesses,
    routing,
    orchestrators,
    execution,
    outcomes: { entries, candidates },
  };
  args.print(result);
  return 0;
}

type Repository = Awaited<ReturnType<typeof repository>>;
type PolicyResolution = Awaited<ReturnType<typeof resolvePolicy>>;

type OriginTrust =
  | { readonly trusted: true }
  | { readonly trusted: false; readonly fix: string };

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function safeReviewAdvice(advice: NonNullable<ReturnType<typeof repeatedReviewAdvice>>) {
  const clean = (value: string) => value
    .replace(/\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\)|[@-_])/g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, ' ')
    .trim();
  return {
    invariant: clean(advice.invariant),
    counterexample: clean(advice.counterexample),
    proposal: 'Change the API or type so that the invariant cannot be violated. Keep the failing example as a regression test.',
  };
}

function executableOriginTrust(
  origin: PackOrigin, repo: Repository, resolved: PolicyResolution, sourceRoot = repo.root, containmentRoot = sourceRoot,
): OriginTrust {
  if (origin.source === 'repo:overlay') {
    return repo.trust.status === 'trusted' ? { trusted: true } : { trusted: false, fix: 'svega trust approve' };
  }
  if (origin.source === undefined) return { trusted: false, fix: 'svega doctor' };
  const entry = resolved.packs.find(({ manifest, registration }) =>
    manifest.id === origin.packId && registration.source === origin.source);
  if (entry === undefined) return { trusted: false, fix: 'svega doctor' };
  if (entry.registration.sha256 === undefined) return { trusted: false, fix: 'svega pack sync' };
  const parsed = parsePackSource(entry.registration.source, sourceRoot);
  const sources = parsed.kind === 'file' ? [origin.source, parsed.path, pathToFileURL(parsed.path).href] : [origin.source];
  if (!sources.some((source) => isTrustedSource(source, repo.store))) {
    const target = parsed.kind === 'file' ? quoteShellArg(parsed.path) : origin.source;
    return { trusted: false, fix: `svega trust add-source ${target}` };
  }
  if (parsed.kind === 'in-repo') {
    return repo.trust.status === 'trusted' ? { trusted: true } : { trusted: false, fix: 'svega trust approve' };
  }
  if (parsed.kind !== 'file') return { trusted: true };
  const containedPath = containmentRoot === sourceRoot ? parsed.path : entry.packDir;
  return !isInside(realpathSync.native(containmentRoot), realpathSync.native(containedPath)) || repo.trust.status === 'trusted'
    ? { trusted: true }
    : { trusted: false, fix: 'svega trust approve' };
}

function isExecutableOriginTrusted(
  origin: PackOrigin, repo: Repository, resolved: PolicyResolution, sourceRoot = repo.root, containmentRoot = sourceRoot,
): boolean {
  return executableOriginTrust(origin, repo, resolved, sourceRoot, containmentRoot).trusted;
}

function readinessExecutables(repo: Repository, resolved: PolicyResolution): readonly ReadinessExecutable[] {
  const checks = resolved.policy.checks.map((check): ReadinessExecutable => {
    const trust = executableOriginTrust(check.origin, repo, resolved);
    return {
      kind: 'check',
      id: check.id,
      commands: [check.command],
      layer: check.origin.scope,
      packId: check.origin.packId,
      trusted: trust.trusted,
      ...(trust.trusted ? {} : { fix: trust.fix }),
      ...(check.parser === undefined ? {} : { parser: check.parser }),
      ...(check.ratchetMode === undefined ? {} : { ratchetMode: check.ratchetMode }),
    };
  });
  const tests = Object.entries(resolved.policy.tests).map(([mode, spec]): ReadinessExecutable => {
    const trust = executableOriginTrust(spec.origin, repo, resolved);
    return {
      kind: 'test',
      id: mode,
      commands: [spec.command, ...(spec.isolatedCommand === undefined ? [] : [spec.isolatedCommand])],
      layer: spec.origin.scope,
      packId: spec.origin.packId,
      trusted: trust.trusted,
      ...(trust.trusted ? {} : { fix: trust.fix }),
    };
  });
  const workflows = resolved.policy.workflows
    .filter((workflow) => workflow.required)
    .map((workflow): ReadinessExecutable => {
      const trust = executableOriginTrust(workflow.origin, repo, resolved);
      return {
        kind: 'workflow',
        id: workflow.id,
        commands: [workflow.command],
        layer: workflow.origin.scope,
        packId: workflow.origin.packId,
        trusted: trust.trusted,
        ...(trust.trusted ? {} : { fix: trust.fix }),
      };
    });
  const patternChecks = resolved.policy.patternChecks.map((rule): ReadinessExecutable => ({
    kind: 'pattern',
    id: rule.id,
    commands: [],
    layer: rule.origin.scope,
    packId: rule.origin.packId,
    trusted: true,
  }));
  const { architecture } = resolved.policy;
  const architectureChecks: readonly ReadinessExecutable[] = architecture === undefined || !enforcesArchitecture(architecture) ? [] : [{
    kind: 'architecture',
    id: 'architecture',
    commands: [],
    layer: architecture.origin.scope,
    packId: architecture.origin.packId,
    trusted: true,
  }];
  return [...checks, ...tests, ...workflows, ...patternChecks, ...architectureChecks];
}

function modelReadinessFor(
  repo: Repository,
  resolved: PolicyResolution,
  changedFiles: readonly string[],
): ModelReadinessSummary | undefined {
  const catalog = discoverModelCatalog({
    worktreeRoot: repo.root,
    repositoryModelDirs: resolved.policy.repositoryModelDirs.map((entry) => entry.dir),
    packFormalDirs: resolved.policy.formalDirs.map(({ dir, origin }) => ({
      dir: policyAsset(dir, origin),
      packId: origin.packId,
      packScope: origin.scope,
    })),
  });
  if (
    catalog.entries.length === 0
    && catalog.roots.length === 0
    && catalog.diagnostics.length === 0
    && resolved.policy.requiredModelChecks.length === 0
  ) {
    return undefined;
  }
  const mapped = catalog.entries.filter((entry) => entry.coveredFiles.length > 0).length;
  const manual = catalog.entries.length - mapped;
  const incomplete = catalog.entries.filter((entry) => entry.incompleteReasons.length > 0).length;
  const coveredByDiff = catalog.entries.filter((entry) => matchCoveredPaths(entry, changedFiles, repo.root).length > 0).length;
  return {
    mapped,
    manual,
    required: resolved.policy.requiredModelChecks.length,
    coveredByDiff,
    incomplete,
    diagnostics: catalog.diagnostics.length,
  };
}

function testBudgetReadinessFor(resolved: PolicyResolution, effectivePreset: PolicyPreset): TestBudgetReadinessSummary | undefined {
  if (resolved.policy.testBudget === undefined) return undefined;
  const effectiveModes = resolveEffectiveModeBudgets(resolved.policy, effectivePreset);
  const modeEntries = Object.entries(effectiveModes);
  let lockedModes = 0;
  let runtimeRequiredModes = 0;
  for (const [modeName, budget] of modeEntries) {
    if (resolved.policy.testBudget.modes[modeName]?.locked === true) lockedModes += 1;
    const reqKeys = Object.keys(budget.require ?? {}).filter((k) => k !== 'units' && k !== 'sourceBytes');
    if (reqKeys.length > 0) runtimeRequiredModes += 1;
  }
  return {
    modes: modeEntries.length,
    lockedModes,
    runtimeRequiredModes,
    structuralOnlyModes: modeEntries.length - runtimeRequiredModes,
  };
}

function readinessFor(
  repo: Repository,
  resolved: PolicyResolution,
  explicitPreset?: PolicyPreset,
  changedFiles?: readonly string[],
) {
  const effectivePreset = explicitPreset ?? resolved.policy.policyPreset;
  const packs: ReadinessPack[] = resolved.entries.map((entry) => ({
    id: entry.manifest.id,
    layer: entry.layer ?? entry.manifest.scope,
    hasMatch: hasPackMatch(entry.manifest.match),
    lockedRules: countLockedManifestRules(entry.manifest),
  }));
  const models = modelReadinessFor(repo, resolved, changedFiles ?? []);
  const testBudget = testBudgetReadinessFor(resolved, effectivePreset);
  return inspectReadiness({
    worktreeRoot: repo.root,
    stack: repo.stack,
    workspaceRoots: detectWorkspaceRoots(repo.root),
    policyPreset: effectivePreset,
    executables: readinessExecutables(repo, resolved),
    packs,
    ...(changedFiles === undefined ? {} : { changedFiles }),
    ...(models === undefined ? {} : { models }),
    ...(testBudget === undefined ? {} : { testBudget }),
  });
}

function policyFieldOrigin(resolved: PolicyResolution, definesField: (manifest: PolicyPackEntry['manifest']) => boolean): PackOrigin | undefined {
  const pack = resolved.policy.packs.findLast(({ id, source, packDir }) => resolved.entries.some((entry) =>
    entry.manifest.id === id && entry.source === source && entry.packDir === packDir && definesField(entry.manifest)));
  return pack === undefined ? undefined : { ...pack, packId: pack.id };
}

const allLines = [{ start: 1, end: Number.MAX_SAFE_INTEGER }];

async function checkScope(root: string, base: string, files: readonly string[], full: boolean): Promise<ChangedScope> {
  const scope = await computeChangedScope(root, base);
  if (files.length) {
    const paths = [...new Set(await Promise.all(files.map(async (file) => {
      const path = await prospectivePath(resolve(root, file));
      if (!isInside(root, path) || path === root) throw new Error(`File must be inside the target worktree: ${file}`);
      return relative(root, path).replaceAll(sep, '/');
    })))];
    return { ...scope, changedFiles: paths, changedLines: new Map(paths.map((path) =>
      [path, (full ? undefined : scope.changedLines.get(path)) ?? allLines])) };
  }
  if (!full) return scope;
  const fastAll = await tryListWorktreeFilesFast(root, 'cached-and-others');
  const paths = fastAll !== undefined
    ? [...fastAll]
    : [...new Set((await execGit(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean))].sort();
  return { ...scope, changedFiles: paths, changedLines: new Map(paths.map((path) => [path, allLines])) };
}

type CheckOutput = RawCheckOutput & { readonly baselineKey?: string };

function scopedFingerprint(fingerprint: string, baselineKey?: string): string {
  return baselineKey === undefined ? fingerprint : computeConfigHash([baselineKey, fingerprint]);
}

function checkBaseline({ baselineKey, mode, findings }: CheckOutput, baseline: BaselineSnapshot | undefined) {
  if (baseline === undefined || baselineKey === undefined || mode !== 'baseline-fingerprint') return baseline;
  const fingerprints = new Map(findings.map((finding) => {
    const fingerprint = findingFingerprint(finding);
    return [scopedFingerprint(fingerprint, baselineKey), fingerprint];
  }));
  return { ...baseline, fingerprints: baseline.fingerprints.flatMap((key) => fingerprints.get(key) ?? []) };
}

function snapshotCheckFindings({ baselineKey, mode, findings }: CheckOutput): readonly string[] {
  if (mode !== 'baseline-fingerprint') return [];
  return findings.map((finding) => scopedFingerprint(findingFingerprint(finding), baselineKey));
}

async function inspectChecks(args: Invocation, cwd: string, base: string, full: boolean, files: readonly string[] = [],
  policyPreset?: PolicyPreset, approvalRoot?: string) {
  const repo = await repository(args, cwd, approvalRoot);
  const { root, stack } = repo;
  const [scope, resolved] = await Promise.all([checkScope(root, base, files, full), resolvePolicy(args, repo)]);
  const { policy } = resolved;
  const options = {
    ...staticOptions(root, stack, scope, policyPreset ?? policy.policyPreset, args.env),
    policy: { ...policy, policyPreset: policyPreset ?? policy.policyPreset },
    env: args.env,
    ...(files.length || !full ? { targetFiles: scope.changedFiles } : {}),
  };
  const { cachePaths } = options;
  await assertOutsideWorktree(root, cachePaths.worktreeDir, cachePaths.baselineDir, join(cachePaths.evidenceDir, 'gate-log.tsv'));
  const permitted: typeof policy.checks[number][] = [];
  const blocked: RawCheckOutput[] = [];
  for (const check of policy.checks) {
    const trust = executableOriginTrust(check.origin, repo, resolved);
    if (trust.trusted) {
      permitted.push(check);
    } else {
      blocked.push({
        tool: 'custom', mode: 'baseline-fingerprint', durationMs: 0, command: check.command,
        findings: [], customCheckId: check.id, ...(check.evidence === undefined ? {} : { evidence: check.evidence }),
        execution: 'not-run',
        error: `Custom check ${check.id} requires trust approval for ${check.origin.scope === 'repo' ? '.svega.json' : check.origin.packId}. Run: ${trust.fix}`,
      });
    }
  }
  const staticChecks = jsStacks.has(stack) ? runTsJsStaticChecks({ ...options, trustStatus: repo.trust.status })
    : stack === 'flutter' ? runFlutterStaticChecks(options)
    : stack === 'infra' ? runTerraformStaticChecks(options)
    : stack === 'generic' ? runGenericJsSyntaxCheck(options).then((result) => [result])
    : Promise.resolve([]);
  const [standard, custom, suppressions, patterns] = await Promise.all([
    staticChecks,
    runGenericCustomChecks({
      ...options,
      policy: { ...options.policy, checks: permitted },
      trustStatus: 'trusted',
      ...(args.io.workExecutor === undefined ? {} : { executor: args.io.workExecutor }),
    }),
    runSuppressionAudit({ worktreeRoot: root, scope }),
    runPatternAudit({ worktreeRoot: root, scope, rules: options.policy.patternChecks }),
  ]);
  const customOutputs = custom.map((output, index): CheckOutput => {
    const check = permitted[index];
    if (check === undefined) throw new Error('Custom check returned an unexpected result.');
    const { id, origin } = check;
    return { ...output, baselineKey: JSON.stringify([output.tool, id, origin.packId, origin.source]) };
  });
  const outputs: CheckOutput[] = [...standard, ...customOutputs, ...blocked, suppressions, ...patterns];
  const typescriptPolicy = jsStacks.has(stack) ? standard.find(({ tool }) => tool === 'policy') : undefined;
  return { ...options, outputs, typescriptPolicy, repo, resolved, effectivePreset: policyPreset ?? policy.policyPreset };
}

function scopeArchitectureCheck(result: RatchetedCheckResult, selected: ReadonlySet<string>): RatchetedCheckResult {
  const blocking = result.blocking.filter(({ file }) => selected.has(file));
  const advisoryFindings = result.advisoryFindings?.filter(({ file }) => selected.has(file));
  return {
    ...result,
    blocking,
    status: blocking.length === 0 ? 'pass' : 'fail',
    execution: blocking.length === 0 ? 'success' : 'failure',
    ...(advisoryFindings === undefined ? {} : { advisoryFindings }),
  };
}

async function runGate(args: Invocation, cwd: string, base: string, full = false, files: readonly string[] = [], policyPreset?: PolicyPreset, approvalRoot?: string) {
  const { profile, cachePaths, outputs, typescriptPolicy, repo, resolved, effectivePreset } = await inspectChecks(args, cwd, base, full, files, policyPreset, approvalRoot);
  const baselinePath = join(cachePaths.baselineDir, `${profile.baseSha}.json`);
  const baseline = full ? undefined : await loadBaseline(baselinePath);
  const scope = profile.scope;
  const selected = new Set(scope.changedFiles);
  const checks = await Promise.all(outputs.map(async (output) => {
    const findings = files.length ? output.findings.filter(({ file }) => selected.has(file)) : output.findings;
    if (output === typescriptPolicy && baseline !== undefined && output.mode === 'baseline-fingerprint'
      && output.error === undefined && output.skip === undefined) {
      const diff = files.length ? await computeChangedScope(repo.root, profile.baseSha) : scope;
      return ratchetAssertionSites({ ...output, findings }, repo.root, diff);
    }
    if (output === typescriptPolicy && !full && output.mode === 'diff-lines'
      && output.error === undefined && output.skip === undefined) {
      return ratchetStrictAssertionSites({ ...output, findings }, repo.root, scope,
        async () => files.length ? computeChangedScope(repo.root, profile.baseSha) : scope);
    }
    if (!full || files.length) return applyRatchet({ ...output, findings }, scope, checkBaseline({ ...output, findings }, baseline));
    const allPaths = [...new Set([...scope.changedFiles, ...findings.map(({ file }) => file)])];
    return applyRatchet({ ...output, findings }, {
      ...scope, changedFiles: allPaths, changedLines: new Map(allPaths.map((file) => [file, allLines])),
    });
  }));
  const baseReport = buildGateReport(profile, checks);
  const repositoryModelDirs = resolved.policy.repositoryModelDirs.map((entry) => entry.dir);
  const packFormalDirs = resolved.policy.formalDirs.map(({ dir, origin }) => ({
    dir: policyAsset(dir, origin),
    packId: origin.packId,
    packScope: origin.scope,
  }));
  const hasCatalogModels = discoverModelCatalog({ worktreeRoot: repo.root, repositoryModelDirs, packFormalDirs }).entries.length > 0;
  const triggerPaths = !hasCatalogModels
    ? []
    : files.length > 0
      ? scope.changedFiles
      : await computeModelTriggerPaths(repo.root, profile.baseSha);
  const [formalResult, budgetResult, architectureResult] = await Promise.all([
    runFormalGateChecks({
      worktreeRoot: repo.root,
      baseSha: profile.baseSha,
      changedPaths: triggerPaths,
      full,
      explicitFiles: files.length > 0,
      repositoryModelDirs,
      packFormalDirs,
      requiredModelChecks: resolved.policy.requiredModelChecks,
      env: args.env,
      ...(args.io.formalTypedExecutor === undefined ? {} : { typedExecutor: args.io.formalTypedExecutor }),
    }),
    runStructuralTestBudgetGate({
      worktreeRoot: repo.root,
      baseSha: profile.baseSha,
      ...(full ? {} : { changedFiles: scope.changedFiles }),
      policy: resolved.policy,
      effectivePreset,
    }),
    resolved.policy.architecture === undefined
      ? undefined
      : runGateArchitectureCheck({ repoRoot: repo.root, baseSha: profile.baseSha, policy: resolved.policy.architecture, full }),
  ]);
  const architectureCheck = architectureResult === undefined || files.length === 0
    ? architectureResult
    : scopeArchitectureCheck(architectureResult, selected);

  const budgetCheck: RatchetedCheckResult | undefined = budgetResult.blockingFindings.length === 0
    ? undefined
    : {
        tool: 'test-budget',
        mode: 'diff-files',
        status: 'fail',
        evidence: 'static',
        execution: 'failure',
        durationMs: budgetResult.totalDurationMs,
        blocking: budgetResult.blockingFindings,
        suppressedBaselineCount: 0,
        command: 'svega check (test-budget)',
      };

  const mergedChecks = [...baseReport.checks, ...[budgetCheck, architectureCheck].filter((entry) => entry !== undefined)];
  const mergedStatus: GateReport['status'] = baseReport.status === 'error' || formalResult.status === 'error'
    ? 'error'
    : baseReport.status === 'fail' || formalResult.status === 'fail' || budgetCheck !== undefined || architectureCheck?.status === 'fail'
      ? 'fail'
      : 'pass';

  const includeTestBudget = resolved.policy.testBudget !== undefined || budgetCheck !== undefined;
  const report: GateReport = formalResult.outcomes.length === 0 && !includeTestBudget && architectureCheck === undefined
    ? baseReport
    : {
        ...baseReport,
        checks: mergedChecks,
        status: mergedStatus,
        ...(formalResult.outcomes.length === 0 ? {} : { models: formalResult.outcomes }),
        ...(formalResult.warnings.length > 0 ? { modelWarnings: formalResult.warnings } : {}),
        ...(includeTestBudget ? { testBudget: budgetResult.outcomes } : {}),
        totalDurationMs: baseReport.totalDurationMs + formalResult.totalDurationMs + (includeTestBudget ? budgetResult.totalDurationMs : 0)
          + (architectureCheck?.durationMs ?? 0),
      };

  if (formalResult.outcomes.length > 0) {
    const [headSha, dirtyText] = await Promise.all([
      resolveCommit(repo.root, 'HEAD').catch(() => undefined),
      execGit(repo.root, ['status', '--porcelain', '--untracked-files=all']).catch(() => ''),
    ]);
    await saveFormalLastRun(cachePaths.evidenceDir, {
      version: 1,
      ranAt: new Date().toISOString(),
      ...(headSha === undefined ? {} : { headSha }),
      baseSha: profile.baseSha,
      dirty: dirtyText.trim().length > 0,
      status: formalResult.status,
      models: formalResult.outcomes,
      warnings: formalResult.warnings,
    });
  }

  await appendGateLog(cachePaths.evidenceDir, { ...report, timestamp: new Date().toISOString() });
  return { report, repo, resolved, effectivePreset, changedFiles: scope.changedFiles };
}

async function gate(args: Invocation, cwd: string, base: string, full = false, files: readonly string[] = [], policyPreset?: PolicyPreset, approvalRoot?: string) {
  return (await runGate(args, cwd, base, full, files, policyPreset, approvalRoot)).report;
}

async function auditArchitecture(args: Invocation): Promise<number> {
  if (args.positionals.length > 0) throw new Error(`Unexpected argument: ${args.positionals[0]}`);
  const policyPath = args.value('policy');
  const baseSha = args.value('base');
  const headSha = args.value('head');
  if (policyPath === undefined) throw new Error('--policy is required');
  if (baseSha === undefined) throw new Error('--base is required');
  if (policyPath === '') throw new Error('--policy must not be empty');
  if (baseSha === '') throw new Error('--base must not be empty');
  if (headSha === '') throw new Error('--head must not be empty');
  const resolvedPolicyPath = resolve(args.cwd, policyPath);
  let policyInput: unknown;
  try {
    policyInput = JSON.parse(await readFile(resolvedPolicyPath, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read architecture policy ${resolvedPolicyPath}: ${error instanceof SyntaxError ? 'invalid JSON' : 'read failed'}`);
  }
  const policy = parseArchitecturePolicy(policyInput);
  const repoRoot = await gitWorktreeRoot(args.cwd);
  const report = await runArchitectureAudit({ repoRoot, baseSha, headSha: headSha ?? 'HEAD', policy });
  args.print(report, formatArchitectureAuditText(report));
  return report.blocking.length === 0 ? 0 : 1;
}

async function check(args: Invocation, full = args.flag('full')): Promise<number> {
  const explicitPreset = args.value('preset');
  const { report, repo, resolved, effectivePreset, changedFiles } = await runGate(
    args, args.cwd, args.value('base') ?? 'HEAD', full,
    args.list('files').map((file) => resolve(args.cwd, file)),
    explicitPreset === undefined ? undefined : preset(explicitPreset),
  );
  const readiness = readinessFor(repo, resolved, effectivePreset, changedFiles);
  const architectureAdvisoryCount = report.checks.find(({ tool }) => tool === 'architecture')?.advisoryFindings?.length ?? 0;
  const advisories = [
    ...uiChangeAdvisories(changedFiles),
    ...(architectureAdvisoryCount === 0
      ? []
      : [`Architecture advisory: ${architectureAdvisoryCount} new architecture violation(s) detected (enforce: advisory).`]),
  ];
  const agentFeedback = args.flag('agent-feedback') ? formatAgentFixFeedback(report) : undefined;
  args.print(
    { tool: 'svega', ...report, readiness, advisories, ...(agentFeedback === undefined ? {} : { agentFeedback }) },
    agentFeedback?.prompt ?? formatGateReportText(report, readiness, advisories),
  );
  return report.status === 'pass' ? 0 : 1;
}

function expandFileOptions(args: readonly string[]): string[] {
  const expanded: string[] = [];
  let collecting = false;
  let count = 0;
  for (const value of args) {
    if (value === '--files') {
      if (collecting && !count) throw new Error('--files requires a path');
      collecting = true;
      count = 0;
    } else if (collecting && !value.startsWith('-')) {
      expanded.push(`--files=${value}`);
      count++;
    } else {
      if (collecting && !count) throw new Error('--files requires a path');
      collecting = false;
      expanded.push(value);
    }
  }
  if (collecting && !count) throw new Error('--files requires a path');
  return expanded;
}

function integer(value: string, label: string, minimum = 0): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum) {
    throw new Error(`${label} must be an integer of at least ${minimum}`);
  }
  return number;
}

function amount(value: string, label: string): number {
  const number = Number(value);
  if (!value.trim() || !Number.isFinite(number) || number < 0) throw new Error(`${label} must be a nonnegative number`);
  return number;
}

async function autopilotState(
  args: Invocation,
  cwd = args.cwd,
  preResolvedRoot?: string,
  extraOutsidePaths?: (evidenceDir: string) => readonly string[],
) {
  const root = preResolvedRoot ?? await repoRoot(cwd);
  const [repoCommonDir, discoveredRoots] = await Promise.all([gitCommonDir(root), listWorktreeRoots(root)]);
  const roots = [...new Set(discoveredRoots)].sort();
  const legacy = roots.map((root) => {
    const paths = resolveCachePaths('generic', computeWorktreeId(root), args.env);
    return { root, fleet: defaultFleetStorePath(paths), ledger: defaultVerdictLedgerPath(paths) };
  });
  const evidenceDir = resolveRepoStateDir(repoCommonDir, args.env);
  const ledger = defaultVerdictLedgerPath({ evidenceDir });
  const extraPaths = extraOutsidePaths === undefined ? [] : extraOutsidePaths(evidenceDir);
  await assertOutsideResolvedWorktrees(roots, resolveCacheRoot(args.env), evidenceDir, ledger, `${ledger}.lock`, legacyVerdictRootsPath(ledger),
    ...legacy.flatMap(({ fleet, ledger }) => [fleet, ledger]), ...extraPaths);
  return { root, roots, repoCommonDir, evidenceDir, ledger, legacy };
}

async function isSameDirectory(left: string, right: string): Promise<boolean> {
  return left === right || await realpath(left) === await realpath(right);
}

async function gitCommonDir(root: string): Promise<string> {
  const localDirs = await resolveLocalGitDirs(root);
  if (localDirs !== undefined) return localDirs.commonDir;
  const env = ambientEnv();
  if (!env.GIT_DIR && !env.GIT_COMMON_DIR && !env.GIT_WORK_TREE) {
    const dotGitPath = join(root, '.git');
    const dotGit = await lstat(dotGitPath).catch(() => undefined);
    if (dotGit?.isDirectory()) {
      const head = await lstat(join(dotGitPath, 'HEAD')).catch(() => undefined);
      if (head !== undefined && !head.isDirectory()) return realpath(dotGitPath);
    } else if (dotGit?.isFile()) {
      const text = await readFile(dotGitPath, 'utf8').catch(() => '');
      if (text.startsWith('gitdir: ')) {
        const gitDir = resolve(root, text.slice('gitdir: '.length).replace(/\r?\n$/, ''));
        const commonText = await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => undefined);
        if (commonText !== undefined) {
          const resolved = await realpath(resolve(gitDir, commonText.replace(/\r?\n$/, ''))).catch(() => undefined);
          if (resolved !== undefined) return resolved;
        }
      }
    }
  }
  const path = await execGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return realpath(path.replace(/\r?\n$/, ''));
}

const defaultTrunkCandidates = [
  'refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/heads/main',
  'refs/remotes/origin/master', 'refs/heads/master', 'refs/heads/trunk',
] as const;

async function trunkSha(root: string, ref: string | undefined): Promise<string> {
  if (ref !== undefined) return resolveCommit(root, ref);
  const found = await resolveFirstExistingCommitRef(root, defaultTrunkCandidates);
  if (found !== undefined) return found.sha;
  throw new Error('Could not resolve trunk. Specify an explicit ref.');
}

async function assertCheckoutMatchesPolicyHead(root: string, headSha: string): Promise<void> {
  const checkedOutHead = await resolveCommit(root, 'HEAD');
  const fastClean = await tryIsWorktreeCleanAtHead(root);
  const dirty = fastClean === true ? '' : (await execGit(root, ['status', '--porcelain', '--untracked-files=all'])).trim();
  if (dirty.length > 0) {
    throw new Error('Uncommitted or untracked changes exist in the worktree. Commit or discard them before evaluating verdicts.');
  }
  if (headSha !== checkedOutHead) {
    const [checkedOutTree, headTree] = await Promise.all([
      tryReadLooseCommitTree(root, checkedOutHead).then((t) => t ?? execGit(root, ['rev-parse', `${checkedOutHead}^{tree}`])),
      tryReadLooseCommitTree(root, headSha).then((t) => t ?? execGit(root, ['rev-parse', `${headSha}^{tree}`])),
    ]);
    if (checkedOutTree.trim() !== headTree.trim()) {
      throw new Error(`Checked-out worktree differs from ${headSha}. Check out ${headSha} before evaluating verdicts so repository policy is resolved from that commit.`);
    }
  }
}

async function verdictPatchWithPolicy(
  args: Invocation,
  { root, roots, repoCommonDir, legacy }: Awaited<ReturnType<typeof autopilotState>>,
  { trunk, mission, recordedPolicyHash, legacyRoots = [], repo: preRepo, snapshot }: {
    trunk?: string;
    mission?: { headSha: string; baseSha: string; treeSha: string } | undefined;
    recordedPolicyHash?: string | undefined;
    legacyRoots?: readonly string[];
    repo?: Awaited<ReturnType<typeof repository>>;
    snapshot?: PolicyResolution;
  } = {},
) {
  const headSha = await resolveCommit(root, args.value('head') ?? mission?.headSha ?? 'HEAD');
  if (mission !== undefined && headSha !== mission.headSha) throw new Error('--head does not match the finalized mission commit');
  await assertCheckoutMatchesPolicyHead(root, headSha);
  const base = args.value('base') ?? mission?.baseSha;
  let baseSha: string;
  if (base === undefined) {
    const resolvedTrunk = trunk ?? await trunkSha(root, undefined);
    baseSha = (await tryFindUniqueLooseMergeBase(root, resolvedTrunk, headSha))
      ?? (await execGit(root, ['merge-base', resolvedTrunk, headSha])).trim();
  } else {
    baseSha = await resolveCommit(root, base);
  }
  if (mission !== undefined) {
    if (baseSha !== mission.baseSha) throw new Error('--base does not match the gated mission base');
    const treeSha = (await tryReadLooseCommitTree(root, headSha))
      ?? (await execGit(root, ['rev-parse', `${headSha}^{tree}`])).trim();
    if (treeSha !== mission.treeSha) throw new Error('The finalized mission commit does not match the gated mission tree');
  }
  const [patchId, gateLoosening, deltaFingerprint, resolvedPair] = await Promise.all([
    computeGitPatchId(root, baseSha, headSha, { verifiedCommits: true }),
    detectGateLoosening(root, baseSha, headSha, { verifiedCommits: true }),
    computeDeltaFingerprint(root, baseSha, headSha, { verifiedCommits: true }),
    (async () => {
      const repo = preRepo ?? await repository(args, root, undefined, undefined, { root, roots });
      const resolved = snapshot ?? await resolvePolicy(args, repo);
      return { repo, resolved };
    })(),
  ]);
  const { policy, entries } = resolvedPair.resolved;
  const checkoutPolicy = entries.some(({ packDir }) => packDir === root);
  const hashAt = (packDir: string) => computeConfigHash(packDir === root ? policy
    : mergeResolvedPolicy(entries.map((entry) => entry.packDir === root ? { ...entry, packDir } : entry), policy.policyPreset));
  const normalizedHash = hashAt(checkoutPolicy ? join(repoCommonDir, '.svega-worktree') : root);
  const policyHash = checkoutPolicy && recordedPolicyHash !== undefined && recordedPolicyHash !== normalizedHash
    && [...legacy.map(({ root }) => root), ...legacyRoots].some((root) => hashAt(root) === recordedPolicyHash)
    ? recordedPolicyHash : normalizedHash;
  return {
    patch: { headSha, baseSha, patchId, gateLoosening, deltaFingerprint, policyHash },
    repo: resolvedPair.repo,
    resolved: resolvedPair.resolved,
  };
}

async function verdictPatch(
  args: Invocation,
  state: Awaited<ReturnType<typeof autopilotState>>,
  options: Parameters<typeof verdictPatchWithPolicy>[2] = {},
) {
  return (await verdictPatchWithPolicy(args, state, options)).patch;
}

function verdictMeasurements(args: Invocation, missionJobKey?: string) {
  const model = args.value('model');
  const cost = args.value('cost');
  const attempts = args.value('attempts');
  const duration = args.value('duration-ms');
  if (model === undefined && cost === undefined && attempts === undefined && duration === undefined) return {};
  return { metrics: {
    attempts: integer(attempts ?? '1', '--attempts', 1),
    durationMs: amount(duration ?? '0', '--duration-ms'),
    ...(model === undefined ? {} : { model: required(model, '--model') }),
    ...(cost === undefined ? {} : { estimatedCostUsd: amount(cost, '--cost') }),
    ...(missionJobKey === undefined ? {} : { missionJobKey }),
  } };
}

function verdictAuthPolicy(env: NodeJS.ProcessEnv): VerdictAuthPolicy {
  const signingKey = env.SVEGA_SIGNING_KEY;
  const verifierSigningKey = env.SVEGA_VERIFIER_SIGNING_KEY;
  const rootSigningKey = env.SVEGA_ROOT_SIGNING_KEY;
  const requireSigned = env.SVEGA_REQUIRE_SIGNED_RECEIPTS;
  const verifiers = env.SVEGA_AUTHORIZED_VERIFIERS;
  const roots = env.SVEGA_AUTHORIZED_ROOTS;
  return {
    ...(signingKey === undefined ? {} : { signingKey: required(signingKey, 'SVEGA_SIGNING_KEY') }),
    ...(verifierSigningKey === undefined ? {} : { verifierSigningKey: required(verifierSigningKey, 'SVEGA_VERIFIER_SIGNING_KEY') }),
    ...(rootSigningKey === undefined ? {} : { rootSigningKey: required(rootSigningKey, 'SVEGA_ROOT_SIGNING_KEY') }),
    ...(verifiers === undefined ? {} : { authorizedVerifiers: verifiers.split(',').map((id) => id.trim()).filter(Boolean) }),
    ...(roots === undefined ? {} : { authorizedRoots: roots.split(',').map((id) => id.trim()).filter(Boolean) }),
    ...(requireSigned === '1' || requireSigned === 'true' ? { requireSignedReceipts: true } : {}),
  };
}

async function missionVerdictDefaults(args: Invocation, root: string, repoCommonDir: string, runId: string) {
  const jobId = required(args.value('job-id'), '--job-id');
  const cacheRoot = await prospectivePath(resolve(resolveCacheRoot(args.env)));
  const run = await loadPreparedMissionRun(cacheRoot, runId);
  if (!await isSameDirectory(await gitCommonDir(run.repoRoot), repoCommonDir)) throw new Error('Mission run belongs to a different repository');
  const index = run.jobs.findIndex((job) => job.jobId === jobId);
  const job = run.jobs[index];
  if (job === undefined) throw new Error(`Mission job not found: ${jobId}`);

  const directory = join(cacheRoot, 'runs', runId, `job-${index + 1}`);
  const finalizationPath = join(directory, 'finalization.json');
  const gatePath = join(directory, 'gate.json');
  await assertOutsideWorktree(root, finalizationPath, gatePath);
  const finalized = await readJsonIfExists(finalizationPath);
  const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  if (!isRecord(finalized) || finalized.phase !== 'complete' || !isRecord(finalized.outcome)) {
    throw new Error(`Mission job is not finalized: ${runId}/${jobId}`);
  }
  const { outcome } = finalized;
  if (outcome.verdict !== 'approve') throw new Error(`Mission job was not approved: ${runId}/${jobId}`);
  if (outcome.runId !== runId || outcome.jobId !== jobId || outcome.branchName !== job.branchName
    || typeof outcome.summary !== 'string' || !outcome.summary.trim()
    || typeof outcome.commitSha !== 'string' || !sha.test(outcome.commitSha)) {
    throw new Error(`Invalid mission finalization record: ${finalizationPath}`);
  }

  const gate = await readJsonIfExists(gatePath);
  if (!isRecord(gate) || gate.runId !== runId || gate.jobId !== jobId || gate.status !== 'pass'
    || !isRecord(gate.diff) || gate.diff.baseSha !== job.baseSha || typeof gate.treeSha !== 'string' || !sha.test(gate.treeSha)
    || !Array.isArray(gate.checks) || gate.checks.length === 0) {
    throw new Error(`A passing mission gate is required: ${runId}/${jobId}`);
  }
  const checks = gate.checks.map((check: unknown) => {
    if (!isRecord(check) || check.status !== 'pass' || typeof check.id !== 'string' || !check.id.trim()) {
      throw new Error(`Invalid mission gate check: ${gatePath}`);
    }
    return check.id;
  });
  return {
    ownerId: job.builderTarget.id, verifierId: job.verifierTarget.id,
    runId: `mission:${runId}:${jobId}`,
    baseSha: job.baseSha, headSha: outcome.commitSha, decision: 'pass', summary: outcome.summary, treeSha: gate.treeSha,
    gateSummary: `Passed checks: ${checks.join(', ')}`,
    evidence: [`mission:${runId}/${jobId}`, `tree:${gate.treeSha}`, ...checks.map((id) => `gate:${id}`)],
  };
}

async function preapproveCurrentRuleChange(
  args: Invocation,
  state: Awaited<ReturnType<typeof autopilotState>>,
  prRef: string,
  previous: VerdictRecord | undefined,
  authPolicy: VerdictAuthPolicy,
  signatureField: { readonly signature?: string },
): Promise<number> {
  const signedBy = required(args.value('by'), '--by');
  const reason = required(args.value('reason'), '--reason');
  const verifierProofRef = required(args.value('proof'), '--proof');
  const owner = args.value('owner');
  const approval = await updateWorkStore(defaultWorkStorePath(state.evidenceDir), async (store) => {
    const item = resolveLinkedWorkItem(store, prRef);
    let ownerId: string;
    let targetRoot: string;
    let canonicalPrRef: string;
    let scopedArgs = args;
    if (item === undefined) {
      ownerId = required(owner, '--owner');
      targetRoot = state.root;
      canonicalPrRef = previous?.prRef ?? prRef;
    } else {
      if (owner !== undefined && owner.trim() !== item.ownerId.trim()) {
        throw new Error(`--owner does not match the task owner (${item.ownerId}).`);
      }
      ownerId = item.ownerId;
      targetRoot = realpathSync(item.binding.worktreeRoot);
      const checked = item.stage === 'checks-passed' || item.stage === 'review-passed' ? item.gate : undefined;
      scopedArgs = scopedInvocation(args, {
        head: args.value('head') ?? checked?.headSha ?? 'HEAD',
        base: args.value('base') ?? checked?.baseSha ?? item.binding.baseSha,
      });
      canonicalPrRef = previous?.prRef ?? (item.pr !== undefined ? String(item.pr) : `work:${item.id}`);
    }
    const patch = await verdictPatch(scopedArgs, { ...state, root: targetRoot });
    const dirty = await execGit(targetRoot, ['status', '--porcelain', '--untracked-files=all']);
    if (dirty.trim().length > 0) {
      throw new Error('The worktree has uncommitted or untracked changes. Commit or discard them before approving the rule change.');
    }
    if (await resolveCommit(targetRoot, 'HEAD') !== patch.headSha) {
      throw new Error(`Checked-out HEAD differs from ${patch.headSha}. Check it out before approving the rule change.`);
    }
    if (patch.gateLoosening.length === 0) throw new Error('No gate loosening detected on the current change.');
    const treeSha = (await execGit(targetRoot, ['rev-parse', '--verify', '--end-of-options', `${patch.headSha}^{tree}`])).trim();
    const stored = await savePendingRuleApproval(state.ledger, {
      prRef: canonicalPrRef, ownerId, baseSha: patch.baseSha, headSha: patch.headSha, treeSha, patchId: patch.patchId,
      deltaFingerprint: patch.deltaFingerprint, gateLoosening: patch.gateLoosening,
      countersign: { signedBy, reason, verifierProofRef, patchId: patch.patchId, ...signatureField },
    }, authPolicy);
    return { store, result: stored };
  });
  args.print(approval, `Approved the current rule change for ${approval.prRef}. Record a passing review to use it.`);
  return 0;
}

async function verdict(args: Invocation): Promise<number> {
  const [rawAction = 'list'] = args.positionals;
  const actionMap: Readonly<Record<string, string>> = {
    list: 'list',
    'list-reviews': 'list',
    record: 'record',
    'record-review': 'record',
    check: 'check',
    'check-review': 'check',
    countersign: 'countersign',
    'approve-rule-change': 'countersign',
  };
  const action = Object.hasOwn(actionMap, rawAction) ? actionMap[rawAction] : rawAction;
  const state = await autopilotState(args);
  const { root, repoCommonDir, ledger, legacy } = state;
  const { records, legacyRoots } = await loadSharedVerdictLedger(ledger, legacy);
  if (action === 'list') {
    const lines = records.map(({ prRef, decision, retired, summary }) =>
      `${prRef} ${retired ? `${retired === 'unsaved' ? retired : 'withdrawn'} (${decision})` : decision} — ${summary}`);
    args.print(records, lines.join('\n') || 'No reviews recorded.');
    return 0;
  }
  const prRef = required(args.value('pr'), '--pr');
  const previous = findVerdict(records, prRef);
  const authPolicy = verdictAuthPolicy(args.env);
  const signature = args.value('signature');
  const signatureField = signature === undefined ? {} : { signature: required(signature, '--signature') };
  switch (action) {
    case 'record': {
      const missionId = args.value('from-mission');
      const mission = missionId === undefined ? undefined : await missionVerdictDefaults(args, root, repoCommonDir, missionId);
      const ownerId = required(args.value('owner') ?? mission?.ownerId, '--owner');
      const verifierId = required(args.value('verifier') ?? mission?.verifierId, '--verifier');
      const rawDecision = required(args.value('decision') ?? mission?.decision, '--decision');
      const normalizedDecision = rawDecision === 'pass-with-notes' ? 'pass-notes' : rawDecision;
      const decision = choose(normalizedDecision, ['pass', 'pass-notes', 'fail'], '--decision');
      const summary = required(args.value('summary') ?? mission?.summary, '--summary');
      const evidence = args.list('evidence');
      const liveEvidence = mission !== undefined && evidence.length === 0 ? mission.evidence : evidence.map((entry) => entry.trim()).filter(Boolean);
      if (liveEvidence.length === 0) throw new Error('A verdict requires live evidence');
      const patch = await verdictPatch(args, state, { mission });
      const countersign = previous?.countersign;
      const runId = args.value('run-id') ?? mission?.runId;
      const input = {
        prRef: previous?.prRef ?? prRef, ownerId, verifierId, decision, summary, liveEvidence, ...patch,
        ...verdictMeasurements(args, mission?.runId),
        gateSummary: args.value('gate-summary') ?? mission?.gateSummary ?? '',
        ...(runId === undefined ? {} : { runId: required(runId, '--run-id') }), ...signatureField,
      };
      const ledgerInput = {
        ...input, ...(countersign !== undefined && hasMatchingCountersign(input, countersign) ? { countersign } : {}),
      };
      const writeVerdict = () => updateWorkStore(defaultWorkStorePath(state.evidenceDir), async (store) => {
        const item = resolveLinkedWorkItem(store, input.prRef);
        if (item !== undefined && verifierId.trim() === item.ownerId.trim()) {
          throw new Error(`Reviewer must differ from the owner (${item.ownerId}).`);
        }
        const usesPendingApproval = decision !== 'fail' && patch.gateLoosening.length > 0 && ledgerInput.countersign === undefined;
        const lockedHeadSha = (await execGit(root, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'])).trim();
        const treeSha = (await execGit(root, ['rev-parse', '--verify', '--end-of-options', `${patch.headSha}^{tree}`])).trim();
        const pinned = lockedHeadSha === patch.headSha || (item === undefined && !usesPendingApproval
          && treeSha === (await execGit(root, ['rev-parse', '--verify', '--end-of-options', `${lockedHeadSha}^{tree}`])).trim());
        if (!pinned) {
          throw new Error('Checked-out HEAD changed while the verdict was prepared. Re-run the review command.');
        }
        if (item === undefined) {
          return { store, result: await recordStandaloneVerdict(ledger, ledgerInput, treeSha, authPolicy) };
        }
        const candidate: RejectedChange = {
          headSha: patch.headSha,
          treeSha,
          deltaFingerprint: patch.deltaFingerprint,
        };
        if (decision !== 'fail' && item.history.some((event) => event.rejectedChange !== undefined && matchesRejectedChange(candidate, event.rejectedChange))) {
          throw new Error('This change was already rejected. Modify the change and run checks again.');
        }
        const context = {
          taskId: item.id,
          treeSha,
          ...(item.pr === undefined ? {} : { linkedPr: item.pr }),
        };
        return { store, result: await recordTaskVerdict(ledger, ledgerInput, context, authPolicy) };
      });
      const fleetId = args.value('fleet-id');
      const record = fleetId === undefined ? await writeVerdict() : await withFleetStore(state, true, async (path, store) => {
        const item = store.items.find(({ id }) => id === fleetId);
        if (item === undefined) throw new Error(`Unknown fleet item: ${fleetId}`);
        const prNumber = integer(prRef.replace(/^#/, ''), '--pr', 1);
        if (item.prNumber !== undefined && item.prNumber !== prNumber) {
          throw new Error(`Fleet item ${fleetId} already tracks PR #${item.prNumber}`);
        }
        const canAdvance = item.stage === 'triage' || item.stage === 'repro' || item.stage === 'build';
        const stage = canAdvance && decision !== 'fail' ? 'verify' : item.stage;
        const next = transitionFleetStage(store, fleetId, { stage, prNumber });
        const stored = await writeVerdict();
        if (next !== store) await saveFleetStore(path, next);
        return stored;
      });
      args.print(record, `Recorded ${decision} verdict for ${prRef}`);
      return 0;
    }
    case 'check': {
      if (previous === undefined) {
        const reason = `No verdict for ${prRef}`;
        args.print({ valid: false, carriedByPatchId: false, reason }, reason);
        return 1;
      }
      const patch = await verdictPatch(args, state, { recordedPolicyHash: previous.policyHash, legacyRoots });
      const result = checkVerdictValidity({
        record: previous, currentHeadSha: patch.headSha, currentPatchId: patch.patchId, currentBaseSha: patch.baseSha,
        currentDeltaFingerprint: patch.deltaFingerprint, currentPolicyHash: patch.policyHash,
        requireCountersign: patch.gateLoosening.length > 0, authPolicy,
      });
      const rejectionReason = await rejectedLinkedWorkReason({
        root, evidenceDir: state.evidenceDir, records, prRef, patch,
      });
      const checked = result.valid && rejectionReason !== undefined
        ? { valid: false, carriedByPatchId: false, reason: rejectionReason }
        : result;
      args.print(checked, checked.reason);
      return checked.valid ? 0 : 1;
    }
    case 'countersign': {
      if (args.flag('current')) return preapproveCurrentRuleChange(args, state, prRef, previous, authPolicy, signatureField);
      if (previous === undefined) throw new Error(`No verdict for ${prRef}`);
      const record = await attachCountersign(ledger, previous.prRef, {
        signedBy: required(args.value('by'), '--by'), reason: required(args.value('reason'), '--reason'),
        verifierProofRef: required(args.value('proof'), '--proof'), patchId: previous.patchId,
        prRef: previous.prRef, headSha: previous.headSha, baseSha: previous.baseSha,
        ...(previous.deltaFingerprint === undefined ? {} : { deltaFingerprint: previous.deltaFingerprint }), ...signatureField,
      }, authPolicy);
      args.print(record, `Countersigned ${prRef} for patch ${record.patchId}`);
      return 0;
    }
    default: throw new Error(`Unknown verdict action: ${action}`);
  }
}

function landingFlags(args: Invocation) {
  const mergeQueue = args.flag('auto-merge') || args.flag('merge-queue');
  return { mergeQueue, unattended: mergeQueue || args.flag('risk-auto') };
}

function attemptHoldNext(hold: LandingAttemptHold, observe: string, check: string): string {
  return hold === 'merge-requested' ? observe : `Restore access to the Vega cache, then run ${check}`;
}

function attemptHoldPreview(impact: LandingPreview, hold: LandingAttemptHold, prNumber: number, next: string) {
  const reason = landingAttemptReason(hold, prNumber);
  const report = formatLandingReportText(impact).replace(/^Trunk impact: merge$/m, 'Trunk impact: hold-merge-request');
  return {
    held: { ...impact, action: 'hold-merge-request' }, detail: { hold: { kind: hold, reason }, next },
    text: `${report}\n${reason}\nnext: ${next}`,
  };
}

async function runLanding(
  args: Invocation,
  state: Awaited<ReturnType<typeof autopilotState>>,
  input: Pick<CliLandingInput, 'prNumber' | 'action' | 'mode' | 'impact' | 'riskVerdict' | 'budgetCurrent'>,
  taskId?: string,
) {
  const { root, evidenceDir } = state;
  const { prNumber, impact } = input;
  const { mergeQueue, unattended } = landingFlags(args);
  const evaluatedHead = impact.evaluatedRefs?.head;
  const held = impact.action === 'merge' && input.mode === 'full' && evaluatedHead && Number.isSafeInteger(prNumber) && prNumber > 0
    ? findLandingAttempt(evidenceDir, { prNumber, headSha: evaluatedHead }, (await loadWorkStore(defaultWorkStorePath(evidenceDir))).items, taskId)
    : undefined;
  const outcome = await runCliLanding({
    ...input, claimAttempt: (target) => held ?? claimLandingAttempt(evidenceDir, target),
    mergeQueue, mergeCommit: args.flag('merge-commit'), riskAutoOnly: unattended, repoRoot: root, env: args.env,
    executor: makeGhExecutor(args.env, args.io.workExecutor), dryRun: args.flag('dry-run'),
    readCandidate: async () => {
      const [{ records, legacyRoots }, { items }, headSha, trunk] = await Promise.all([
        loadSharedVerdictLedgerReadOnly(state.ledger, state.legacy),
        loadWorkStore(defaultWorkStorePath(evidenceDir)),
        resolveCommit(root, 'HEAD'),
        trunkSha(root, args.value('trunk')),
      ]);
      if (impact.evaluatedRefs?.head !== headSha || impact.evaluatedRefs.trunk !== trunk) {
        throw new Error('The landing head or trunk changed.');
      }
      if (taskId !== undefined) {
        const task = items.find(({ id }) => id === taskId);
        if (task?.stage !== 'review-passed' || task.pr !== prNumber || task.gate.headSha !== headSha
          || task.gate.exception !== undefined || realpathSync(task.binding.worktreeRoot) !== root) {
          throw new Error('The reviewed task changed.');
        }
      }
      const checkout = scopedInvocation(args, { head: headSha, base: undefined });
      return checkReviewedCandidate({
        repoRoot: root, cacheRoot: resolveCacheRoot(args.env), trunkSha: trunk, env: args.env,
        prNumber, headSha, records, items, holdDir: automationHoldDir(evidenceDir),
      }, async (record) => {
        if (record.exception !== undefined) throw new Error('Policy exceptions require manual landing.');
        const patch = await loadReviewedFeaturePatch(checkout, state, trunk, legacyRoots, record);
        for (const item of items) {
          if (item.pr !== prNumber) continue;
          const rejection = await rejectedLinkedWorkChangeReason({ root, item, records, prRef: String(prNumber), patch });
          if (rejection !== undefined) throw new Error(rejection);
        }
        return patch;
      });
    },
  });
  const result: typeof outcome.result = held !== undefined && outcome.result?.status === 'dry-run'
    ? { status: 'blocked', blocker: held, reason: landingAttemptReason(held, prNumber) } : outcome.result;
  const previewed = result === undefined && outcome.impact.action === 'merge' ? held : undefined;
  const refused = result?.status === 'blocked' && result.blocker !== 'test-budget-receipt' ? result.blocker : undefined;
  return { ...outcome, result, attemptHold: previewed ?? refused };
}

async function land(args: Invocation, legacyDefaultMergeStack = true): Promise<number> {
  const rawAction = required(args.positionals[0], 'PR merge action');
  const action = rawAction === 'check-merge'
    ? 'check'
    : choose(rawAction, ['check', 'merge'], 'PR merge action');
  const stacked = args.flag('stacked');
  const { unattended } = landingFlags(args);
  if (!unattended && !legacyDefaultMergeStack && action === 'merge' && (stacked || args.value('mode') === 'stack')) {
    const prHint = args.value('pr') ?? '<number>';
    throw new Error(`svega pr merge does not support --stacked. ${stackedPreviewAdvice(args, `pr check-merge --pr ${prHint}`)}`);
  }
  const defaultMode = action === 'check' ? 'full' : (legacyDefaultMergeStack ? 'stack' : 'full');
  const mode = stacked ? 'stack' : choose(args.value('mode') ?? defaultMode, ['full', 'stack'], '--mode');
  const prRef = verdictPrKey(required(args.value('pr'), '--pr'));
  const prNumber = action === 'merge' || unattended || prRef.startsWith('#')
    ? integer(prRef, '--pr', 1)
    : /^\d+$/.test(prRef) ? Number(prRef) : Number.NaN;
  const rebasedCount = integer(args.value('rebased') ?? '0', '--rebased');
  const state = await autopilotState(args);
  const { root, ledger, legacy } = state;
  const { records, legacyRoots } = await loadSharedVerdictLedger(ledger, legacy);
  const previous = unattended
    ? candidateVerdict(records, (await loadWorkStore(defaultWorkStorePath(state.evidenceDir))).items,
      prNumber, await resolveCommit(root, args.value('head') ?? 'HEAD'))
    : findVerdict(records, prRef);
  if (previous?.exception !== undefined && !(unattended && action === 'check')) {
    throw new Error('This review carries a policy exception, so svega pr and svega land cannot preview or merge it. '
      + 'Use svega task check-merge <task-id>, then svega task merge <task-id>, for the task that holds the exception.');
  }
  const trunk = await trunkSha(root, args.value('trunk'));
  const { patch, repo: patchRepo, resolved: patchResolved } = await verdictPatchWithPolicy(
    args, state, { trunk, recordedPolicyHash: previous?.policyHash, legacyRoots },
  );
  if (mode !== 'stack' && args.value('base') !== undefined) {
    const mergeBase = (await execGit(root, ['merge-base', trunk, patch.headSha])).trim();
    if (patch.baseSha !== mergeBase) throw new Error('--base must match the merge base of the PR head and trunk');
  }
  const rejectionReason = unattended ? undefined : await rejectedLinkedWorkReason({
    root, evidenceDir: state.evidenceDir, records, prRef, patch,
  });
  const evaluated = await evaluateTrunkImpact({
    worktreeRoot: root, baseRef: patch.baseSha, headRef: patch.headSha, trunkRef: trunk, rebasedCount,
    verdictRecord: previous, gateLoosening: patch.gateLoosening,
    currentHeadSha: patch.headSha, currentPatchId: patch.patchId, currentBaseSha: patch.baseSha,
    currentDeltaFingerprint: patch.deltaFingerprint, currentPolicyHash: patch.policyHash,
    authPolicy: verdictAuthPolicy(args.env), stackMode: mode === 'stack',
  });
  let assessed = rejectionReason !== undefined && evaluated.action === 'merge'
    ? {
      overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [], carriedByPatchId: false,
      action: 'blocked-no-verdict' as const, reasons: [rejectionReason],
    }
    : evaluated;
  let risk: LandingRiskVerdict | undefined;
  let budget: LandingBudget | undefined;
  if (unattended || (mode === 'full' && assessed.action === 'merge' && previous !== undefined)) {
    const repo = patchRepo;
    const resolved = patchResolved;
    if (unattended) {
      risk = await assessPatchRisk({ worktreeRoot: root, ...patch, protectedPaths: resolved.policy.protectedPaths });
      if (previous?.exception !== undefined) risk = manualExceptionRisk(risk);
    }
    if (mode === 'full' && assessed.action === 'merge' && previous !== undefined && resolved.policy.testBudget !== undefined) {
      const auth = verdictAuthPolicy(args.env);
      const signingKey = auth.verifierSigningKey ?? auth.signingKey;
      budget = await assessLandingBudget({
        repoRoot: root,
        cacheRoot: resolveCacheRoot(args.env),
        baseSha: patch.baseSha,
        headSha: patch.headSha,
        trunkSha: trunk,
        ownerId: previous.ownerId,
        verifierId: previous.verifierId,
        ...(signingKey === undefined ? {} : { signingKey }),
        requireSignature: signingKey !== undefined || auth.requireSignedReceipts === true,
        policy: resolved.policy,
        isTrusted: (origin) => isExecutableOriginTrusted(origin, repo, resolved),
        env: args.env,
      });
      if (budget.kind === 'blocked') {
        assessed = { ...assessed, action: 'blocked-no-verdict', reasons: [...assessed.reasons, budget.reason] };
      }
    }
  }
  const { impact, result, attemptHold } = await runLanding(args, state, {
    action, mode, prNumber, impact: assessed, ...(risk === undefined ? {} : { riskVerdict: risk }),
    ...(budget?.kind === 'valid' ? { budgetCurrent: budget.budgetCurrent } : {}),
  });
  const checkTarget = `pr check-merge --pr ${prNumber}`;
  const recovery = landingBudgetRecovery(args, {
    budget, result, mode, prNumber, reviewRef: prRef, target: ['pr', 'check-merge', '--pr', String(prNumber)],
    cwd: root, patch, trunkSha: trunk,
  });
  const attemptNext = attemptHold === undefined ? undefined
    : attemptHoldNext(attemptHold, `svega pr watch-post-merge ${prNumber}`, landingCheckCommand(args, checkTarget, trunk));
  const next = attemptNext ?? (unattended && (impact.action !== 'merge' || result?.status === 'blocked')
    ? landingRecovery(args, { prNumber, target: checkTarget, trunkSha: trunk, mode, risk }) : recovery?.next);
  const details = { ...(risk === undefined ? {} : { risk }), ...(next === undefined ? {} : { next }), ...recovery };
  const advice = next === undefined ? '' : `\nnext: ${next}`;
  if (result === undefined) {
    if (attemptHold !== undefined && attemptNext !== undefined) {
      const { held, detail, text } = attemptHoldPreview(impact, attemptHold, prNumber, attemptNext);
      args.print({ ...held, ...detail, ...(risk === undefined ? {} : { risk }) }, text);
      return 1;
    }
    if (mode === 'full' && impact.action === 'merge') {
      const preview = await previewMergeWithRequiredCi(root, prNumber, impact, args.env, args.io.workExecutor);
      if (preview.hold !== undefined) {
        const report = formatLandingReportText(impact).replace(/^Trunk impact: merge$/m, 'Trunk impact: hold-required-ci');
        const retry = `${mergeHoldMessage(preview.hold)}; then run ${landingCheckCommand(args, checkTarget, trunk)}`;
        args.print({ ...preview.impact, hold: preview.hold, ...(unattended ? { risk, next: retry } : {}) },
          `${report}\nRequired CI: ${mergeHoldMessage(preview.hold)}${unattended ? `\nnext: ${retry}` : ''}`);
        return 1;
      }
    }
    const text = mode === 'stack' && impact.action === 'merge'
      ? `Review valid for dependent PR.\n${formatLandingReportText(impact)}`
      : formatLandingReportText(impact);
    args.print({ ...impact, ...details }, text + advice);
    return impact.action === 'merge' ? 0 : 1;
  }
  const shown = landingResultForDisplay(args, result, recovery);
  args.print({ impact, result: shown, ...details }, formatLandingReportText(impact, shown) + advice);
  return result.status === 'verified' || result.status === 'merged' || result.status === 'queued' || result.status === 'pending-auto-merge' ? 0 : 1;
}

async function watchPostMerge(args: Invocation): Promise<number> {
  const recheckFeatures = args.flag('recheck-features');
  const recordHolds = args.flag('record-holds');
  if (recheckFeatures && args.positionals.length !== 2) throw new Error('--recheck-features does not accept extra operands');
  if (recordHolds && (!recheckFeatures || args.positionals.length !== 2)) {
    throw new Error('--record-holds requires pr watch-post-merge <pr> --recheck-features');
  }
  const prNumber = integer(required(args.positionals[1], 'PR number'), 'PR number', 1);
  const expectedChecks = args.list('expected-check');
  const releaseChecks = args.list('release-check');
  const overlap = releaseChecks.filter((name) => expectedChecks.includes(name));
  if (overlap.length > 0) throw new Error(`--release-check must not repeat --expected-check: ${[...new Set(overlap)].join(', ')}`);
  const cwd = await repoRoot(args.cwd);
  const executor = makeGhExecutor(args.env, args.io.workExecutor);
  const gh = async (...ghArgs: string[]) => (await executor('gh', ghArgs, { cwd })).stdout;
  const landing = await readLanding(gh, prNumber);
  const record = async (assessment?: { readonly ci: LandedChecks; readonly release: LandedChecks; readonly features: LandedRecheck }) => {
    if (!recordHolds) return undefined;
    try {
      return await recordLandedHolds(
        automationHoldDir((await autopilotState(args)).evidenceDir), landedIncidents(prNumber, landing, assessment),
      );
    } catch {
      return { holds: [], holdErrors: ['Holds could not be recorded.'] };
    }
  };
  const printWithHolds = <T extends object>(
    result: T, summary: string, stored: Awaited<ReturnType<typeof recordLandedHolds>> | undefined, healthy?: boolean,
  ): boolean => {
    const output = stored === undefined ? result : {
      ...result, holds: stored.holds, holdErrors: stored.holdErrors,
      ...(stored.holdErrors.length === 0 ? {} : { error: stored.holdErrors.join(' ') }),
      ...(healthy === undefined ? {} : { healthy: healthy && stored.holdErrors.length === 0 }),
    };
    const holdText = stored === undefined ? ''
      : ` Holds: ${stored.holds.map(({ id }) => id).join(', ') || 'none'}.${stored.holdErrors.length > 0 ? ` ${stored.holdErrors.join(' ')}` : ''}`;
    args.print(output, `${summary}${holdText}`);
    return stored !== undefined && stored.holdErrors.length > 0;
  };
  if (landing.kind === 'open') {
    const summary = `PR #${prNumber} is not merged yet (state: ${landing.state}).`;
    const stored = await record();
    const recordingFailed = printWithHolds({ prNumber, status: 'pending', summary }, summary, stored, false);
    return recordingFailed ? 1 : 2;
  }
  if (landing.kind === 'unknown' || landing.branch === undefined) {
    const summary = `PR #${prNumber} landing state could not be verified.`;
    const stored = await record();
    const recordingFailed = printWithHolds({ prNumber, status: 'pending', summary }, summary, stored, false);
    return recordingFailed ? 1 : 2;
  }
  const { mergeCommitSha, branch } = landing;
  const { checks, problems } = await readCheckRuns(gh, mergeCommitSha);
  if (recheckFeatures) {
    const sourceRoot = await repoRoot(cwd);
    const cacheRoot = join(resolveCacheRoot(args.env), 'landed-recheck');
    await assertOutsideWorktree(sourceRoot, cacheRoot);
    let changedConfiguration = false;
    const features = await recheckLandedFeatures({
      repoRoot: sourceRoot, cacheRoot, mergeCommitSha, changedFileCount: landing.changedFiles,
      loadPolicy: async (tree): Promise<LandedPolicy> => {
        const repo = await repository(args, tree, sourceRoot, sourceRoot);
        if (repo.trust.status === 'changed') {
          changedConfiguration = true;
          throw new Error('Repository configuration changed since it was approved.');
        }
        const snapshot = await resolvePolicy(args, repo, undefined, undefined, { landedSourceRoot: sourceRoot });
        return toLandedPolicy({
          sourceRoot, tree: repo.root, entries: snapshot.entries, policy: snapshot.policy,
          isTrusted: (origin) => isExecutableOriginTrusted(origin, repo, snapshot, sourceRoot, repo.root),
          merge: mergeResolvedPolicy,
        });
      },
    });
    const changedFeatures: LandedRecheck = {
      status: 'not-proven', reasons: ['Repository configuration changed since it was approved.'],
      selected: [], regressed: [], unproven: [], unscoped: true,
    };
    const assessed = assessLandedResult({
      mergeCommitSha, prNumber, branch, checks: problems.length === 0 ? checks : [],
      ...(expectedChecks.length > 0 ? { expectedChecks } : {}),
      ...(releaseChecks.length > 0 ? { releaseChecks } : {}),
    }, problems, changedConfiguration ? changedFeatures : features);
    const landedVerdict = await verifyRevertCommand(gh, prNumber, mergeCommitSha, assessed.verdict);
    const result = {
      prNumber, mergeCommitSha, branch, verdict: landedVerdict, ci: assessed.ci, release: assessed.release,
      features: changedConfiguration ? changedFeatures : features, healthy: assessed.healthy && !changedConfiguration,
      problems: changedConfiguration ? ['Repository configuration changed since it was approved.', ...assessed.problems] : assessed.problems,
    };
    const stored = await record({ ci: assessed.ci, release: assessed.release, features: result.features });
    const recordingFailed = printWithHolds(result, landedSummaryText(result, stored !== undefined), stored, result.healthy);
    return recordingFailed ? 1 : changedConfiguration ? 1 : assessed.exitCode;
  }
  const verdict = evaluatePostMergeWatch({
    mergeCommitSha, prNumber, branch, checks: problems.length === 0 ? checks : [],
    ...(expectedChecks.length > 0 ? { expectedChecks } : {}),
    ...(releaseChecks.length > 0 ? { releaseChecks } : {}),
  });
  const reportedVerdict = problems.length === 0 ? await verifyRevertCommand(gh, prNumber, mergeCommitSha, verdict) : {
    ...verdict,
    status: 'pending' as const,
    summary: `PR #${prNumber} on ${branch}: check lookup incomplete; verify GitHub access and check again.`,
  };
  const revert = reportedVerdict.revertCommand === undefined ? '' : `\nRevert: ${reportedVerdict.revertCommand.join(' ')}`;
  args.print({ prNumber, mergeCommitSha, branch, verdict: reportedVerdict }, `${reportedVerdict.summary}${revert}`);
  return reportedVerdict.status === 'healthy' ? 0 : reportedVerdict.status === 'pending' ? 2 : 1;
}

function exportRuleset(args: Invocation): number {
  const branches = args.list('branch');
  const approvals = args.value('required-approvals');
  const config = exportGithubRulesetConfig({
    name: required(args.value('name') ?? 'vega-protected-main', '--name'),
    branches: branches.length > 0 ? branches : ['~DEFAULT_BRANCH'],
    requiredStatusChecks: args.list('required-check'),
    requiredApprovals: approvals === undefined ? 1 : integer(approvals, '--required-approvals'),
  });
  args.print(config, JSON.stringify(config, null, 2));
  return 0;
}

async function holdDirectory(args: Invocation): Promise<string> {
  if (args.positionals.length !== 1) throw new Error(`Unexpected argument: ${args.positionals.slice(1).join(' ')}`);
  return automationHoldDir((await autopilotState(args)).evidenceDir);
}

async function listHolds(args: Invocation): Promise<number> {
  const holds = await listAutomationHolds(await holdDirectory(args));
  const text = holds.length === 0
    ? 'No active automation holds.'
    : holds.map(({ id, featureId, reason, revision }) => `${id} ${featureId} ${reason} ${revision}`).join('\n');
  args.print({ holds }, text);
  return 0;
}

async function singleOrigin(root: string): Promise<string> {
  try {
    const output = await execGit(root, ['config', '--get-all', 'remote.origin.url']);
    const remotes = output.split(/\r?\n/u);
    if (remotes[remotes.length - 1] === '') remotes.pop();
    if (remotes.length !== 1 || remotes[0] === undefined || remotes[0].length === 0) throw new Error();
    return remotes[0];
  } catch {
    throw new Error('Unable to verify repository origin');
  }
}

async function resolveHold(args: Invocation): Promise<number> {
  const { id, operator, reason, recheckRef } = parseHoldResolution(args.optionTokens);
  const state = await autopilotState(args);
  const dir = automationHoldDir(state.evidenceDir);
  const initialHolds = await listAutomationHolds(dir);
  if (!initialHolds.some((hold) => hold.id === id)) throw new Error('No active automation hold with that ID');
  const origin = await singleOrigin(state.root);
  const executor = makeGhExecutor(args.env, args.io.workExecutor);
  await assertHoldOperator(origin, operator, async (...argv: string[]) =>
    (await executor('gh', argv, { cwd: state.root })).stdout);
  const currentHolds = await listAutomationHolds(dir);
  const currentOrigin = await singleOrigin(state.root);
  if (JSON.stringify(currentHolds) !== JSON.stringify(initialHolds) || currentOrigin !== origin) {
    throw new Error('Automation hold state changed during operator verification');
  }
  await resolveAutomationHold(dir, id, operator, JSON.stringify({ reason, recheckRef }));
  args.print({ resolved: { id, operator } }, `Resolved automation hold ${id} by ${operator}.`);
  return 0;
}

async function verifyFeatures(args: Invocation): Promise<number> {
  const options = parseFeatureArguments(args.optionTokens);
  if (options.action !== 'verify-features') throw new Error('Expected verify-features action');
  try {
    const state = await autopilotState(args);
    const [{ records, legacyRoots }, workStore] = await Promise.all([
      loadSharedVerdictLedgerReadOnly(state.ledger, state.legacy),
      loadWorkStore(defaultWorkStorePath(state.evidenceDir)),
    ]);
    const headSha = await resolveCommit(state.root, args.value('head') ?? 'HEAD');
    const resolvedTrunkSha = await trunkSha(state.root, args.value('trunk'));
    const result = await issueReviewedCandidate({
      repoRoot: state.root, cacheRoot: resolveCacheRoot(args.env), trunkSha: resolvedTrunkSha, env: args.env,
      prNumber: options.prNumber, caller: options.caller, headSha, records, items: workStore.items,
      holdDir: automationHoldDir(state.evidenceDir),
    }, (record) => loadReviewedFeaturePatch(args, state, resolvedTrunkSha, legacyRoots, record));
    const report = { pr: options.prNumber, head: headSha, trunk: resolvedTrunkSha,
      candidateTree: result.candidateTreeSha, valid: result.valid, receiptPath: result.receiptPath ?? null, reasons: result.reasons };
    args.print(report, `PR #${options.prNumber} candidate tree ${result.candidateTreeSha || 'unavailable'}: ${result.valid ? 'valid' : 'invalid'}`);
    return result.valid ? 0 : 1;
  } catch {
    args.print(
      { pr: options.prNumber, head: null, trunk: null, candidateTree: null, valid: false,
        receiptPath: null, reasons: ['Feature verification could not be completed.'] },
      `PR #${options.prNumber} candidate tree unavailable: invalid`,
    );
    return 1;
  }
}

async function loadReviewedFeaturePatch(
  args: Invocation,
  state: Awaited<ReturnType<typeof autopilotState>>,
  trunk: string,
  legacyRoots: readonly string[],
  record: VerdictRecord,
): Promise<FeaturePatch & { readonly protectedPaths: PolicyResolution['policy']['protectedPaths'] }> {
  const repo = await repository(args, state.root, undefined, undefined, { root: state.root, roots: state.roots });
  const snapshot = await resolvePolicy(args, repo, undefined, undefined, 'feature');
  const patch = await verdictPatch(args, state, { trunk, recordedPolicyHash: record.policyHash, legacyRoots, repo, snapshot });
  return {
    ...patch, authPolicy: verdictAuthPolicy(args.env), featureMap: snapshot.policy.verify?.featureMap ?? [],
    drivers: snapshot.policy.verify?.drivers ?? [],
    isTrusted: (origin) => isExecutableOriginTrusted(origin, repo, snapshot),
    protectedPaths: snapshot.policy.protectedPaths,
    ...(snapshot.policy.testBudget === undefined ? {} : {
      budgetPolicy: {
        policyPreset: snapshot.policy.policyPreset,
        testBudget: snapshot.policy.testBudget,
        tests: snapshot.policy.tests,
      },
    }),
  };
}

async function checkFeatures(args: Invocation): Promise<number> {
  const options = parseFeatureArguments(args.optionTokens);
  if (options.action !== 'check-features') throw new Error('Expected check-features action');
  let headSha: string | null = null;
  let resolvedTrunkSha: string | null = null;
  try {
    const state = await autopilotState(args);
    const [{ records, legacyRoots }, workStore] = await Promise.all([
      loadSharedVerdictLedgerReadOnly(state.ledger, state.legacy),
      loadWorkStore(defaultWorkStorePath(state.evidenceDir)),
    ]);
    headSha = await resolveCommit(state.root, args.value('head') ?? 'HEAD');
    const trunk = await trunkSha(state.root, args.value('trunk'));
    resolvedTrunkSha = trunk;
    const result = await checkReviewedCandidate({
      repoRoot: state.root, cacheRoot: resolveCacheRoot(args.env), trunkSha: resolvedTrunkSha, env: args.env,
      prNumber: options.prNumber, headSha, records, items: workStore.items,
      holdDir: automationHoldDir(state.evidenceDir),
    }, (record) => loadReviewedFeaturePatch(args, state, trunk, legacyRoots, record));
    const report = { pr: options.prNumber, head: headSha, trunk: resolvedTrunkSha,
      candidateTree: result.candidateTreeSha, mode: options.mode, valid: result.valid, eligible: result.eligible,
      reasons: result.reasons, risk: result.risk };
    args.print(report, `PR #${options.prNumber} candidate tree ${result.candidateTreeSha || 'unavailable'}: ${result.eligible ? 'eligible' : 'ineligible'} (${result.risk.tier})`);
    return options.mode === 'shadow' || result.eligible ? 0 : 1;
  } catch (error) {
    const reason = error instanceof Error && error.message === 'No unambiguous current review candidate exists.'
      ? error.message : 'Feature eligibility could not be determined because review or verification evidence is unavailable.';
    args.print({ pr: options.prNumber, head: headSha, trunk: resolvedTrunkSha, candidateTree: null,
      mode: options.mode, valid: false, eligible: false, reasons: [reason], risk: null },
    `PR #${options.prNumber} candidate tree unavailable: ineligible`);
    return 1;
  }
}

async function candidateBudgetAction(args: Invocation, mode: 'issue' | 'check'): Promise<number> {
  const prNumber = integer(required(args.value('pr'), '--pr'), '--pr', 1);
  const state = await autopilotState(args);
  const { root, ledger, legacy } = state;
  const [trunk, { records, legacyRoots }] = await Promise.all([
    trunkSha(root, args.value('trunk')),
    loadSharedVerdictLedgerReadOnly(ledger, legacy),
  ]);
  const record = findVerdict(records, String(prNumber));
  if (record === undefined) {
    const reason = `No passing review recorded for PR #${prNumber}.`;
    args.print({ pr: prNumber, valid: false, reasons: [reason] }, reason);
    return 1;
  }
  const caller = args.value('by');
  if (caller !== undefined && caller.trim().toLowerCase() !== record.verifierId.trim().toLowerCase()) {
    const reason = `Reviewer "${caller}" does not match recorded verifier "${record.verifierId}".`;
    args.print({ pr: prNumber, valid: false, reasons: [reason] }, reason);
    return 1;
  }
  const repo = await repository(args, root, undefined, undefined, { root, roots: state.roots });
  const snapshot = await resolvePolicy(args, repo);
  const patch = await verdictPatch(args, state, { trunk, recordedPolicyHash: record.policyHash, legacyRoots, repo, snapshot });
  const auth = verdictAuthPolicy(args.env);
  const impact = await evaluateTrunkImpact({
    worktreeRoot: root,
    baseRef: patch.baseSha,
    headRef: patch.headSha,
    trunkRef: trunk,
    rebasedCount: integer(args.value('rebased') ?? '0', '--rebased'),
    verdictRecord: record,
    gateLoosening: patch.gateLoosening,
    currentHeadSha: patch.headSha,
    currentPatchId: patch.patchId,
    currentBaseSha: patch.baseSha,
    currentDeltaFingerprint: patch.deltaFingerprint,
    currentPolicyHash: patch.policyHash,
    authPolicy: auth,
  });
  if (impact.action !== 'merge') {
    args.print(
      { pr: prNumber, head: patch.headSha, trunk, valid: false, reasons: impact.reasons },
      `PR #${prNumber} cannot evaluate candidate test-budget (${impact.action}): ${impact.reasons.join(' ')}`,
    );
    return 1;
  }
  const signingKey = auth.verifierSigningKey ?? auth.signingKey;
  const budgetInput = {
    repoRoot: root,
    cacheRoot: resolveCacheRoot(args.env),
    baseSha: patch.baseSha,
    headSha: patch.headSha,
    trunkSha: trunk,
    ownerId: record.ownerId,
    verifierId: record.verifierId,
    ...(signingKey === undefined ? {} : { signingKey }),
    requireSignature: signingKey !== undefined || auth.requireSignedReceipts === true,
    policy: snapshot.policy,
    isTrusted: (origin: PackOrigin) => isExecutableOriginTrusted(origin, repo, snapshot),
    env: args.env,
  };
  const outcome = mode === 'issue'
    ? await issueCandidateTestBudget(budgetInput)
    : await checkCandidateTestBudget(budgetInput);
  const report = {
    pr: prNumber,
    head: patch.headSha,
    trunk,
    candidateTree: outcome.candidateTreeSha || null,
    policyDigest: outcome.policyDigest,
    valid: outcome.valid,
    receiptPath: outcome.receiptPath ?? null,
    receiptDigest: outcome.receipt?.receiptDigest ?? null,
    baselineCacheHits: outcome.baselineCacheHits,
    reasons: outcome.reasons,
  };
  args.print(
    report,
    `PR #${prNumber} candidate test-budget ${outcome.candidateTreeSha || 'unavailable'}: ${outcome.valid ? 'valid' : `invalid (${outcome.reasons.join('; ')})`}`,
  );
  return outcome.valid ? 0 : 1;
}

async function prCommand(args: Invocation, invokedAs: 'pr' | 'verdict' | 'land'): Promise<number> {
  if (invokedAs === 'verdict') return verdict(args);
  if (invokedAs === 'land') return land(args, true);
  const action = args.positionals[0] ?? 'list-reviews';
  if (action === 'check-features') return checkFeatures(args);
  if (action === 'verify-features') return verifyFeatures(args);
  if (action === 'verify-budget') return candidateBudgetAction(args, 'issue');
  if (action === 'check-budget') return candidateBudgetAction(args, 'check');
  if (action === 'check-merge' || action === 'merge') {
    return land(args, false);
  }
  if (action === 'export-ruleset') return exportRuleset(args);
  if (action === 'watch-post-merge') return watchPostMerge(args);
  if (action === 'list-holds') return listHolds(args);
  if (action === 'resolve-hold') return resolveHold(args);
  return verdict(args);
}

const fleetStages = ['triage', 'repro', 'build', 'verify', 'land', 'merged', 'stopped', 'failed'] as const;
const stopReasons = [
  'cannot-reproduce', 'expected-behavior', 'high-risk', 'user-requested-stop', 'retry-limit-reached',
  'not-reproduced', 'operator-hold', 'max-retries',
] as const;

function timestamp(value: string, label: string): number {
  const date = Date.parse(value);
  if (!Number.isFinite(date)) throw new Error(`${label} must be a timestamp`);
  return date;
}

async function readFleetObservations(args: Invocation): Promise<Readonly<Record<string, SideEffectObservation>>> {
  const file = args.value('observations');
  if (file === undefined) return {};
  const data: unknown = JSON.parse(await readFile(resolve(args.cwd, file), 'utf8'));
  if (!isRecord(data)) throw new Error('Fleet observations must be an object keyed by fleet item ID');
  return Object.fromEntries(Object.entries(data).map(([id, value]): [string, SideEffectObservation] => {
    if (!isRecord(value)) throw new Error(`Invalid observation for ${id}`);
    const { pushedSha, trailAt, ciState, waitingOnHuman, error } = value;
    if ((pushedSha !== undefined && (typeof pushedSha !== 'string' || !pushedSha.trim()))
      || (trailAt !== undefined && (typeof trailAt !== 'string' || !Number.isFinite(Date.parse(trailAt))))
      || (ciState !== undefined && ciState !== 'pending' && ciState !== 'pass' && ciState !== 'fail')
      || (waitingOnHuman !== undefined && typeof waitingOnHuman !== 'boolean')
      || (error !== undefined && typeof error !== 'string')) throw new Error(`Invalid observation for ${id}`);
    return [id, {
      ...(pushedSha === undefined ? {} : { pushedSha }),
      ...(trailAt === undefined ? {} : { trailAt }),
      ...(ciState === undefined ? {} : { ciState }),
      ...(waitingOnHuman === undefined ? {} : { waitingOnHuman }),
      ...(error === undefined ? {} : { error }),
    }];
  }));
}

function editFleetItem(store: FleetStore, action: 'add' | 'update', args: Invocation): FleetStore {
  const id = required(args.value('id'), '--id');
  const previous = store.items.find((item) => item.id === id);
  const selectedStage = args.value('stage') ?? previous?.stage ?? 'triage';
  const stage = choose(selectedStage, fleetStages, '--stage');
  const pr = args.value('pr');
  const prFields = pr === undefined ? {} : { prNumber: integer(pr, '--pr', 1) };
  const stop = args.value('stop-reason');
  const stopFields = stop === undefined ? {} : { stopReason: choose(stop, stopReasons, '--stop-reason') };
  const now = new Date().toISOString();
  const mergeFields = stage === 'merged' ? { mergedAt: previous?.mergedAt ?? now } : {};
  const owner = args.value('owner');
  const model = args.value('model');
  const modelField = model === undefined ? {} : { ownerModel: required(model, '--model') };
  if (action === 'add') {
    if (previous !== undefined) throw new Error(`Fleet item already exists: ${id}`);
    if (stage === 'merged') throw new Error('Cannot add a new fleet item directly in the merged stage');
    return upsertFleetItem(store, {
      id, title: required(args.value('title'), '--title'), branch: required(args.value('branch'), '--branch'),
      ownerId: required(owner, '--owner'), stage, startedAt: now, attempts: 1, rebasedCount: 0,
      stuckAfterMs: amount(args.value('stuck-after-ms') ?? '900000', '--stuck-after-ms'),
      ...modelField, ...prFields, ...stopFields, ...mergeFields,
    });
  }
  const repro = args.value('repro');
  const pushed = args.value('pushed-sha');
  const trail = args.value('trail-at');
  if (trail !== undefined) timestamp(trail, '--trail-at');
  const attempts = args.value('attempts');
  const rebased = args.value('rebased');
  const cost = args.value('cost');
  const duration = args.value('duration-ms');
  return transitionFleetStage(store, id, {
    stage, ...prFields, ...stopFields, ...mergeFields, ...modelField, nonBugWork: args.flag('non-bug'),
    ...(owner === undefined ? {} : { ownerId: required(owner, '--owner') }),
    ...(repro === undefined ? {} : { reproEvidence: required(repro, '--repro') }),
    ...(pushed === undefined ? {} : { lastPushedSha: required(pushed, '--pushed-sha') }),
    ...(trail === undefined ? {} : { lastTrailAt: trail }),
    ...(attempts === undefined ? {} : { attempts: integer(attempts, '--attempts') }),
    ...(rebased === undefined ? {} : { rebasedCount: integer(rebased, '--rebased') }),
    ...(cost === undefined ? {} : { estimatedCostUsd: amount(cost, '--cost') }),
    ...(duration === undefined ? {} : { durationMs: amount(duration, '--duration-ms') }),
    ...(args.flag('reverted') ? { reverted: true } : {}),
  });
}

async function withFleetStore<T>(
  { root, repoCommonDir, evidenceDir, legacy }: Awaited<ReturnType<typeof autopilotState>>,
  mutates: boolean,
  operation: (path: string, store: FleetStore) => Promise<T>,
): Promise<T> {
  const path = defaultFleetStorePath({ evidenceDir });
  const lockName = 'cli-fleet';
  await assertOutsideWorktree(root, path, `${path}.lock`, join(evidenceDir, `${lockName}.lock`));
  const snapshots = (await Promise.all(legacy.map(({ fleet, root }) => loadFleetStore(fleet, root))))
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
  const byId = new Map(snapshots.flatMap(({ items }) => items.map((item) => [item.id, item] as const)));
  const missing = (store: FleetStore) => {
    const existing = new Set(store.items.map(({ id }) => id));
    return [...byId].filter(([id]) => !existing.has(id)).map(([, item]) => item);
  };
  if (!mutates) {
    const store = await loadFleetStore(path, repoCommonDir);
    if (missing(store).length === 0) return operation(path, store);
  }
  const lock = await acquireLock(evidenceDir, lockName);
  try {
    const store = await loadFleetStore(path, repoCommonDir);
    const additions = missing(store);
    if (additions.length === 0) return await operation(path, store);
    const shared = { ...store, updatedAt: new Date().toISOString(), items: [...store.items, ...additions] };
    await saveFleetStore(path, shared);
    return await operation(path, shared);
  } finally {
    await releaseLock(lock);
  }
}

async function fleet(args: Invocation): Promise<number> {
  const rawAction = args.positionals[0] ?? 'list';
  const action = rawAction === 'refresh' || rawAction === 'audit'
    ? 'audit'
    : choose(rawAction, ['list', 'add', 'update', 'refresh', 'metrics', 'summary'], 'Parallel-tasks action');
  const state = await autopilotState(args);
  const mutates = action === 'add' || action === 'update' || action === 'audit';
  return withFleetStore(state, mutates, async (path, store) => {
    if (action === 'list') {
      args.print(store.items, store.items.map(({ id, stage, title, ownerId }) => `${id} ${stage} — ${title} (${ownerId})`).join('\n') || 'Fleet is empty.');
      return 0;
    }
    if (action === 'add' || action === 'update') {
      const next = editFleetItem(store, action, args);
      if (next !== store) await saveFleetStore(path, next);
      args.print(next.items.find(({ id }) => id === args.value('id')));
      return 0;
    }
    if (action === 'audit') {
      const observations = await readFleetObservations(args);
      const now = args.value('now');
      const nowMs = now === undefined ? Date.now() : timestamp(now, '--now');
      const audit = auditFleetLiveness({ store, observations, nowMs });
      const next = applyFleetObservations(store, observations, nowMs, audit.stateHash);
      if (next !== store) await saveFleetStore(path, next);
      const text = audit.items.map(({ id, health, reason }) => `${id} ${health} — ${reason}`).join('\n');
      args.print(audit, audit.changedSinceLastTick ? text || 'Fleet is empty.' : 'No liveness changes.');
      return 0;
    }
    const { records: verdicts } = await loadSharedVerdictLedger(state.ledger, state.legacy);
    const metrics = computeFleetMetrics(store.items, verdicts);
    if (action === 'metrics') {
      args.print(metrics);
      return 0;
    }
    const audit = auditFleetLiveness({ store, observations: await readFleetObservations(args), nowMs: Date.now() });
    const markdown = formatParallelTasksSummaryMarkdown({ store, audit, metrics, verdicts });
    args.print({ audit, metrics, markdown }, markdown);
    return 0;
  });
}

async function workState(args: Invocation) {
  let root: string;
  try {
    root = await repoRoot(args.cwd);
  } catch {
    throw new Error('Run svega task inside a Git repository.');
  }
  const state = await autopilotState(args, args.cwd, root, (evidenceDir) => [
    dirname(evidenceDir),
    defaultWorkStorePath(evidenceDir),
    join(evidenceDir, 'work.lock'),
  ]);
  const storePath = defaultWorkStorePath(state.evidenceDir);
  const cacheRoot = resolveCacheRoot(args.env);
  const repoCacheRoot = dirname(state.evidenceDir);
  return { ...state, storePath, cacheRoot, repoCacheRoot };
}

async function defaultWorkOwner(root: string, env: NodeJS.ProcessEnv): Promise<string> {
  const fromEnv = env.SVEGA_OWNER_ID?.trim();
  if (fromEnv) return fromEnv;
  const fromGit = (await execGit(root, ['config', 'user.email']).catch(() => '')).trim();
  if (fromGit) return fromGit;
  try {
    const name = userInfo().username.trim();
    if (name) return name;
  } catch {
  }
  return env.USER?.trim() || env.USERNAME?.trim() || 'operator';
}

async function resolveWorkBase(root: string, explicitRef?: string): Promise<{ readonly baseRef: string; readonly baseSha: string }> {
  if (explicitRef !== undefined) {
    return { baseRef: explicitRef, baseSha: await resolveCommit(root, explicitRef) };
  }
  const found = await resolveFirstExistingCommitRef(root, defaultTrunkCandidates);
  if (found !== undefined) return { baseRef: found.ref, baseSha: found.sha };
  throw new Error('Could not resolve trunk. Specify an explicit --base ref.');
}

function findWorkItemOrThrow(store: WorkStore, id: string): WorkItem {
  const found = resolveWorkItem(store, id);
  if (found !== undefined) return found;
  const openIds = store.items.filter(isOpenWorkItem).map(({ id: openId }) => formatTaskDisplayId(openId));
  const suffix = openIds.length > 0 ? ` Open tasks: ${openIds.join(', ')}.` : '';
  throw new Error(`No task ${id}.${suffix}`);
}

async function computeWorktreePolicyHash(
  args: Invocation,
  worktreeRoot: string,
  repoCommonDir: string,
  knownRoots?: readonly string[],
): Promise<string> {
  const wtRepo = await repository(
    args,
    worktreeRoot,
    undefined,
    undefined,
    knownRoots === undefined ? undefined : { root: worktreeRoot, roots: knownRoots },
  );
  const { policy, entries } = await resolvePolicy(args, wtRepo);
  const checkoutPolicy = entries.some(({ packDir }) => packDir === worktreeRoot);
  const hashAt = (packDir: string) => computeConfigHash(packDir === worktreeRoot
    ? policy
    : mergeResolvedPolicy(entries.map((entry) => entry.packDir === worktreeRoot ? { ...entry, packDir } : entry), policy.policyPreset));
  return hashAt(checkoutPolicy ? join(repoCommonDir, '.svega-worktree') : worktreeRoot);
}

class GuardRefusalError extends Error {}

async function withDetachedWorktree<T>(
  repoRoot: string,
  repoCacheRoot: string,
  globalCacheRoot: string,
  label: string,
  commitSha: string,
  use: (detachedPath: string) => Promise<T>,
): Promise<T> {
  const canonicalGlobalCache = await prospectivePath(resolve(globalCacheRoot));
  const canonicalCache = await prospectivePath(resolve(repoCacheRoot));
  const worktreesDir = await prospectivePath(join(canonicalCache, 'worktrees'));
  const detachedPath = await prospectivePath(join(worktreesDir, label));
  if (
    !isInside(canonicalGlobalCache, canonicalCache)
    || !isInside(canonicalCache, worktreesDir)
    || !isInside(canonicalCache, detachedPath)
    || !isInside(canonicalGlobalCache, detachedPath)
  ) {
    throw new GuardRefusalError('Isolated worktree path resolved outside the cache root.');
  }
  try {
    await assertOutsideWorktree(repoRoot, worktreesDir, detachedPath);
  } catch (error) {
    throw new GuardRefusalError(error instanceof Error ? error.message : String(error));
  }
  await ensureDir(worktreesDir);
  const realWorktreesDir = realpathSync(worktreesDir);
  if (!isInside(canonicalCache, realWorktreesDir) || !isInside(canonicalGlobalCache, realWorktreesDir)) {
    throw new GuardRefusalError('Isolated worktree path resolved outside the cache root.');
  }
  if (!await tryAddLinkedWorktreeInProcess(repoRoot, detachedPath, null, commitSha)) {
    await execGit(repoRoot, [
      '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false',
      'worktree', 'add', '--detach', '--', detachedPath, commitSha,
    ]);
  }
  try {
    return await use(detachedPath);
  } finally {
    if (!await tryRemoveLinkedWorktreeInProcess(repoRoot, detachedPath, { force: true })) {
      await execGit(repoRoot, ['worktree', 'remove', '--force', '--', detachedPath]).catch(() => undefined);
    }
    await rm(detachedPath, { recursive: true, force: true });
  }
}

async function resolveExternalWorkBinding(
  repoRoot: string,
  cwd: string,
  requestedWorktree: string,
  requestedBranch: string | undefined,
  baseRef: string,
  baseSha: string,
): Promise<WorkBinding> {
  const worktreePath = realpathSync(resolve(cwd, requestedWorktree));
  const worktreeRoot = realpathSync(await gitWorktreeRoot(worktreePath));
  if (worktreeRoot !== worktreePath) {
    throw new Error(`Worktree must be a Git worktree root: ${requestedWorktree}`);
  }
  const [repoCommon, wtCommon, symbolic] = await Promise.all([
    gitCommonDir(repoRoot),
    gitCommonDir(worktreePath),
    tryResolveSymbolicRef(worktreePath, 'HEAD').then((sym) =>
      sym === null ? '' : typeof sym === 'string' ? sym : execGit(worktreePath, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => '')),
  ]);
  if (!await isSameDirectory(repoCommon, wtCommon)) {
    throw new Error(`Worktree belongs to a different repository: ${requestedWorktree}`);
  }
  const ref = symbolic.trimEnd();
  if (!ref.startsWith('refs/heads/')) {
    throw new Error('Worktree must be checked out on a branch.');
  }
  const branch = ref.slice('refs/heads/'.length);
  if (requestedBranch !== undefined && requestedBranch !== branch) {
    throw new Error(`Worktree branch (${branch}) does not match --branch (${requestedBranch}).`);
  }
  const fastHeadSha = await tryResolveLooseCommit(worktreePath, 'HEAD');
  const fastAnc = typeof fastHeadSha === 'string'
    ? await tryIsLooseCommitAncestor(worktreePath, baseSha, fastHeadSha)
    : undefined;
  if (fastAnc === false) {
    throw new Error(`Base ${baseRef} (${baseSha.slice(0, 7)}) is not an ancestor of HEAD in ${worktreePath}.`);
  }
  if (fastAnc !== true) {
    try {
      await execGit(worktreePath, ['merge-base', '--is-ancestor', baseSha, 'HEAD']);
    } catch {
      throw new Error(`Base ${baseRef} (${baseSha.slice(0, 7)}) is not an ancestor of HEAD in ${worktreePath}.`);
    }
  }
  return { ownership: 'external', worktreeRoot: worktreePath, branch, baseRef, baseSha };
}

function makeGhExecutor(env: NodeJS.ProcessEnv, workExecutor: WorkExecutor = defaultWorkExecutor) {
  return async (command: string, cmdArgs: readonly string[], options: { readonly cwd: string }) => {
    const result = await workExecutor(command, cmdArgs, { cwd: options.cwd, env, timeoutMs: 30_000 });
    if (result.timedOut || result.exitCode !== 0) {
      const detail = result.stderr.toString('utf8').trim() || `${command} exited ${result.exitCode ?? 'unknown'}`;
      throw new Error(detail);
    }
    return { stdout: result.stdout.toString('utf8') };
  };
}

function readWorkPrRequiredCi(
  repoRoot: string,
  prNumber: number,
  headSha: string,
  trunkSha: string,
  env: NodeJS.ProcessEnv,
  workExecutor?: WorkExecutor,
) {
  return readPrRequiredCi({ repoRoot, prNumber, headSha, trunkSha, executor: makeGhExecutor(env, workExecutor) });
}

type LandingPreview = Awaited<ReturnType<typeof evaluateTrunkImpact>>;
type HeldLandingPreview = Omit<LandingPreview, 'action'> & { readonly action: 'hold-required-ci' };

async function previewMergeWithRequiredCi(
  repoRoot: string,
  prNumber: number,
  impact: LandingPreview,
  env: NodeJS.ProcessEnv,
  workExecutor?: WorkExecutor,
): Promise<{ readonly impact: LandingPreview | HeldLandingPreview; readonly hold?: MergeHold }> {
  if (impact.action !== 'merge') return { impact };

  const refs = impact.evaluatedRefs;
  const requiredCi: RequiredCiVerdict = refs === undefined
    ? { status: 'runs-unreadable', reason: 'Required CI refs are unavailable.' }
    : await readWorkPrRequiredCi(repoRoot, prNumber, refs.head, refs.trunk, env, workExecutor);
  const hold = mergeHold(requiredCi, impact.action);
  return hold === undefined
    ? { impact }
    : { impact: { ...impact, action: 'hold-required-ci' }, hold };
}

function mergeHoldMessage(hold: MergeHold): string {
  switch (hold.kind) {
    case 'ci-unreadable': return `required CI data is unreadable: ${hold.reason}`;
    case 'ci-failed': return `required checks failed: ${hold.checks.join(', ')}`;
    case 'ci-pending': return `required checks are pending: ${hold.checks.join(', ')}`;
    case 'ci-unconfirmed': return `required checks are unconfirmed: ${hold.checks.join(', ')}`;
    case 'impact-unresolved': return `landing impact is unresolved: ${hold.impact}`;
  }
}

function scopedInvocation(args: Invocation, overrides: Readonly<Record<string, string | undefined>>): Invocation {
  return {
    ...args,
    value: (name) => Object.hasOwn(overrides, name) ? overrides[name] : args.value(name),
  };
}

function verifySurfaceFromPolicy(policy: PolicyResolution['policy']): string | undefined {
  if (policy.verify === undefined) return undefined;
  const parts = [policy.verify.command, policy.verify.config].filter((entry): entry is string => Boolean(entry?.trim()));
  return parts.length > 0 ? parts.join(' / ') : undefined;
}

async function resolveVerifySurface(
  args: Invocation,
  worktreeRoot: string,
  knownRoots?: readonly string[],
): Promise<string | undefined> {
  try {
    const wtRepo = await repository(
      args,
      worktreeRoot,
      undefined,
      undefined,
      knownRoots === undefined ? undefined : { root: worktreeRoot, roots: knownRoots },
    );
    const { policy } = await resolvePolicy(args, wtRepo);
    return verifySurfaceFromPolicy(policy);
  } catch {
    return undefined;
  }
}

function isDiscoveryFailure(result: WorkExecResult): boolean {
  return result.exitCode !== null && result.exitCode !== 0 && result.signal === null && !result.timedOut
    && result.stdout.length === 0 && result.stdoutTruncated !== true && result.stderrTruncated !== true;
}

async function observeGroupedTasks(
  items: readonly WorkItem[],
  options: Parameters<typeof observeTaskPool>[1],
  workExecutor: WorkExecutor = defaultWorkExecutor,
): Promise<Readonly<Record<string, WorkObservation>>> {
  const locals = new Map<string, WorkObservation>();
  let discoveryFailed = false;
  const rawExecutor: WorkExecutor = (command, commandArgs, execOptions) => {
    const pending = workExecutor(command, commandArgs, execOptions);
    const immediate = readImmediateWorkExecResult(pending);
    if (immediate !== undefined) {
      if (commandArgs[0] === 'repo' && immediate.durationMs < execOptions.timeoutMs && Date.now() < options.deadlineMs) {
        discoveryFailed = isDiscoveryFailure(immediate);
      }
      return immediateWorkExecResult(immediate);
    }
    return pending.then((result) => {
      if (commandArgs[0] === 'repo' && result.durationMs < execOptions.timeoutMs && Date.now() < options.deadlineMs) {
        discoveryFailed = isDiscoveryFailure(result);
      }
      return result;
    });
  };
  const executor = isImmediateWorkExecutor(workExecutor) ? markImmediateWorkExecutor(rawExecutor) : rawExecutor;
  const pooled = await observeTaskPool(items, {
    ...options,
    executor,
    local: async (item) => {
      const observation = await options.local(item);
      locals.set(item.id, observation);
      return observation;
    },
  });
  if (!discoveryFailed) return pooled;
  return Object.fromEntries(Object.entries(pooled).map(([id, observation]) => {
    const local = locals.get(id);
    const own = items.find((item) => item.id === id);
    const duplicate = items.some((item) => item.id !== id
      && (item.binding.branch === own?.binding.branch || (own?.pr !== undefined && item.pr === own.pr)));
    return [id, local === undefined || duplicate ? observation : { ...local, remote: observation.remote }];
  }));
}

async function boundBaseBranch(root: string, { baseRef, baseSha, branch }: WorkItem['binding']): Promise<string | undefined> {
  try {
    let ref: string | undefined;
    let fastRefSha: string | null | undefined;
    if (baseRef.startsWith('refs/heads/') || baseRef.startsWith('refs/remotes/')) {
      const sym = await tryResolveSymbolicRef(root, baseRef);
      if (sym === null) {
        fastRefSha = await tryResolveLooseCommit(root, baseRef);
        if (fastRefSha === null) return undefined;
        if (typeof fastRefSha === 'string') ref = baseRef;
      } else if (typeof sym === 'string') {
        fastRefSha = await tryResolveLooseCommit(root, sym);
        if (fastRefSha === null) return undefined;
        if (typeof fastRefSha === 'string') ref = sym;
      }
    } else if (/^[A-Za-z0-9._/-]+$/.test(baseRef) && !baseRef.includes('..') && !/^[0-9a-f]{40}$/.test(baseRef)) {
      const candidateSha = await tryResolveLooseCommit(root, baseRef);
      if (candidateSha === null) return undefined;
      if (typeof candidateSha === 'string' && await tryResolveSymbolicRef(root, `refs/heads/${baseRef}`) === null) {
        fastRefSha = candidateSha;
        ref = `refs/heads/${baseRef}`;
      }
    }
    if (ref === undefined) {
      ref = (await execGit(root, ['rev-parse', '--verify', '--quiet', '--symbolic-full-name', '--end-of-options', baseRef])).trim();
    }
    const otherBranch = ref === baseRef || ref === `refs/heads/${baseRef}`
      ? ref.startsWith('refs/heads/') && ref !== `refs/heads/${branch}`
      : ref === `refs/remotes/${baseRef}`;
    if (!otherBranch || (ref.startsWith('refs/remotes/') && ref.endsWith(`/${branch}`))) return undefined;
    if (typeof fastRefSha === 'string') {
      const anc = await tryIsLooseCommitAncestor(root, baseSha, fastRefSha);
      if (anc === true) return ref;
      if (anc === false) return undefined;
    }
    await execGit(root, ['merge-base', '--is-ancestor', baseSha, ref]);
    return ref;
  } catch {
    return undefined;
  }
}

async function observeSnapshot(
  args: Invocation,
  state: Awaited<ReturnType<typeof workState>>,
  options: { readonly skipRemote?: boolean; readonly targetId?: string; readonly useExplicitVerdictTrunk?: boolean } = {},
) {
  const initialStore = await loadWorkStore(state.storePath);
  const target = options.targetId === undefined ? undefined : findWorkItemOrThrow(initialStore, options.targetId);
  const candidates = target === undefined ? initialStore.items : [target];
  const openItems = candidates.filter(isOpenWorkItem);
  const [discoveredTrunk, sharedLedger] = await Promise.all([
    resolveWorkBase(state.root, undefined).then(({ baseRef }) => baseRef).catch(() => undefined),
    loadSharedVerdictLedger(state.ledger, state.legacy),
  ]);
  const explicitTrunk = args.value('trunk');
  const verdictTrunkRef = options.useExplicitVerdictTrunk === true && explicitTrunk !== undefined && target?.stage === 'review-passed'
    ? await trunkSha(state.root, explicitTrunk)
    : undefined;
  const authPolicy = verdictAuthPolicy(args.env);
  const remoteDeadlineMs = Date.now() + 15_000;
  const observe = async (item: WorkItem, skipRemote?: boolean): Promise<WorkObservation> => {
    const ledgerRecord = item.stage === 'review-passed' ? findVerdict(sharedLedger.records, item.verdict.prRef) : undefined;
    const checkedException = options.targetId === undefined && item.stage === 'checks-passed' ? item.gate.exception : undefined;
    const currentPolicyHash = item.stage === 'review-passed' || checkedException !== undefined
      ? await computeWorktreePolicyHash(args, item.binding.worktreeRoot, state.repoCommonDir, state.roots).catch(() => undefined)
      : undefined;
    const trunkRef = discoveredTrunk === `refs/heads/${item.binding.branch}` || discoveredTrunk === undefined
      ? await boundBaseBranch(state.root, item.binding)
      : discoveredTrunk;
    const seen = await observeWork({
      item,
      trunkRef: trunkRef ?? item.binding.baseSha,
      ...(verdictTrunkRef === undefined ? {} : { verdictTrunkRef }),
      repoRoot: state.root,
      ...(ledgerRecord === undefined ? {} : { ledgerRecord }),
      ledgerRecords: sharedLedger.records,
      ...(currentPolicyHash === undefined ? {} : { currentPolicyHash }),
      authPolicy,
      env: args.env,
      remoteTimeoutMs: 5000,
      remoteDeadlineMs,
      ...(skipRemote === undefined ? {} : { skipRemote }),
      ...(args.io.workExecutor === undefined ? {} : { executor: args.io.workExecutor }),
    });
    const { headIsAncestorOfTrunk, ...withoutAncestry } = seen;
    const observation = trunkRef === undefined ? withoutAncestry : seen;
    const unconfirmed = checkedException !== undefined && (currentPolicyHash === undefined || !taskExceptionValid(
      checkedException, { ...checkedException.target, policyHash: currentPolicyHash }, authPolicy, new Date().toISOString(),
    ));
    return unconfirmed ? { ...observation, exceptionUnconfirmed: true } : observation;
  };
  const grouped = options.skipRemote !== true && target === undefined && openItems.length >= 2;
  let observed: Readonly<Record<string, WorkObservation>>;
  if (grouped) {
    observed = await observeGroupedTasks(openItems, {
      cwd: state.root,
      env: args.env,
      deadlineMs: remoteDeadlineMs,
      local: (item) => observe(item, true),
    }, args.io.workExecutor);
  } else {
    const serial: Record<string, WorkObservation> = {};
    for (const item of openItems) serial[item.id] = await observe(item, options.skipRemote);
    observed = serial;
  }

  return { initialStore, target, openItems, observed, discoveredTrunk, sharedLedger, grouped };
}

async function observeAndReconcileAll(
  args: Invocation,
  state: Awaited<ReturnType<typeof workState>>,
  options: { readonly skipRemote?: boolean; readonly targetId?: string; readonly useExplicitVerdictTrunk?: boolean } = {},
) {
  const { target, openItems, observed, discoveredTrunk, sharedLedger, grouped } = await observeSnapshot(args, state, options);
  const now = new Date().toISOString();
  const snapshot = await updateWorkStore(state.storePath, (current) => {
    const result = reconcileObservedSnapshot(current, openItems, observed, now);
    if (target !== undefined && result.staleIds.has(target.id)) {
      throw new Error(`Task ${formatTaskDisplayId(target.id)} changed during observation. Retry the action.`);
    }
    return { store: result.store, result };
  });
  const observations = snapshot.observations;
  const changes = snapshot.changes;

  const unavailable = Object.values(observations).find((obs) => !obs.remote.available)?.remote;
  const hasUnobservedOpen = snapshot.staleIds.size > 0 || snapshot.store.items.some((item) => isOpenWorkItem(item) && observations[item.id] === undefined);
  const remote: WorkRemoteObservation = unavailable ?? (hasUnobservedOpen
    ? { available: false, reason: 'task state changed during observation; retry status' }
    : { available: true });
  return { store: snapshot.store, observations, changes, remote, discoveredTrunk, now, sharedLedger, grouped };
}

async function clearActiveRunSafe(storePath: string, id: string, token: string): Promise<boolean> {
  return updateWorkStore(storePath, (current) => {
    const found = current.items.find((entry) => entry.id === id);
    if (found === undefined || found.activeRun?.token !== token) {
      return { store: current, result: false };
    }
    const now = new Date().toISOString();
    const cleaned = clearActiveRun(found);
    return {
      store: {
        ...current,
        updatedAt: now,
        items: current.items.map((entry) => entry.id === id ? cleaned : entry),
      },
      result: isOpenWorkItem(found),
    };
  }).catch(() => false);
}

async function workAdd(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  const title = required(args.positionals[1], 'Task title');
  if (args.flag('bug') && args.flag('change')) throw new Error('Choose either --bug or --change');
  const kind: WorkKind = args.flag('bug') ? 'bug' : 'change';
  const contract = args.value('expected-result') ?? args.value('contract');
  const model = args.value('model');
  const harness = args.value('harness');
  const identity = requireTaskIdentity({
    ...(model === undefined ? {} : { model }),
    ...(harness === undefined ? {} : { harness }),
  });
  const requestedBranch = args.value('branch')?.trim();
  const requestedWorktree = args.value('worktree');
  const [ownerId, { baseRef, baseSha }] = await Promise.all([
    args.value('owner')?.trim() ? Promise.resolve(required(args.value('owner'), '--owner')) : defaultWorkOwner(state.root, args.env),
    resolveWorkBase(state.root, args.value('base')),
  ]);

  let item: WorkItem;
  if (requestedWorktree !== undefined) {
    const binding = await resolveExternalWorkBinding(state.root, args.cwd, requestedWorktree, requestedBranch, baseRef, baseSha);
    item = await updateWorkStore(state.storePath, (store) => {
      const conflict = store.items.find((entry) => isOpenWorkItem(entry) && entry.binding.branch === binding.branch);
      if (conflict !== undefined) throw new Error(`Branch ${binding.branch} is bound to ${formatTaskDisplayId(conflict.id)}.`);
      const { id, nextSeq } = allocateWorkId(store);
      const now = new Date().toISOString();
      const created = createWork({
        title, kind, ownerId, binding,
        ...(contract === undefined ? {} : { contract }),
        ...identity,
      }, id, now);
      return {
        store: { ...store, updatedAt: now, nextSeq, items: [...store.items, created] },
        result: created,
      };
    });
  } else {
    const reservedId = await updateWorkStore(state.storePath, (store) => {
      if (requestedBranch !== undefined) {
        const conflict = store.items.find((entry) => isOpenWorkItem(entry) && entry.binding.branch === requestedBranch);
        if (conflict !== undefined) throw new Error(`Branch ${requestedBranch} is bound to ${formatTaskDisplayId(conflict.id)}.`);
      }
      const { id, nextSeq } = allocateWorkId(store);
      return {
        store: { ...store, updatedAt: new Date().toISOString(), nextSeq },
        result: id,
      };
    });
    const isolated = await createIsolatedWorktree({
      repoRoot: state.root,
      cacheRoot: state.repoCacheRoot,
      jobId: reservedId,
      baseRef: baseSha,
      ...(requestedBranch === undefined ? {} : { branch: requestedBranch }),
    });
    const binding: WorkBinding = {
      ownership: 'vega',
      worktreeRoot: isolated.worktreeRoot,
      branch: isolated.branch,
      baseRef,
      baseSha: isolated.baseSha,
    };
    try {
      item = await updateWorkStore(state.storePath, (store) => {
        const conflict = store.items.find((entry) => isOpenWorkItem(entry) && entry.binding.branch === binding.branch);
        if (conflict !== undefined) throw new Error(`Branch ${binding.branch} is bound to ${formatTaskDisplayId(conflict.id)}.`);
        const now = new Date().toISOString();
        const created = createWork({
          title, kind, ownerId, binding,
          ...(contract === undefined ? {} : { contract }),
          ...identity,
        }, reservedId, now);
        return {
          store: { ...store, updatedAt: now, items: [...store.items, created] },
          result: created,
        };
      });
    } catch (error) {
      await removeIsolatedWorktree(isolated, { deleteBranch: requestedBranch === undefined }).catch(() => undefined);
      throw error;
    }
  }

  const next = nextAction(item, { worktreeExists: true, branchHeadSha: item.binding.baseSha, clean: true, remote: { available: true } }, { svegaRoot });
  const nextLine = next.command ?? next.action;
  args.print(
    { item, next },
    [
      `Created ${formatTaskLabel(item)} (${item.kind})`,
      `Branch  ${item.binding.branch}`,
      `Worktree  ${item.binding.worktreeRoot}`,
      `next: ${nextLine}`,
    ].join('\n'),
  );
  return 0;
}

async function workRepro(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  const rawId = required(args.positionals[1], 'Task ID');
  const argv = args.commandArgs;
  if (argv.length === 0) {
    throw new Error(`Provide a command after --: svega task reproduce ${formatTaskDisplayId(rawId)} -- <command...>`);
  }
  const allowPass = args.flag('accept-passing-base') || args.flag('allow-pass');
  const rawTimeout = args.value('timeout-ms');
  const timeoutMs = rawTimeout === undefined ? 600_000 : integer(rawTimeout, '--timeout-ms', 1);
  const stderr = args.io.stderr ?? process.stderr;
  const refuse = (message: string): number => {
    write(stderr, `svega: ${message}`);
    return 2;
  };

  const preStore = await loadWorkStore(state.storePath);
  const preItem = findWorkItemOrThrow(preStore, rawId);
  const storedId = preItem.id;
  const displayId = formatTaskDisplayId(storedId);
  if (preItem.stage !== 'created') {
    return refuse(`Cannot reproduce ${displayId} in stage ${preItem.stage}. Reproduction is only legal in stage created.`);
  }
  if (preItem.kind === 'change' && !allowPass) {
    return refuse(`Cannot record a base command on change task ${displayId} without --accept-passing-base. Run svega task reproduce ${displayId} --accept-passing-base -- <command>.`);
  }

  const repo = await repository(args, state.root, undefined, undefined, { root: state.root, roots: state.roots });
  const { policy } = await resolvePolicy(args, repo);
  const guardVerdict = checkReproCommandGuard(argv, policy);
  if (guardVerdict.action === 'block') {
    return refuse(`Base command blocked (${guardVerdict.ruleId ?? 'policy'}): ${guardVerdict.reason}`);
  }

  let validatedWorktree: string;
  try {
    validatedWorktree = realpathSync(preItem.binding.worktreeRoot);
    const resolvedGitRoot = realpathSync(await gitWorktreeRoot(validatedWorktree));
    if (validatedWorktree !== preItem.binding.worktreeRoot || resolvedGitRoot !== validatedWorktree) {
      return refuse(`Bound worktree for ${displayId} was moved or redirected: ${preItem.binding.worktreeRoot}`);
    }
    const wtCommon = await gitCommonDir(validatedWorktree);
    if (!await isSameDirectory(wtCommon, state.repoCommonDir)) {
      return refuse(`Bound worktree for ${displayId} belongs to a different repository.`);
    }
  } catch {
    return refuse(`Bound worktree for ${displayId} is missing or not a valid Git worktree: ${preItem.binding.worktreeRoot}`);
  }

  const token = randomUUID();
  const claimed = await updateWorkStore(state.storePath, (store) => {
    const current = findWorkItemOrThrow(store, storedId);
    if (current.stage !== 'created') {
      throw new Error(`Cannot reproduce ${displayId} in stage ${current.stage}. Reproduction is only legal in stage created.`);
    }
    const now = new Date().toISOString();
    const updated = claimActiveRun(current, 'repro', process.pid, token, now);
    return {
      store: { ...store, updatedAt: now, items: store.items.map((entry) => entry.id === storedId ? updated : entry) },
      result: updated,
    };
  });

  const attempt = claimed.reproAttempts + 1;
  const scratchRoot = join(state.cacheRoot, 'scratch', `repro-${storedId}-${attempt}-${randomUUID().slice(0, 8)}`);
  try {
    await ensureDir(scratchRoot);
    const [currentHead, fastClean] = await Promise.all([
      resolveCommit(validatedWorktree, 'HEAD').catch(() => ''),
      tryIsWorktreeCleanAtHead(validatedWorktree),
    ]);
    const dirty = fastClean === true ? '' : fastClean === false ? 'dirty'
      : await execGit(validatedWorktree, ['status', '--porcelain', '--untracked-files=all']).catch(() => 'dirty');
    const isolated = currentHead !== claimed.binding.baseSha || dirty.trim().length > 0;

    const runBase = async (cwd: string) => {
      const result = await runReproCommand({
        argv, cwd, env: args.env, timeoutMs, scratchRoot, baseSha: claimed.binding.baseSha, isolated,
        ...(args.io.workExecutor === undefined ? {} : { executor: args.io.workExecutor }),
      });
      return { output: result, unreadable: claimed.kind === 'bug' && isUnreadableNodeFailure(result, cwd) };
    };
    const { output, unreadable } = isolated
      ? await withDetachedWorktree(
          state.root,
          state.repoCacheRoot,
          state.cacheRoot,
          `repro-${storedId}-${attempt}-${randomUUID().slice(0, 8)}`,
          claimed.binding.baseSha,
          runBase,
        )
      : await runBase(validatedWorktree);

    const artifacts = await writeReproArtifacts(workArtifactsDir(state.evidenceDir, storedId), attempt, output);

    if (!isolated) {
      if (await tryIsWorktreeCleanAtHead(validatedWorktree) !== true) {
        const afterStatus = await execGit(validatedWorktree, ['status', '--porcelain', '-z']);
        if (afterStatus.length > 0) {
          const paths = afterStatus.split('\0').filter(Boolean).map((entry) => entry.slice(3));
          const released = await clearActiveRunSafe(state.storePath, storedId, token);
          const message = `The base command modified tracked files: ${paths.join(', ')}`;
          const nextLine = released
            ? `discard or isolate the command side effects, then re-run svega task reproduce ${displayId} -- <command>`
            : 'svega task status';
          args.print({ id: storedId, error: message, modifiedPaths: paths, artifacts, next: nextLine }, `${message}\nnext: ${nextLine}`);
          return 1;
        }
      }
    }

    let applyError: Error | undefined;
    const updated = await updateWorkStore(state.storePath, (store) => {
      const current = findWorkItemOrThrow(store, storedId);
      if (isOpenWorkItem(current) || current.activeRun !== undefined) assertActiveRunToken(current, token);
      const cleaned = clearActiveRun(current);
      const now = new Date().toISOString();
      try {
        const applied = applyRepro(cleaned, output.run, allowPass, now);
        const nextItem: WorkItem = unreadable
          ? { ...cleaned, reproAttempts: applied.reproAttempts, updatedAt: now }
          : applied;
        return {
          store: { ...store, updatedAt: now, items: store.items.map((entry) => entry.id === storedId ? nextItem : entry) },
          result: nextItem,
        };
      } catch (error) {
        applyError = error instanceof Error ? error : new Error(String(error));
        return {
          store: cleaned === current
            ? store
            : { ...store, updatedAt: now, items: store.items.map((entry) => entry.id === storedId ? cleaned : entry) },
          result: cleaned,
        };
      }
    });

    if (applyError !== undefined) {
      const nextLine = isOpenWorkItem(updated)
        ? `fix the command and re-run svega task reproduce ${displayId} -- <failing command>`
        : 'svega task status';
      args.print({ item: updated, error: applyError.message, artifacts, next: nextLine }, `${applyError.message}\nnext: ${nextLine}`);
      return 1;
    }

    if (unreadable) {
      const message = `The command failed on the base revision, but its output does not identify a failed test (attempt ${updated.reproAttempts}). `
        + 'The failure was not recorded. Vega needs one complete Node test report with unique top-level test titles and at least one failed assertion.';
      const nextLine = 'replace direct stdout and stderr writes in the test with t.diagnostic(), '
        + `then run svega task reproduce ${displayId} -- node --test --test-reporter=tap <test file>`;
      args.print({ item: updated, run: output.run, error: message, artifacts, next: nextLine }, `${message}\nnext: ${nextLine}`);
      return 1;
    }

    if (updated.kind === 'bug' && updated.stage === 'created') {
      const message = `The command passed on the base revision. The failure was not reproduced (attempt ${updated.reproAttempts}).`;
      const nextLine = `fix the command or run svega task stop ${displayId} --reason cannot-reproduce`;
      args.print({ item: updated, run: output.run, artifacts, next: nextLine }, `${message}\nnext: ${nextLine}`);
      return 1;
    }
    if (updated.kind === 'change' && output.run.exitCode !== 0) {
      const message = `Base command exited ${output.run.exitCode ?? 'unknown'} on base; expected 0.`;
      const nextLine = `fix the command and re-run svega task reproduce ${displayId} --accept-passing-base -- <command>`;
      args.print({ item: updated, run: output.run, artifacts, next: nextLine }, `${message}\nnext: ${nextLine}`);
      return 1;
    }

    const lines = [
      `${formatTaskLabel(updated)} · ${formatTaskStageLabel(updated)} (exit ${output.run.exitCode ?? 0}, ${output.run.isolated ? 'isolated' : 'in-place'})`,
    ];
    if (output.run.isolated) {
      lines.push(`Note: ran in a fresh detached worktree at ${claimed.binding.baseSha.slice(0, 7)}; install dependencies in the command if required.`);
    }
    if (output.missingDependencyWarning) {
      lines.push('Warning: stderr matches a missing-dependency signature; the failure may not be the bug.');
    }
    if (updated.kind === 'bug' && updated.stage === 'base-result-recorded' && updated.repro.expectation === 'pass') {
      lines.push('Note: command passed on the base revision (--accept-passing-base); failure was not reproduced.');
    }
    const next = nextAction(
      updated,
      { worktreeExists: true, branchHeadSha: currentHead || claimed.binding.baseSha, clean: true, remote: { available: true } },
      { svegaRoot },
    );
    const nextLine = next.command ?? next.action;
    lines.push(`next: ${nextLine}`);
    args.print(
      { item: updated, run: output.run, artifacts, missingDependencyWarning: output.missingDependencyWarning, next },
      lines.join('\n'),
    );
    return 0;
  } catch (error) {
    await clearActiveRunSafe(state.storePath, storedId, token);
    if (error instanceof GuardRefusalError) return refuse(error.message);
    throw error;
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
}

async function diffSize(worktreeRoot: string, baseSha: string, headSha: string) {
  const fastRaw = await tryDiffLooseRawEntries(worktreeRoot, baseSha, headSha);
  if (fastRaw !== undefined && (!fastRaw.some((e) => e.status === 'D') || !fastRaw.some((e) => e.status === 'A'))) {
    const fastNumstat = await tryDiffLooseTreeNumstat(worktreeRoot, baseSha, headSha);
    if (fastNumstat !== undefined) {
      return {
        changedFiles: [...fastNumstat.changedFiles],
        changedLineCount: fastNumstat.addedLines + fastNumstat.deletedLines,
      };
    }
  }
  const numstat = await execGit(worktreeRoot, ['diff', '--numstat', `${baseSha}..${headSha}`]);
  const changedFiles: string[] = [];
  let changedLineCount = 0;
  for (const row of numstat.split('\n').filter(Boolean)) {
    const [added, deleted, ...path] = row.split('\t');
    changedFiles.push(path.join('\t'));
    changedLineCount += (added === '-' ? 0 : Number(added)) + (deleted === '-' ? 0 : Number(deleted));
  }
  return { changedFiles, changedLineCount };
}

async function projectScopeReviewKickoff(
  item: Extract<WorkItem, { readonly stage: 'checks-passed' }>,
  kickoff: string,
): Promise<string | undefined> {
  const record = gateScopeReview(item.gate);
  if (record === undefined || !scopeReviewApplies(record, {
    baseSha: item.gate.baseSha,
    headSha: item.gate.headSha,
    policyHash: item.gate.policyHash,
    maxDiffLines: record.maxDiffLines,
  })) return undefined;
  const { changedFiles, changedLineCount } = await diffSize(item.binding.worktreeRoot, record.baseSha, record.headSha);
  if (changedLineCount !== record.changedLineCount) return undefined;
  const scopeReview = evaluateScopeReviewTrigger({
    taskId: formatTaskDisplayId(item.id),
    title: item.title,
    ...(item.contract === undefined ? {} : { expectedResult: item.contract }),
    changedFiles,
    changedLineCount: record.changedLineCount,
    maxDiffLines: record.maxDiffLines,
  });
  if (scopeReview.action !== 'needs-ai-scope-review') return undefined;
  const target = scopeTargetForReview(item);
  if (target === undefined) return undefined;
  const key = scopeTargetKey(target);
  const displayId = formatTaskDisplayId(item.id);
  const approval = `svega task record-review ${displayId} --pass-with-notes --by <your-id> --evidence "<what you ran and observed>" --scope-target ${key} --scope-decision approve --scope-reason "<why this diff cannot be staged into smaller verifiable slices>"`;
  const split = `svega task record-review ${displayId} --fail --by <your-id> --evidence "<what you ran and observed>" --summary "<what should be split>" --scope-target ${key} --scope-decision split --scope-reason "<suggested staged slice split>"`;
  return `${kickoff}\n\nScope review advisory (diff exceeded ${record.maxDiffLines} lines):\n\n${scopeReview.prompt}\n\nUse the current target key below. A review without valid scope evidence records no verdict. Include commands run and observed results as evidence.\nApprove: ${approval}\nSplit: ${split}`;
}

function scopeReviewCommand(item: WorkItem): string | undefined {
  const target = scopeTargetForReview(item);
  if (target === undefined) return undefined;
  return `svega task record-review ${formatTaskDisplayId(item.id)} --pass-with-notes --by <reviewer-id> --evidence "<observed result>" --scope-target ${scopeTargetKey(target)} --scope-decision approve --scope-reason "<why this diff cannot be staged into smaller verifiable slices>"`;
}

function scopeReviewHold(action: WorkNext): WorkNext {
  return {
    id: action.id,
    title: action.title,
    stage: action.stage,
    ...(action.stageLabel === undefined ? {} : { stageLabel: action.stageLabel }),
    actor: 'none',
    action: 'hold independent review: persisted scope review evidence is inconsistent or unreadable',
  };
}

function declaredRetryIdentity(args: Invocation) {
  const model = args.value('model');
  const harness = args.value('harness');
  if (model === undefined && harness === undefined) return undefined;
  if (model === undefined || harness === undefined) throw new Error('Pass --harness and --model together.');
  return requireTaskIdentity({ model, harness });
}

function assertRedeclarable(item: WorkItem, identity: ReturnType<typeof declaredRetryIdentity>): void {
  if (identity === undefined || item.stage === 'in-progress') return;
  const displayId = formatTaskDisplayId(item.id);
  throw new Error(`Pass --harness and --model only while ${displayId} is in progress, not in stage ${item.stage}.`);
}

class WorktreeSnapshotError extends Error {}

async function assertBoundWorktreeIdentity(worktreeRoot: string, branch: string, headSha: string, displayId: string): Promise<void> {
  let branchRef: string;
  try {
    branchRef = await execGit(worktreeRoot, ['symbolic-ref', '--quiet', 'HEAD']);
  } catch {
    throw new WorktreeSnapshotError(`Could not verify the bound worktree branch for ${displayId} during the gate.`);
  }
  if (branchRef.trimEnd() !== `refs/heads/${branch}`) {
    throw new WorktreeSnapshotError(`Bound worktree for ${displayId} changed branches during the gate; expected ${branch}.`);
  }
  let currentHead: string;
  try {
    currentHead = await resolveCommit(worktreeRoot, 'HEAD');
  } catch {
    throw new WorktreeSnapshotError(`Could not verify the bound worktree HEAD for ${displayId} during the gate.`);
  }
  if (currentHead !== headSha) {
    throw new WorktreeSnapshotError(`Bound worktree for ${displayId} changed HEAD during the gate.`);
  }
}

async function workGate(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  const rawId = required(args.positionals[1], 'Task ID');
  const identity = declaredRetryIdentity(args);
  const maxDiffLines = integer(args.value('max-diff-lines') ?? String(DEFAULT_MAX_DIFF_LINES), '--max-diff-lines', 1);
  const rawHardMax = args.value('hard-max-diff-lines');
  const hardMaxDiffLines = rawHardMax === undefined
    ? Math.max(DEFAULT_HARD_MAX_DIFF_LINES, maxDiffLines)
    : integer(rawHardMax, '--hard-max-diff-lines', 1);
  if (hardMaxDiffLines < maxDiffLines) {
    throw new Error(`--hard-max-diff-lines (${hardMaxDiffLines}) must be >= --max-diff-lines (${maxDiffLines}).`);
  }
  const { initialStore, openItems, observed } = await observeSnapshot(args, state, { skipRemote: true, targetId: rawId });
  const preview = reconcileObservedSnapshot(initialStore, openItems, observed, new Date().toISOString());
  const preItem = findWorkItemOrThrow(preview.store, rawId);
  const storedId = preItem.id;
  const displayId = formatTaskDisplayId(storedId);
  if (preItem.stage !== 'in-progress' && preItem.stage !== 'checks-passed'
    && carriedReviewForGate(preItem, preview.observations[storedId]) === undefined) {
    const fix = preItem.stage === 'created' && preItem.kind === 'bug'
      ? `Run svega task reproduce ${displayId} -- <failing command> first.`
      : preItem.stage === 'created' || preItem.stage === 'base-result-recorded'
        ? `Commit changes on ${preItem.binding.branch} before running svega task run-checks ${displayId}.`
        : preItem.stage === 'review-passed'
          ? `Run svega task check-merge ${displayId}.`
          : 'Add a new task with svega task add.';
    throw new Error(`Cannot run checks on ${displayId} in stage ${preItem.stage}. ${fix}`);
  }

  assertRedeclarable(preItem, identity);

  const worktreeRoot = realpathSync(preItem.binding.worktreeRoot);
  const [branchRef, fastClean, headSha] = await Promise.all([
    tryResolveSymbolicRef(worktreeRoot, 'HEAD').then((sym) =>
      sym === null ? '' : typeof sym === 'string' ? sym : execGit(worktreeRoot, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => '')),
    tryIsWorktreeCleanAtHead(worktreeRoot),
    resolveCommit(worktreeRoot, 'HEAD'),
  ]);
  const dirty = fastClean === true ? '' : fastClean === false ? 'dirty'
    : await execGit(worktreeRoot, ['status', '--porcelain', '--untracked-files=all']);
  if (branchRef.trimEnd() !== `refs/heads/${preItem.binding.branch}`) {
    throw new Error(`Bound worktree for ${displayId} is not on branch ${preItem.binding.branch}.`);
  }
  if (dirty.trim().length > 0) {
    throw new Error(`Bound worktree for ${displayId} has uncommitted changes. Commit them before running svega task run-checks ${displayId}.`);
  }
  if (headSha === preItem.binding.baseSha) {
    throw new Error(`No commits past base ${preItem.binding.baseSha.slice(0, 7)} on ${preItem.binding.branch}.`);
  }

  const token = randomUUID();
  type GateClaimResult = { readonly blockingTasks: readonly string[] } | { readonly item: WorkItem };
  const claim = await updateWorkStore<GateClaimResult>(state.storePath, async (store) => {
    const now = new Date().toISOString();
    const reconciled = reconcileObservedSnapshot(store, openItems, observed, now);
    const current = findWorkItemOrThrow(reconciled.store, storedId);
    assertRedeclarable(current, identity);
    const active = claimActiveRun(current, 'gate', process.pid, token, now);
    if (reconciled.staleIds.has(storedId)) {
      throw new Error(`Task ${displayId} changed during observation. Retry the action.`);
    }
    const carried = carriedReviewForGate(active, reconciled.observations[storedId]);
    if (current.stage !== 'in-progress' && current.stage !== 'checks-passed' && carried === undefined) {
      throw new Error(`Cannot run checks on ${displayId} in stage ${current.stage}.`);
    }
    const blockingTasks = blockingGateDisplayIds(store, storedId);
    if (blockingTasks.length > 0) {
      return { store, result: { blockingTasks } };
    }
    let updated: WorkItem = active;
    if (active.stage === 'checks-passed') updated = reopenChecksPassedForGate(active, now);
    if (carried !== undefined) {
      await assertBoundWorktreeIdentity(worktreeRoot, carried.binding.branch, headSha, displayId);
      const { records } = await loadSharedVerdictLedgerReadOnly(state.ledger, state.legacy);
      updated = reopenCarriedReviewForGate(carried, records, headSha, now);
    }
    if (updated !== active) {
      const artifactPath = join(workArtifactsDir(state.evidenceDir, storedId), 'gate.json');
      try {
        await rename(artifactPath, join(dirname(artifactPath), `gate-${token}.json`));
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
    return {
      store: { ...reconciled.store, updatedAt: now, items: reconciled.store.items.map((entry) => entry.id === storedId ? updated : entry) },
      result: { item: updated },
    };
  });
  if ('blockingTasks' in claim) {
    const blockers = claim.blockingTasks.join(', ');
    args.print(
      { status: 'waiting', retryable: true, reason: 'full-check-capacity', blockingTasks: claim.blockingTasks },
      `Full check capacity is in use by ${blockers}. Retry svega task run-checks ${displayId} after the active gate finishes.`,
    );
    return 1;
  }
  const claimed = claim.item;

  const scratchRoot = join(state.cacheRoot, 'scratch', `gate-${storedId}-${randomUUID().slice(0, 8)}`);
  try {
    await ensureDir(scratchRoot);
    const isAncestor = async (ancestor: string, descendant: string) => {
      const fast = await tryIsLooseCommitAncestor(worktreeRoot, ancestor, descendant);
      if (fast !== undefined) return fast;
      return execGit(worktreeRoot, ['merge-base', '--is-ancestor', ancestor, descendant]).then(() => true, () => false);
    };
    const fastBaseResolved = await tryResolveLooseCommit(worktreeRoot, claimed.binding.baseRef);
    const refBase = fastBaseResolved === null
      ? ''
      : (await tryFindUniqueLooseMergeBase(worktreeRoot, headSha, claimed.binding.baseRef))
        ?? (await execGit(worktreeRoot, ['merge-base', headSha, claimed.binding.baseRef]).catch(() => '')).trim();
    // Once the head contains newer trunk, gate and review the delta that lands: merge-base(head, baseRef).
    const gateBaseSha = !await isAncestor(claimed.binding.baseSha, headSha)
      ? refBase || claimed.binding.baseSha
      : refBase !== '' && refBase !== headSha && await isAncestor(claimed.binding.baseSha, refBase) ? refBase : claimed.binding.baseSha;
    const wtRepo = await repository(args, worktreeRoot, undefined, undefined, { root: worktreeRoot, roots: state.roots });
    const resolved = await resolvePolicy(args, wtRepo);
    const policyHash = normalizedPolicyHash(wtRepo.root, state.repoCommonDir, resolved);
    const explicitTestMode = args.value('test-mode');
    const testMode = explicitTestMode ?? (Object.hasOwn(resolved.policy.tests, 'unit') ? 'unit' : undefined);

    const reproProof = 'repro' in claimed ? claimed.repro : undefined;
    const recordedBaseIsAncestor = reproProof === undefined || reproProof.baseSha === gateBaseSha
      ? undefined
      : await isAncestor(reproProof.baseSha, gateBaseSha);
    const rerunRepro = reproProof === undefined
      ? undefined
      : async () => {
          const reproScratch = join(scratchRoot, 'repro');
          const rerun = async (cwd: string, isolated: boolean) => {
            const output = await runReproCommand({
              argv: reproProof.command,
              cwd,
              env: args.env,
              timeoutMs: 600_000,
              scratchRoot: reproScratch,
              baseSha: gateBaseSha,
              isolated,
              ...(args.io.workExecutor === undefined ? {} : { executor: args.io.workExecutor }),
            });
            if (claimed.kind !== 'bug') return output;
            const matchedFailure = await matchRecordedFailure({
              recorded: reproProof,
              artifactsDir: workArtifactsDir(state.evidenceDir, storedId),
              attempt: claimed.reproAttempts,
              rerun: output,
              cwd,
            });
            return matchedFailure === undefined ? output : { ...output, matchedFailure };
          };
          if (reproProof.isolated) {
            return withDetachedWorktree(
              state.root,
              state.repoCacheRoot,
              state.cacheRoot,
              `gate-repro-${storedId}-${randomUUID().slice(0, 8)}`,
              headSha,
              (detachedPath) => rerun(detachedPath, true),
            );
          }
          return rerun(worktreeRoot, false);
        };

    let gateReport: GateReport | undefined;
    let checkPolicyHash: string | undefined;
    let outcome: GateOutcome;
    const runtimeBefore = await captureGateRuntime(svegaRoot, process.argv[1]);
    try {
      outcome = await runWorkGate({
        item: claimed,
        headSha,
        baseSha: gateBaseSha,
        ...(recordedBaseIsAncestor === undefined ? {} : { recordedBaseIsAncestor }),
        policyHash,
        authPolicy: verdictAuthPolicy(args.env),
        snapshot: async () => {
          try {
            await assertBoundWorktreeIdentity(worktreeRoot, claimed.binding.branch, headSha, displayId);
            return await snapshotTreeSha(worktreeRoot, join(scratchRoot, 'snapshot'));
          } catch (error) {
            if (error instanceof WorktreeSnapshotError) throw error;
            const detail = error instanceof Error ? error.message : String(error);
            throw new WorktreeSnapshotError(`Could not snapshot the bound worktree for ${displayId} during the gate: ${detail}`);
          }
        },
        check: async () => {
          const result = await runGate(args, worktreeRoot, gateBaseSha);
          gateReport = result.report;
          checkPolicyHash = normalizedPolicyHash(result.repo.root, state.repoCommonDir, result.resolved);
          return { ...result.report, changedFiles: result.changedFiles };
        },
        ...(testMode === undefined ? {} : {
          testModeName: testMode,
          test: () => executeTestMode(args, wtRepo, testMode, { requireConfigured: true, resolved }),
        }),
        ...(rerunRepro === undefined ? {} : { rerunRepro }),
      });
    } catch (error) {
      if (!(error instanceof WorktreeSnapshotError)) throw error;
      outcome = {
        passed: false,
        failure: { headSha, failing: [error.message], ranAt: new Date().toISOString() },
        reason: error.message,
      };
    }
    const runtimeAfter = await captureGateRuntime(svegaRoot, process.argv[1]);
    if (checkPolicyHash === undefined) {
      const cause = outcome.passed ? '' : ` ${outcome.failure.failing.join('; ')}`;
      throw new Error(`Task gate did not observe a check policy for ${displayId}.${cause}`);
    }
    const runtime = buildGateRuntimeReceipt(
      { baseSha: gateBaseSha, headSha, policyHash, checkPolicyHash },
      runtimeBefore,
      runtimeAfter,
    );
    outcome = outcome.passed
      ? { ...outcome, proof: { ...outcome.proof, runtime } }
      : { ...outcome, failure: { ...outcome.failure, runtime } };

    let scopeReview: ReturnType<typeof evaluateScopeReviewTrigger> | undefined;
    if (outcome.passed) {
      const diff = await diffSize(worktreeRoot, outcome.proof.baseSha, outcome.proof.headSha);
      scopeReview = evaluateScopeReviewTrigger({
        taskId: displayId,
        title: claimed.title,
        ...(claimed.contract === undefined ? {} : { expectedResult: claimed.contract }),
        ...diff,
        maxDiffLines,
        hardMaxDiffLines,
        failedVerdicts: claimed.failedVerdicts,
      });
      if (scopeReview.action === 'block') {
        const blockReason = scopeReview.budget.reasons.join('; ');
        outcome = {
          passed: false,
          reason: blockReason,
          failure: {
            headSha: outcome.proof.headSha,
            failing: ['scope-budget'],
            ...(outcome.proof.models === undefined ? {} : { models: outcome.proof.models }),
            ...(outcome.proof.runtime === undefined ? {} : { runtime: outcome.proof.runtime }),
            ranAt: outcome.proof.ranAt,
          },
        };
      } else {
        const target = {
          baseSha: outcome.proof.baseSha,
          headSha: outcome.proof.headSha,
          policyHash: outcome.proof.policyHash,
          maxDiffLines,
        };
        const record = recordScopeReview(target, diff.changedLineCount);
        const proof = { ...outcome.proof } as typeof outcome.proof & { scopeReview?: unknown };
        delete proof.scopeReview;
        outcome = { ...outcome, proof: withScopeReview(proof, record) };
      }
    }

    if (outcome.passed && outcome.proof.exception !== undefined) {
      await assertExceptionTargetCurrent(args, state.repoCommonDir, claimed, outcome.proof.exception.target, state.roots);
    }
    const updated = await updateWorkStore(state.storePath, async (store) => {
      const current = findWorkItemOrThrow(store, storedId);
      const cleaned = clearActiveRun(current);
      const now = new Date().toISOString();
      const nextItem = applyGate({ ...cleaned, ...identity }, outcome, now);
      assertActiveRunToken(current, token);
      assertRedeclarable(current, identity);
      const gateArtifactPath = join(workArtifactsDir(state.evidenceDir, storedId), 'gate.json');
      await writeJsonAtomic(gateArtifactPath, outcome);
      return {
        store: { ...store, updatedAt: now, items: store.items.map((entry) => entry.id === storedId ? nextItem : entry) },
        result: nextItem,
      };
    });

    if (outcome.passed && updated.stage === 'checks-passed') {
      const verifySurface = verifySurfaceFromPolicy(resolved.policy);
      const baseKickoff = verifierKickoff(updated, {
        svegaRoot,
        ...(verifySurface === undefined ? {} : { verifySurface }),
      });
      const excepted = updated.gate.exception !== undefined;
      const reminder = 'Check the exception yourself and never pass on the approval alone. Its signer cannot review this task.';
      const reviewerKickoff = excepted ? `${baseKickoff}\n${reminder}` : baseKickoff;
      const advisory = scopeReview?.action === 'needs-ai-scope-review' ? scopeReview : undefined;
      const scopedKickoff = advisory === undefined ? undefined : await projectScopeReviewKickoff(updated, reviewerKickoff);
      const kickoff = advisory === undefined
        ? reviewerKickoff
        : scopedKickoff ?? `${baseKickoff.split('\n')[0] ?? ''}\nScope review evidence is inconsistent. No review verdict can be recorded. Rerun svega task run-checks ${displayId}.`;
      const nextLine = advisory === undefined
        ? `svega task record-review ${displayId} --pass --by <reviewer-id> --evidence "<observed result>"`
        : (scopedKickoff === undefined ? undefined : scopeReviewCommand(updated)) ?? `svega task run-checks ${displayId}`;
      const text = [
        `${formatTaskLabel(updated)} · Checks passed${excepted ? ' with an exception' : ''} (${updated.gate.summary})`,
        '',
        `Independent reviewer instructions — paste into a fresh agent that is not ${updated.ownerId}:`,
        '',
        kickoff,
        '',
        `next: ${nextLine}`,
      ].join('\n');
      args.print({ item: updated, outcome, kickoff, next: nextLine, ...(advisory === undefined ? {} : { scopeReview: advisory }) }, text);
      return 0;
    }

    const reason = outcome.passed ? 'checks failed' : (outcome.reason ?? outcome.failure.failing.join('; '));
    const failing = outcome.passed ? [] : outcome.failure.failing;
    const nextLine = scopeReview?.action === 'block'
      ? `split or narrow ${displayId} (${reason}), then run svega task run-checks ${displayId}`
      : `fix ${failing.join(', ')}, then run svega task run-checks ${displayId}`;
    const fixes = gateReport === undefined ? undefined : formatAgentFixFeedback(gateReport);
    const fixFeedback = fixes !== undefined && fixes.totalFindings > 0 ? fixes : undefined;
    const target = outcome.passed ? undefined : outcome.failure.exceptionTarget;
    args.print(
      {
        item: updated, outcome, ...(fixFeedback === undefined ? {} : { fixFeedback }),
        ...(target === undefined ? {} : { exceptionTargetId: exceptionTargetId(target) }), next: nextLine,
      },
      [
        `Checks failed for ${formatTaskLabel(updated)}: ${reason}`,
        ...(target === undefined ? [] : [exceptionFindingText(target)]),
        ...(fixFeedback === undefined ? [] : [fixFeedback.prompt]),
        `next: ${nextLine}`,
      ].join('\n'),
    );
    return 1;
  } catch (error) {
    await clearActiveRunSafe(state.storePath, storedId, token);
    if (error instanceof GuardRefusalError) {
      const nextLine = `resolve the restriction refusal before running svega task run-checks ${displayId}`;
      args.print({ id: storedId, blocked: true, reason: error.message, next: nextLine }, `${error.message}\nnext: ${nextLine}`);
      return 2;
    }
    throw error;
  } finally {
    await rm(scratchRoot, { recursive: true, force: true });
  }
}

function taskVerdictTransitionInput({
  decision,
  verifierId,
  summary,
  deltaFingerprint,
  positive,
  scopeDecision,
}: {
  readonly decision: 'pass' | 'pass-notes' | 'fail';
  readonly verifierId: string;
  readonly summary: string;
  readonly deltaFingerprint: string;
  readonly positive: {
    readonly prRef: string;
    readonly headSha: string;
    readonly patchId: string;
    readonly recordedAt: string;
    readonly approvalId?: string;
  };
  readonly scopeDecision: ScopeDecision | undefined;
}): WorkVerdictInput {
  const scoped = scopeDecision === undefined ? {} : { scopeDecision };
  if (decision === 'fail') return { decision, verifierId, summary, deltaFingerprint, ...scoped };
  return { decision, ...positive, verifierId, deltaFingerprint, ...scoped };
}

async function workVerdict(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  const rawId = required(args.positionals[1], 'Task ID');
  const decisions = [
    ...(args.flag('pass') ? ['pass' as const] : []),
    ...(args.flag('pass-with-notes') || args.flag('pass-notes') ? ['pass-notes' as const] : []),
    ...(args.flag('fail') ? ['fail' as const] : []),
  ];
  if (decisions.length !== 1 || decisions[0] === undefined) {
    throw new Error('Choose exactly one of --pass, --pass-with-notes, or --fail.');
  }
  const decision = decisions[0];
  const verifierId = required(args.value('by'), '--by');
  const liveEvidence = args.list('evidence').map((entry) => entry.trim()).filter(Boolean);
  if (liveEvidence.length === 0) throw new Error('A review requires --evidence.');

  const { store: reconciledStore, sharedLedger } = await observeAndReconcileAll(args, state, { skipRemote: true, targetId: rawId });
  const item = findWorkItemOrThrow(reconciledStore, rawId);
  const storedId = item.id;
  const displayId = formatTaskDisplayId(storedId);
  if (item.stage !== 'checks-passed') {
    const fix = item.stage === 'created' && item.kind === 'bug'
      ? `Run svega task reproduce ${displayId} -- <failing command> first.`
      : item.stage === 'review-passed'
        ? `Run svega task check-merge ${displayId}.`
        : `Run svega task run-checks ${displayId} first.`;
    throw new Error(`Cannot record review on ${displayId} in stage ${item.stage}. ${fix}`);
  }
  if (verifierId.trim() === item.ownerId.trim()) {
    throw new Error(`Reviewer must differ from the owner (${item.ownerId}).`);
  }

  const scopeTarget = args.value('scope-target');
  const scopeDecisionName = args.value('scope-decision');
  const scopeReason = args.value('scope-reason');
  const scopeOptionCount = [scopeTarget, scopeDecisionName, scopeReason].filter((value) => value !== undefined).length;
  let scopeDecision: ScopeDecision | undefined;
  if (scopeOptionCount > 0) {
    if (scopeOptionCount !== 3) throw new Error('Use --scope-target, --scope-decision, and --scope-reason together.');
    const target = scopeTargetForReview(item);
    if (target === undefined) throw new Error('This task has no current over-budget scope target.');
    if (scopeTarget !== scopeTargetKey(target)) throw new Error('Scope target is stale or does not match this task and attempt.');
    scopeDecision = makeScopeDecision(target, scopeTarget, verifierId, scopeDecisionName ?? '', scopeReason ?? '');
  }
  if (!validateReviewScope(item, { decision, verifierId, ...(scopeDecision === undefined ? {} : { scopeDecision }) })) {
    throw new Error('A current over-budget scope review requires --scope-target, a matching --scope-decision, and a substantive --scope-reason. Approval requires approve; rejection requires split.');
  }

  const worktreeRoot = realpathSync(item.binding.worktreeRoot);
  const [headSha, fastClean] = await Promise.all([
    resolveCommit(worktreeRoot, 'HEAD'),
    tryIsWorktreeCleanAtHead(worktreeRoot),
  ]);
  const dirty = fastClean === true ? '' : fastClean === false ? 'dirty'
    : await execGit(worktreeRoot, ['status', '--porcelain', '--untracked-files=all']);
  if (headSha !== item.gate.headSha || dirty.trim().length > 0) {
    throw new Error(`Checks are stale. Run svega task run-checks ${displayId}.`);
  }

  const prRef = item.pr !== undefined ? String(item.pr) : `work:${item.id}`;
  const summary = args.value('summary')?.trim() || item.title;
  const wtState = { ...state, root: worktreeRoot };
  const patch = await verdictPatch(
    scopedInvocation(args, { head: item.gate.headSha, base: item.gate.baseSha }),
    wtState,
  );
  const previous = findVerdict(sharedLedger.records, prRef);
  const countersign = previous?.countersign;
  const authPolicy = verdictAuthPolicy(args.env);
  const { exception } = item.gate;
  if (exception !== undefined && decision !== 'fail') {
    const { target } = exception;
    const { gate, binding } = item;
    if (target.taskId !== item.id || target.ownerId !== item.ownerId || target.baseSha !== binding.baseSha
      || target.baseSha !== gate.baseSha || target.headSha !== gate.headSha || target.treeSha !== gate.treeSha
      || target.policyHash !== gate.policyHash) {
      throw new Error(`The exception does not belong to the checked version of ${displayId}. Run svega task run-checks ${displayId}.`);
    }
    await assertExceptionTargetCurrent(args, state.repoCommonDir, item, target, state.roots);
  }
  const input = {
    prRef: previous?.prRef ?? prRef,
    ownerId: item.ownerId,
    verifierId,
    decision,
    summary,
    liveEvidence,
    gateSummary: item.gate.summary,
    ...(item.gate.testBudgetDigest === undefined ? {} : { testBudgetDigest: item.gate.testBudgetDigest }),
    ...(exception === undefined ? {} : { exception }),
    ...patch,
  };
  const approval = decision === 'fail' ? {} : { approvalId: newApprovalId(storedId) };
  const ledgerInput = {
    ...input,
    ...approval,
    ...(countersign !== undefined && hasMatchingCountersign(input, countersign) ? { countersign } : {}),
  };
  const now = new Date().toISOString();
  let writtenRecord: VerdictRecord | undefined;
  let outcome: { readonly item: WorkItem; readonly record: VerdictRecord };
  try {
    outcome = await updateWorkStore(state.storePath, async (store) => {
      const current = findWorkItemOrThrow(store, storedId);
      if (!isDeepStrictEqual(current, item)) {
        throw new Error(`Task ${displayId} changed while the review was prepared. Re-run the review command.`);
      }
      if (current.activeRun !== undefined) {
        throw new Error(`${current.id} has an active ${current.activeRun.kind} run (PID ${current.activeRun.pid}).`);
      }
      if (current.stage !== 'checks-passed') {
        throw new Error(`Task ${displayId} changed while the review was prepared. Re-run the review command.`);
      }
      const [lockedHeadSha, lockedDirty] = await Promise.all([
        resolveCommit(worktreeRoot, 'HEAD'),
        execGit(worktreeRoot, ['status', '--porcelain', '--untracked-files=all']),
      ]);
      if (lockedHeadSha !== current.gate.headSha || lockedDirty.trim().length > 0) {
        throw new Error(`Checks are stale. Run svega task run-checks ${displayId}.`);
      }

      applyVerdict(current, taskVerdictTransitionInput({
        decision,
        verifierId,
        summary,
        deltaFingerprint: patch.deltaFingerprint,
        positive: {
          prRef: input.prRef,
          headSha: input.headSha,
          patchId: input.patchId,
          recordedAt: now,
          ...approval,
        },
        scopeDecision,
      }), now);

      let record: VerdictRecord;
      try {
        record = await recordTaskVerdict(state.ledger, ledgerInput, {
          taskId: current.id,
          treeSha: current.gate.treeSha,
        }, authPolicy);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/countersign|loosening/i.test(message)) {
          throw new Error(`${message}\nnext: svega pr approve-rule-change --pr ${input.prRef}`);
        }
        throw error;
      }
      writtenRecord = record;

      const nextItem = applyVerdict(current, taskVerdictTransitionInput({
        decision,
        verifierId,
        summary,
        deltaFingerprint: patch.deltaFingerprint,
        positive: {
          prRef: record.prRef,
          headSha: record.headSha,
          patchId: record.patchId,
          recordedAt: record.recordedAt,
          ...approval,
        },
        scopeDecision,
      }), now);
      return {
        store: { ...store, updatedAt: now, items: store.items.map((entry) => entry.id === storedId ? nextItem : entry) },
        result: { item: nextItem, record },
      };
    });
  } catch (error) {
    if (writtenRecord === undefined) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    const decisionFlag = decision === 'pass-notes' ? '--pass-with-notes' : `--${decision}`;
    const scopeArgs = scopeDecision === undefined ? '' : ` --scope-target ${quoteShellArg(scopeTargetKey(scopeDecision.target))} --scope-decision ${quoteShellArg(scopeDecision.decision)} --scope-reason ${quoteShellArg(scopeDecision.reason)}`;
    const rerun = `svega task record-review ${displayId} ${decisionFlag} --by ${quoteShellArg(verifierId)} ${liveEvidence.map((e) => `--evidence ${quoteShellArg(e)}`).join(' ')}${scopeArgs}`;
    throw new Error(`Review recorded in ledger (${writtenRecord.prRef}), but task store update failed: ${detail}. Re-run: ${rerun}`);
  }
  const { item: updated, record } = outcome;

  await recordEconomicsSamples(args, state.root, [{
    runId: updated.id,
    jobId: updated.id,
    attempt: updated.history.filter(({ cause }) => cause === 'verdict').length,
    targetId: updated.ownerId,
    ...declaredSampleIdentity(updated),
    passed: decision !== 'fail',
    timestamp: now,
    ...(updated.stage === 'stopped' ? { escalatedFromTargetId: updated.ownerId } : {}),
  }]);

  const next = nextAction(
    updated,
    { worktreeExists: true, branchHeadSha: headSha, clean: true, remote: { available: true } },
    { svegaRoot },
  );
  const nextLine = next.command ?? next.action;
  const note = updated.stage === 'stopped' ? ` (stopped: ${updated.stop.reason})` : '';
  const reviewAdvice = decision === 'fail' && updated.stage !== 'stopped'
    ? repeatedReviewAdvice(updated.history)
    : undefined;
  const safeAdvice = reviewAdvice === undefined ? undefined : safeReviewAdvice(reviewAdvice);
  const adviceText = safeAdvice === undefined
    ? []
    : [
        'Review advice:',
        `  invariant: ${JSON.stringify(safeAdvice.invariant)}`,
        `  counterexample: ${JSON.stringify(safeAdvice.counterexample)}`,
        `  proposal: ${JSON.stringify(safeAdvice.proposal)}`,
      ];
  args.print(
    { item: updated, verdict: record, next, ...(safeAdvice === undefined ? {} : { reviewAdvice: safeAdvice }) },
    [
      `${formatTaskLabel(updated)} · ${formatTaskStageLabel(updated)}${note} (${decision} by ${verifierId})`,
      ...adviceText,
      `next: ${nextLine}`,
    ].join('\n'),
  );
  return 0;
}

const EXCEPTION_APPROVAL_FLAGS = ['finding', 'by', 'reason', 'proof', 'expires-at'] as const;

function exceptionApprovalArguments(args: Invocation) {
  const { positionals, tokens } = parseArgs({
    args: [...args.optionTokens], options: { ...globalOptions, ...commands.task.options },
    allowPositionals: true, strict: false, tokens: true,
  });
  const given = tokens.flatMap((token) => token.kind === 'option' ? [token.name] : []);
  const allowed: readonly string[] = [...Object.keys(globalOptions), ...EXCEPTION_APPROVAL_FLAGS];
  const unexpected = given.find((name) => !allowed.includes(name));
  if (unexpected !== undefined) throw new Error(`svega task approve-exception does not take --${unexpected}.`);
  if (positionals.length !== 2) throw new Error('svega task approve-exception takes exactly one task ID.');
  if (args.commandArgs.length > 0) throw new Error('svega task approve-exception does not take a command.');
  const single = (name: typeof EXCEPTION_APPROVAL_FLAGS[number]): string => {
    const value = args.value(name);
    if (value === undefined || value.trim() === '' || given.filter((entry) => entry === name).length !== 1) {
      throw new Error(`Provide --${name} exactly once with a value.`);
    }
    return value;
  };
  return {
    rawId: required(positionals[1], 'Task ID'),
    targetId: single('finding'),
    approval: { signedBy: single('by'), reason: single('reason'), proof: single('proof'), expiresAt: single('expires-at') },
  };
}

async function assertExceptionTargetCurrent(
  args: Invocation,
  repoCommonDir: string,
  item: WorkItem,
  target: ExceptionTarget,
  knownRoots?: readonly string[],
): Promise<void> {
  const displayId = formatTaskDisplayId(item.id);
  const { branch, baseRef, worktreeRoot: boundRoot } = item.binding;
  const worktreeRoot = realpathSync(boundRoot);
  const [topLevel, commonDir, branchRef, fastClean] = await Promise.all([
    gitWorktreeRoot(worktreeRoot).then((root) => realpathSync(root)),
    gitCommonDir(worktreeRoot),
    tryResolveSymbolicRef(worktreeRoot, 'HEAD').then((sym) =>
      sym === null ? '' : typeof sym === 'string' ? sym : execGit(worktreeRoot, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => '')),
    tryIsWorktreeCleanAtHead(worktreeRoot),
  ]);
  const dirty = fastClean === true ? ''
    : await execGit(worktreeRoot, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
  if (topLevel !== worktreeRoot || !await isSameDirectory(commonDir, repoCommonDir) || branchRef.trimEnd() !== `refs/heads/${branch}`) {
    throw new Error(`Bound worktree for ${displayId} is not on branch ${branch}.`);
  }
  if (dirty.trim().length > 0) throw new Error(`Bound worktree for ${displayId} has uncommitted or untracked changes.`);
  const headSha = await resolveCommit(worktreeRoot, 'HEAD');
  if (headSha !== target.headSha) throw new Error(`HEAD changed since the failed check on ${displayId}.`);
  const treeSha = (await tryReadLooseCommitTree(worktreeRoot, headSha))
    ?? (await execGit(worktreeRoot, ['rev-parse', '--verify', `${headSha}^{tree}`])).trim();
  if (treeSha !== target.treeSha) throw new Error(`The tree changed since the failed check on ${displayId}.`);
  const mergeBase = await resolveCommit(worktreeRoot, baseRef)
    .then(async (trunk) => (await tryFindUniqueLooseMergeBase(worktreeRoot, headSha, trunk))
      ?? execGit(worktreeRoot, ['merge-base', '--all', headSha, trunk]))
    .catch(() => '');
  if (mergeBase.trim() !== target.baseSha) {
    throw new Error(`The effective base of ${displayId} against ${baseRef} is missing, unprovable or no longer the checked base.`);
  }
  if (await computeWorktreePolicyHash(args, worktreeRoot, repoCommonDir, knownRoots) !== target.policyHash) {
    throw new Error(`The policy changed since the failed check on ${displayId}.`);
  }
}

async function workApproveException(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  const { rawId, targetId, approval } = exceptionApprovalArguments(args);
  const auth = verdictAuthPolicy(args.env);
  const item = findWorkItemOrThrow(await loadWorkStore(state.storePath), rawId);
  const receiptOf = (approved: WorkItem) => {
    const receipt = approved.history.at(-1)?.exception;
    if (receipt === undefined) throw new Error(`No exception was recorded for ${formatTaskDisplayId(approved.id)}.`);
    return receipt;
  };
  const preview = receiptOf(appendTaskException(item, targetId, approval, auth, new Date().toISOString()));
  await assertExceptionTargetCurrent(args, state.repoCommonDir, item, preview.target, state.roots);

  const approved = await updateWorkStore(state.storePath, (store) => {
    const current = findWorkItemOrThrow(store, item.id);
    if (!isDeepStrictEqual(current, item)) {
      throw new Error(`${formatTaskDisplayId(item.id)} changed while the exception was being approved. Try again.`);
    }
    const now = new Date().toISOString();
    const next = appendTaskException(current, targetId, approval, auth, now);
    return {
      store: next === current ? store : { ...store, updatedAt: now, items: store.items.map((entry) => entry.id === current.id ? next : entry) },
      result: next,
    };
  });

  const displayId = formatTaskDisplayId(approved.id);
  const exception = exceptionSummary(receiptOf(approved));
  const next = `svega task run-checks ${displayId}`;
  args.print(
    { id: approved.id, stage: approved.stage, recheckRequired: true, targetId, exception, next },
    [
      `Exception recorded for ${formatTaskLabel(approved)}. Recheck required. The check has not passed.`,
      exception,
      `next: ${next}`,
    ].join('\n'),
  );
  return 0;
}

function declaredSampleIdentity({ model, harness }: WorkItem): Pick<ModelRunSample, 'model' | 'harness'> {
  const declared = classifyTaskModel(model);
  if (declared.kind !== 'specified') return {};
  return { model: declared.id, ...(isAgentHarness(harness) ? { harness } : {}) };
}

async function resolvePrNumberForWork(
  item: WorkItem,
  cwd: string,
  ghExecutor: ReturnType<typeof makeGhExecutor>,
): Promise<number | undefined> {
  if (item.pr !== undefined) return item.pr;
  try {
    const { stdout } = await ghExecutor('gh', ['pr', 'view', item.binding.branch, '--json', 'number,state,headRefOid'], { cwd });
    const parsed: unknown = JSON.parse(stdout);
    if (isRecord(parsed) && typeof parsed.number === 'number' && Number.isSafeInteger(parsed.number) && parsed.number > 0) {
      return parsed.number;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function assessWorkLanding(
  args: Invocation,
  state: Awaited<ReturnType<typeof workState>>,
  item: Extract<WorkItem, { stage: 'review-passed' }>,
  worktreeRoot: string,
  sharedLedger: Awaited<ReturnType<typeof loadSharedVerdictLedger>>,
  mode: 'full' | 'stack',
  candidate?: { readonly items: readonly WorkItem[]; readonly prNumber: number },
) {
  const previous = candidate === undefined ? findVerdict(sharedLedger.records, item.verdict.prRef)
    : candidateVerdict(sharedLedger.records, candidate.items, candidate.prNumber, await resolveCommit(worktreeRoot, 'HEAD'));
  const trunk = await trunkSha(worktreeRoot, args.value('trunk'));
  const wtState = { ...state, root: worktreeRoot };
  const { patch, repo: wtRepo, resolved: wtResolved } = await verdictPatchWithPolicy(
    scopedInvocation(args, { head: undefined, base: undefined }),
    wtState,
    { trunk, recordedPolicyHash: previous?.policyHash, legacyRoots: sharedLedger.legacyRoots },
  );
  let impact = await evaluateTrunkImpact({
    worktreeRoot,
    baseRef: patch.baseSha,
    headRef: patch.headSha,
    trunkRef: trunk,
    rebasedCount: item.rebases,
    verdictRecord: previous,
    gateLoosening: patch.gateLoosening,
    currentHeadSha: patch.headSha,
    currentPatchId: patch.patchId,
    currentBaseSha: patch.baseSha,
    currentDeltaFingerprint: patch.deltaFingerprint,
    currentPolicyHash: patch.policyHash,
    authPolicy: verdictAuthPolicy(args.env),
    stackMode: mode === 'stack',
  });
  let budget: LandingBudget | undefined;
  if (mode === 'full' && impact.action === 'merge' && previous !== undefined && wtResolved.policy.testBudget !== undefined) {
    const auth = verdictAuthPolicy(args.env);
    const signingKey = auth.verifierSigningKey ?? auth.signingKey;
    budget = await assessLandingBudget({
      repoRoot: worktreeRoot,
      cacheRoot: resolveCacheRoot(args.env),
      baseSha: patch.baseSha,
      headSha: patch.headSha,
      trunkSha: trunk,
      ownerId: previous.ownerId,
      verifierId: previous.verifierId,
      ...(signingKey === undefined ? {} : { signingKey }),
      requireSignature: signingKey !== undefined || auth.requireSignedReceipts === true,
      policy: wtResolved.policy,
      isTrusted: (origin) => isExecutableOriginTrusted(origin, wtRepo, wtResolved),
      env: args.env,
    });
    if (budget.kind === 'blocked') {
      impact = { ...impact, action: 'blocked-no-verdict', reasons: [...impact.reasons, budget.reason] };
    }
  }
  const riskVerdict = await assessPatchRisk({
    worktreeRoot, baseSha: patch.baseSha, headSha: patch.headSha, gateLoosening: patch.gateLoosening,
    protectedPaths: wtResolved.policy.protectedPaths,
  });
  const excepted = item.gate.exception !== undefined || previous?.exception !== undefined;
  return { patch, impact, trunk, budget, riskVerdict: excepted ? manualExceptionRisk(riskVerdict) : riskVerdict };
}

function manualExceptionRisk(riskVerdict: LandingRiskVerdict): LandingRiskVerdict {
  return {
    tier: riskVerdict.tier === 'low' ? 'medium' : riskVerdict.tier,
    decision: riskVerdict.decision === 'auto-merge' ? 'human-review' : riskVerdict.decision,
    reasons: [...riskVerdict.reasons, 'policy exception allows only manual landing after human review'],
  };
}

function diagnosePinnedBaseMismatch(
  item: Extract<WorkItem, { stage: 'review-passed' }>,
  patch: { readonly baseSha: string; readonly headSha: string },
  impact: Awaited<ReturnType<typeof evaluateTrunkImpact>>,
  mode: 'full' | 'stack',
) {
  const checkedBaseSha = item.gate.baseSha;
  const landingBaseSha = patch.baseSha;
  const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  const matchesCheckedBase = (value: string) => value.toLowerCase() === checkedBaseSha.toLowerCase();
  if (mode !== 'full' || impact.action !== 'blocked-no-verdict'
    || patch.headSha !== item.gate.headSha
    || !matchesCheckedBase(item.binding.baseRef) || !matchesCheckedBase(item.binding.baseSha)
    || !fullSha.test(checkedBaseSha) || !fullSha.test(landingBaseSha)
    || checkedBaseSha.length !== landingBaseSha.length || matchesCheckedBase(landingBaseSha)) return undefined;
  return {
    kind: 'pinned-base-mismatch' as const,
    checkedBaseSha,
    landingBaseSha,
    recovery: 'Start fresh work against the current trunk, rerun checks, and obtain an independent review before merging.',
  };
}

async function workLand(
  args: Invocation,
  state: Awaited<ReturnType<typeof workState>>,
  landAction: 'check-merge' | 'merge' | 'land',
): Promise<number> {
  const rawId = required(args.positionals[1], 'Task ID');
  const stacked = args.flag('stacked');
  const { unattended } = landingFlags(args);
  const mergeCommit = args.flag('merge-commit');
  if (mergeCommit && (unattended || stacked || args.value('mode') === 'stack')) throw new Error(mergeCommitBlockedReason);
  if (!unattended && landAction === 'merge' && (stacked || args.value('mode') === 'stack')) {
    throw new Error(`svega task merge does not support --stacked. ${stackedPreviewAdvice(args, `task check-merge ${formatTaskDisplayId(rawId)}`)}`);
  }
  const mode = stacked
    ? 'stack'
    : !unattended && landAction === 'merge'
      ? 'full'
      : choose(args.value('mode') ?? 'full', ['full', 'stack'], '--mode');
  const doMerge = landAction === 'merge' || (landAction === 'land' && args.flag('merge'));

  if (doMerge && unattended) {
    const item = findWorkItemOrThrow(await loadWorkStore(state.storePath), rawId);
    if (item.stage === 'review-passed') {
      const worktreeRoot = realpathSync(item.binding.worktreeRoot);
      const sharedLedger = await loadSharedVerdictLedger(state.ledger, state.legacy);
      const { impact, riskVerdict, trunk } = await assessWorkLanding(args, state, item, worktreeRoot, sharedLedger, mode);
      if (mode === 'stack' || riskVerdict.decision !== 'auto-merge' || riskVerdict.tier !== 'low') {
        const prNumber = item.pr ?? 0;
        const blocked = await runLanding(args, { ...state, root: worktreeRoot }, {
          prNumber, mode, impact, action: 'merge', riskVerdict,
        }, item.id);
        const next = landingRecovery(args, {
          prNumber, target: `task check-merge ${formatTaskDisplayId(item.id)}`, trunkSha: trunk, mode, risk: riskVerdict,
        });
        args.print({ item, ...blocked, risk: riskVerdict, next },
          `${formatLandingReportText(blocked.impact, blocked.result)}\nnext: ${next}`);
        return 1;
      }
    }
  }

  const { store: reconciledStore, observations, sharedLedger } = await observeAndReconcileAll(args, state, { targetId: rawId, useExplicitVerdictTrunk: true });
  const item = findWorkItemOrThrow(reconciledStore, rawId);
  const storedId = item.id;
  const displayId = formatTaskDisplayId(storedId);
  const checkTarget = `task check-merge ${displayId}`;
  if (item.stage !== 'review-passed') {
    const fix = item.stage === 'checks-passed'
      ? `Run svega task record-review ${displayId} first.`
      : item.stage === 'in-progress'
        ? `Run svega task run-checks ${displayId}, then svega task record-review ${displayId}.`
        : item.stage === 'created' && item.kind === 'bug'
          ? `Run svega task reproduce ${displayId} -- <failing command> first.`
          : 'Run svega task status.';
    const error = `Cannot ${doMerge ? 'merge' : 'check merge for'} ${displayId} in stage ${item.stage}.`;
    if (unattended) {
      const retry = unresolvedCheckCommand(args, checkTarget);
      const next = `${fix} Verify the reviewed candidate with svega pr verify-features before retrying${retry === undefined ? '.' : ` with: ${retry}`}`;
      const impact = { action: 'blocked-no-verdict', reasons: [error] };
      const result = doMerge ? { result: { status: 'blocked', reason: error } } : {};
      args.print({ item, impact, ...result, next }, `${error}\nnext: ${next}`);
      return 1;
    }
    throw new Error(`${error} ${fix}`);
  }

  const worktreeRoot = realpathSync(item.binding.worktreeRoot);
  const ghExecutor = makeGhExecutor(args.env, args.io.workExecutor);
  const prNumber = await resolvePrNumberForWork(item, worktreeRoot, ghExecutor);
  if (prNumber === undefined) {
    const nextLine = isCommandSafeRef(item.binding.branch)
      ? `gh pr create --head ${item.binding.branch}` : 'open a pull request for the task branch';
    args.print({ id: storedId, error: `No pull request found for branch ${item.binding.branch}.`, next: nextLine },
      `No pull request found for branch ${item.binding.branch}.\nnext: ${nextLine}`);
    return 1;
  }

  const { patch, impact: assessed, riskVerdict, trunk, budget } = await assessWorkLanding(args, state, item, worktreeRoot, sharedLedger, mode,
    unattended ? { items: reconciledStore.items, prNumber } : undefined);
  const { impact, result, attemptHold } = await runLanding(args, { ...state, root: worktreeRoot }, {
    prNumber, mode, impact: assessed, action: doMerge ? 'merge' : 'check', riskVerdict,
    ...(budget?.kind === 'valid' ? { budgetCurrent: budget.budgetCurrent } : {}),
  }, item.id);
  const checkCommand = landingCheckCommand(args, checkTarget, trunk);
  const attemptNext = attemptHold === undefined ? undefined : attemptHoldNext(attemptHold, 'svega task status', checkCommand);
  const baseMismatch = diagnosePinnedBaseMismatch(item, patch, impact, mode);
  const recovery = baseMismatch !== undefined ? undefined : landingBudgetRecovery(args, {
    budget, result, mode, prNumber, reviewRef: item.verdict.prRef, target: ['task', 'check-merge', displayId],
    cwd: worktreeRoot, patch, trunkSha: trunk,
  });
  const baseMismatchText = baseMismatch === undefined ? ''
    : `\nPinned review base mismatch:\n- Checked base: ${baseMismatch.checkedBaseSha}\n- Landing base: ${baseMismatch.landingBaseSha}\n- Recovery: ${baseMismatch.recovery}`;

  if (result === undefined) {
    const seen = observations[storedId] ?? { worktreeExists: true, branchHeadSha: patch.headSha, clean: true, remote: { available: true } };
    const requestedTrunk = args.value('trunk') ?? item.binding.baseRef;
    const next = nextAction({ ...item, pr: prNumber }, seen, {
      svegaRoot, trunkRef: isCommandSafeRef(requestedTrunk) ? requestedTrunk : trunk, landingAction: impact.action,
    });
    if (attemptHold !== undefined && attemptNext !== undefined) {
      const { held, detail, text } = attemptHoldPreview(impact, attemptHold, prNumber, attemptNext);
      args.print({ item, prNumber, impact: held, ...detail, risk: riskVerdict }, text);
      return 1;
    }
    if (mode === 'full' && impact.action === 'merge') {
      const preview = await previewMergeWithRequiredCi(worktreeRoot, prNumber, impact, args.env, args.io.workExecutor);
      if (preview.hold !== undefined) {
        const nextLine = `${mergeHoldMessage(preview.hold)}; then run ${checkCommand}`;
        const report = formatLandingReportText(impact).replace(/^Trunk impact: merge$/m, 'Trunk impact: hold-required-ci');
        args.print({ item, prNumber, impact: preview.impact, risk: riskVerdict, hold: preview.hold, next: nextLine },
          `${report}\nRisk: ${riskVerdict.tier} (${riskVerdict.decision}) — ${riskVerdict.reasons.join('; ')}\nRequired CI: ${mergeHoldMessage(preview.hold)}\nnext: ${nextLine}`);
        return 1;
      }
    }
    const nextLine = baseMismatch !== undefined
      ? baseMismatch.recovery
      : recovery !== undefined
      ? recovery.next
      : unattended && impact.action !== 'merge'
      ? landingRecovery(args, { prNumber, target: checkTarget, trunkSha: trunk, mode, risk: riskVerdict })
      : mode === 'stack' && impact.action === 'merge'
        ? `merge the parent PR, then run ${checkCommand}`
        : impact.action === 'merge'
          ? landingMergeCommand(args, displayId, trunk)
          : next.command === `svega ${checkTarget}` ? checkCommand : (next.command ?? next.action);
    const header = mode === 'stack' && impact.action === 'merge' ? 'Review valid for dependent PR.\n' : '';
    const riskLine = `Risk: ${riskVerdict.tier} (${riskVerdict.decision}) — ${riskVerdict.reasons.join('; ')}`;
    args.print({ item, prNumber, impact, risk: riskVerdict, ...(baseMismatch === undefined ? {} : { baseMismatch }), ...recovery, next: nextLine },
      `${header}${formatLandingReportText(impact)}${baseMismatchText}\n${riskLine}\nnext: ${nextLine}`);
    return impact.action === 'merge' ? 0 : 1;
  }

  const now = new Date().toISOString();
  if (result.status === 'merged') {
    let confirmed = false;
    let mergeCommitSha: string | undefined;
    let mergedAt = result.mergedAt;
    try {
      const { stdout } = await ghExecutor('gh', ['pr', 'view', String(prNumber), '--json', 'state,mergedAt,mergeCommit'], { cwd: worktreeRoot });
      const view: unknown = JSON.parse(stdout);
      if (isRecord(view) && view.state === 'MERGED') {
        confirmed = true;
        if (typeof view.mergedAt === 'string' && Number.isFinite(Date.parse(view.mergedAt))) {
          mergedAt = view.mergedAt;
        }
        if (isRecord(view.mergeCommit) && typeof view.mergeCommit.oid === 'string' && view.mergeCommit.oid.trim()) {
          mergeCommitSha = view.mergeCommit.oid.trim();
        }
      }
    } catch {
      confirmed = false;
    }
    if (!confirmed) {
      const nextLine = 'svega task status';
      const reason = 'GitHub did not confirm the merge.';
      args.print({ item, impact, result: { status: 'unconfirmed', reason }, risk: riskVerdict, error: reason, next: nextLine },
        `${reason}\nnext: ${nextLine}`);
      return 1;
    }
    const landing = {
      prNumber,
      mode,
      source: 'github' as const,
      ...(mergeCommitSha === undefined ? {} : { mergeCommitSha }),
      mergedAt,
    };
    const updated = await updateWorkStore(state.storePath, (store) => {
      const current = findWorkItemOrThrow(store, storedId);
      const observed = {
        ...applyLanding(item, landing, current.updatedAt),
        history: [...item.history, { at: current.updatedAt, from: 'review-passed', to: 'merged', cause: 'observed' }],
      };
      if (mergeCommitSha !== undefined && isDeepStrictEqual(current, observed)) {
        return { store, result: current };
      }
      const nextItem = applyLanding(current, landing, now);
      return {
        store: { ...store, updatedAt: now, items: store.items.map((entry) => entry.id === storedId ? nextItem : entry) },
        result: nextItem,
      };
    });
    if (updated.binding.ownership === 'vega') {
      const fastClean = await tryIsWorktreeCleanAtHead(worktreeRoot);
      const dirty = fastClean === true ? '' : fastClean === false ? 'dirty'
        : (await execGit(worktreeRoot, ['status', '--porcelain', '--untracked-files=all']).catch(() => 'dirty')).trim();
      if (dirty.length === 0) {
        await removeIsolatedWorktree({
          repoRoot: state.root,
          worktreeRoot,
          jobId: basename(worktreeRoot),
          branch: updated.binding.branch,
          baseSha: updated.binding.baseSha,
        }, { deleteBranch: false }).catch(() => undefined);
      }
    }
    const nextLine = 'svega task status';
    args.print({ item: updated, impact, result, risk: riskVerdict, next: nextLine }, `${formatLandingReportText(impact, result)}\nnext: ${nextLine}`);
    return 0;
  }

  if (result.status === 'queued' || result.status === 'pending-auto-merge') {
    const updated = await updateWorkStore(state.storePath, (store) => {
      const current = findWorkItemOrThrow(store, storedId);
      const nextItem = markLandingPending(current, result.status, now);
      return {
        store: { ...store, updatedAt: now, items: store.items.map((entry) => entry.id === storedId ? nextItem : entry) },
        result: nextItem,
      };
    });
    const nextLine = 'svega task status';
    args.print({ item: updated, impact, result, risk: riskVerdict, next: nextLine }, `${formatLandingReportText(impact, result)}\nnext: ${nextLine}`);
    return 0;
  }

  if (result.status === 'verified') {
    const nextLine = `merge the parent PR before merging ${displayId}`;
    args.print({ item, impact, result, risk: riskVerdict, next: nextLine }, `Review valid for dependent PR.\n${formatLandingReportText(impact, result)}\nnext: ${nextLine}`);
    return 0;
  }

  const nextLine = baseMismatch?.recovery ?? recovery?.next ?? attemptNext ?? (unattended && result.status === 'blocked'
    ? landingRecovery(args, { prNumber, target: checkTarget, trunkSha: trunk, mode, risk: riskVerdict }) : 'svega task status');
  const shown = landingResultForDisplay(args, result, recovery);
  args.print({ item, impact, result: shown, risk: riskVerdict, ...(baseMismatch === undefined ? {} : { baseMismatch }), ...recovery, next: nextLine },
    `${formatLandingReportText(impact, shown)}${baseMismatchText}\nnext: ${nextLine}`);
  return 1;
}

async function workStop(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  const rawId = required(args.positionals[1], 'Task ID');
  const rawReason = required(args.value('reason'), '--reason');
  const decodedReason = decodeStopReason(rawReason);
  if (decodedReason === undefined || decodedReason === 'retry-limit-reached') {
    throw new Error('--reason must be one of cannot-reproduce, expected-behavior, high-risk, user-requested-stop');
  }
  const reason = decodedReason;
  const note = args.value('note') ?? '';
  const now = new Date().toISOString();
  const { stopped, claimed } = await updateWorkStore(state.storePath, (store) => {
    const current = findWorkItemOrThrow(store, rawId);
    const storedId = current.id;
    const nextItem = stopWork(current, reason, note, now);
    return {
      store: { ...store, updatedAt: now, items: store.items.map((entry) => entry.id === storedId ? nextItem : entry) },
      result: { stopped: nextItem, claimed: clearStaleActiveRun(current).activeRun !== undefined },
    };
  });

  let keptWorktree: string | undefined;
  let unconfirmedWorktree: string | undefined;
  if (stopped.binding.ownership === 'vega') {
    const wtRoot = stopped.binding.worktreeRoot;
    const [headSha, fastClean] = await Promise.all([
      resolveCommit(wtRoot, 'HEAD').catch(() => ''),
      tryIsWorktreeCleanAtHead(wtRoot),
    ]);
    const dirty = fastClean === true ? '' : fastClean === false ? 'dirty'
      : await execGit(wtRoot, ['status', '--porcelain', '--untracked-files=all']).catch(() => 'dirty');
    if (!claimed && headSha === stopped.binding.baseSha && dirty.trim().length === 0) {
      await removeIsolatedWorktree({
        repoRoot: state.root,
        worktreeRoot: wtRoot,
        jobId: basename(wtRoot),
        branch: stopped.binding.branch,
        baseSha: stopped.binding.baseSha,
      }, { deleteBranch: false }).catch(() => undefined);
      try {
        if (lstatSync(wtRoot, { throwIfNoEntry: false }) !== undefined) keptWorktree = wtRoot;
      } catch {
        unconfirmedWorktree = wtRoot;
      }
    } else {
      keptWorktree = wtRoot;
    }
  }

  const lines = [
    `${formatTaskLabel(stopped)} · Stopped (${reason})`,
    ...(keptWorktree === undefined ? [] : [`Kept worktree: ${keptWorktree}`]),
    ...(unconfirmedWorktree === undefined ? [] : [`Could not confirm worktree removal: ${unconfirmedWorktree}`]),
    'next: svega task status',
  ];
  args.print({
    item: stopped,
    ...(keptWorktree === undefined ? {} : { keptWorktree }),
    ...(unconfirmedWorktree === undefined ? {} : { unconfirmedWorktree }),
    next: 'svega task status',
  }, lines.join('\n'));
  return 0;
}

async function workStatus(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  const { store, observations, changes, remote, now } = await observeAndReconcileAll(args, state);
  const open = store.items.filter(isOpenWorkItem);
  const stuck: Record<string, readonly string[]> = {};
  for (const item of open) {
    const seen = observations[item.id];
    if (seen !== undefined) {
      const findings = stuckFindings(item, seen, now);
      if (findings.length > 0) stuck[item.id] = findings;
    }
  }
  const repo = await repository(args, state.root, undefined, undefined, { root: state.root, roots: state.roots }).catch(() => undefined);
  const recurring = repo === undefined
    ? []
    : await mineMistakeClasses({
        worktreeRoot: repo.root,
        cachePaths: resolveCachePaths(repo.stack, computeWorktreeId(repo.root), args.env),
        lookbackCommits: 100,
        minOccurrences: 2,
      }).catch(() => []);
  const legacyFleet = await readFleetItemsReadOnly(args, state).catch(() => []);
  const legacyFleetOpenCount = legacyFleet.filter(({ stage }) => stage !== 'merged' && stage !== 'stopped' && stage !== 'failed').length;
  const metrics = computeWorkMetrics(store.items, now);
  const text = formatWorkStatusText({
    items: store.items,
    observations,
    changes,
    stuck,
    recurring,
    metrics,
    remote,
    legacyFleetOpenCount,
    now,
  });
  args.print({ items: store.items, observed: observations, stuck, recurring, metrics, remote }, text);
  return 0;
}

async function workNext(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  const { store, observations, discoveredTrunk, sharedLedger, grouped } = await observeAndReconcileAll(args, state);
  const open = store.items.filter(isOpenWorkItem);
  const actions: WorkNext[] = [];
  for (const item of open) {
    const seen = observations[item.id];
    if (seen === undefined) {
      actions.push({
        id: item.id,
        title: item.title,
        stage: item.stage,
        stageLabel: formatTaskStageLabel(item),
        actor: 'none',
        action: 'task state changed during observation; retry svega task next',
      });
      continue;
    }
    const verifySurface = item.stage === 'checks-passed' ? await resolveVerifySurface(args, item.binding.worktreeRoot, state.roots) : undefined;
    let outcome: { readonly action: LandingAction } | { readonly error: unknown } | undefined;
    let requiredCi: Awaited<ReturnType<typeof readPrRequiredCi>> | undefined;
    if (
      item.stage === 'review-passed'
      && item.landingPending === undefined
      && seen.worktreeExists
      && seen.clean === true
      && (item.pr !== undefined || (seen.remote.available && seen.remote.pr !== undefined))
    ) {
      try {
        const wtRoot = realpathSync(item.binding.worktreeRoot);
        const previous = findVerdict(sharedLedger.records, item.verdict.prRef);
        const trunk = await trunkSha(wtRoot, undefined);
        const patch = await verdictPatch(
          scopedInvocation(args, { head: undefined, base: undefined }),
          { ...state, root: wtRoot },
          { trunk, recordedPolicyHash: previous?.policyHash, legacyRoots: sharedLedger.legacyRoots },
        );
        const impact = await evaluateTrunkImpact({
          worktreeRoot: wtRoot,
          baseRef: patch.baseSha,
          headRef: patch.headSha,
          trunkRef: trunk,
          rebasedCount: item.rebases,
          verdictRecord: previous,
          gateLoosening: patch.gateLoosening,
          currentHeadSha: patch.headSha,
          currentPatchId: patch.patchId,
          currentBaseSha: patch.baseSha,
          currentDeltaFingerprint: patch.deltaFingerprint,
          currentPolicyHash: patch.policyHash,
          authPolicy: verdictAuthPolicy(args.env),
          stackMode: false,
        });
        outcome = { action: impact.action };
        const prNumber = item.pr ?? (seen.remote.available ? seen.remote.pr?.number : undefined);
        const refs = impact.evaluatedRefs;
        if (impact.action === 'merge' && prNumber !== undefined && refs !== undefined && refs.head.length > 0 && refs.trunk.length > 0) {
          const held = findLandingAttempt(state.evidenceDir, { prNumber, headSha: refs.head }, store.items, item.id);
          if (held !== undefined) {
            actions.push({ id: item.id, title: item.title, stage: item.stage, stageLabel: formatTaskStageLabel(item),
              actor: 'none', action: landingAttemptReason(held, prNumber), command: 'svega task status' });
            continue;
          }
          requiredCi = await readWorkPrRequiredCi(wtRoot, prNumber, refs.head, refs.trunk, args.env, args.io.workExecutor);
        }
      } catch (error) {
        outcome = { error };
      }
    }
    let action = projectSplitNextAction(store, item, nextActionAfterImpact(item, seen, {
      svegaRoot,
      ...(discoveredTrunk === undefined || discoveredTrunk === `refs/heads/${item.binding.branch}` ? {} : { trunkRef: discoveredTrunk }),
      ...(verifySurface === undefined ? {} : { verifySurface }),
      ...(requiredCi === undefined ? {} : { requiredCi }),
    }, outcome));
    if (item.stage === 'checks-passed' && action.actor === 'verifier' && Object.hasOwn(item.gate, 'scopeReview')) {
      try {
        const kickoff = await projectScopeReviewKickoff(item, action.kickoff ?? '');
        const command = scopeReviewCommand(item);
        action = kickoff === undefined || command === undefined ? scopeReviewHold(action) : { ...action, kickoff, command };
      } catch {
        action = scopeReviewHold(action);
      }
    }
    const createsPr = grouped && item.stage === 'review-passed' && item.landingPending === undefined && item.pr === undefined;
    actions.push((action.actor === 'lander' || createsPr) && !seen.remote.available
      ? { id: item.id, title: item.title, stage: item.stage, stageLabel: formatTaskStageLabel(item), actor: 'none', action: 'remote pull request state is unavailable; retry svega task next' }
      : action);
  }
  args.print(actions, formatWorkNextText(actions));
  return 0;
}

async function workPlanWaves(args: Invocation): Promise<number> {
  const source = required(args.value('tasks'), '--tasks');
  const text = source === '-'
    ? await readStreamText(args.io.stdin ?? process.stdin)
    : await readFile(resolve(args.cwd, source), 'utf8');
  const waves = partitionTaskWaves(parseWaveTasks(text));
  const lines = waves.map(({ waveIndex, tasks }) => `Wave ${waveIndex + 1}: ${tasks.map(({ id }) => id).join(', ')}`);
  args.print({ waves }, lines.join('\n') || 'No tasks to plan');
  return 0;
}

async function workPlanNext(args: Invocation): Promise<number> {
  if (args.positionals.length !== 1 || args.positionals[0] !== 'plan-next' || !args.flag('json')) {
    throw new Error('Usage: svega task plan-next --json');
  }
  if (args.io.stdin === undefined && process.stdin.isTTY) throw new Error('plan-next requires JSON on stdin.');
  const text = await readStreamText(args.io.stdin ?? process.stdin);
  if (text.trim() === '') throw new Error('Missing JSON on stdin.');
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new Error('Invalid JSON on stdin.');
  }
  let plan: ReturnType<typeof planNextRound>;
  try {
    plan = planNextRound(value);
  } catch {
    throw new Error('Invalid round snapshot.');
  }
  args.print(plan);
  return 0;
}

async function workCheckWorker(args: Invocation): Promise<number> {
  const [, taskId, workerId, file, ...extra] = args.positionals;
  if (taskId === undefined || workerId === undefined || file === undefined || extra.length > 0 || args.commandArgs.length > 0) {
    throw new Error('task check-worker takes exactly three operands: <task-id> <worker-id> <observation-file>');
  }
  const { tokens } = parseArgs({ args: [...args.optionTokens], options: globalOptions, allowPositionals: true, tokens: true });
  const names = tokens.flatMap((token) => token.kind === 'option' ? [token.name] : []);
  const repeatedName = names.find((name, index) => names.indexOf(name) !== index);
  if (repeatedName !== undefined) throw new Error(`--${repeatedName} may be given only once`);
  const { storePath } = await workState(args);
  const { model, harness, binding } = findWorkItemOrThrow(await loadWorkStore(storePath), taskId);
  const raw = await readObservationFile(resolve(args.cwd, file)).catch(() => {
    throw new Error('Could not read the observation file.');
  });
  const observation = parseUniqueObservationJson(raw);
  if (!observation.ok) throw new Error('The observation file must be JSON with unique keys and exact numbers.');
  const identity: WorkerIdentity = model === undefined || harness === undefined || !isAgentHarness(harness)
    ? { kind: 'unverified', reason: 'request' }
    : reconcileWorkerIdentity({ harness, model, workerId, worktree: binding.worktreeRoot }, observation.value);
  args.print(identity, identity.kind === 'matched'
    ? `matched: ${identity.model} (${identity.harness})`
    : `unverified: ${identity.reason}`);
  return identity.kind === 'matched' ? 0 : 1;
}

function dispatchText(repo: string, state: Awaited<ReturnType<typeof loadDispatch>>): string {
  if (state === undefined) return `Dispatch ${repo}: no state`;
  return [`Dispatch ${repo} · generation ${state.generation}`,
    ...state.requests.map((request) => `  ${request.status}`),
  ].join('\n');
}

function validateDispatchInvocation(args: Invocation): boolean {
  if (args.positionals.length !== 1 || args.commandArgs.length > 0) {
    throw new Error('task dispatch accepts no positional or command payload');
  }
  let actionCount = 0;
  const tokens = args.optionTokens;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token === 'dispatch') {
      continue;
    } else if (token === '--action') {
      actionCount++;
      if (tokens[index + 1] !== '-') throw new Error('task dispatch --action accepts only -');
      index++;
    } else if (token.startsWith('--action=')) {
      actionCount++;
      if (token.slice('--action='.length) !== '-') throw new Error('task dispatch --action accepts only -');
    } else if (token === '--json' || token === '--help' || token === '-h') {
      continue;
    } else if (token === '--cwd' || token === '--home') {
      index++;
    } else if (token.startsWith('--cwd=') || token.startsWith('--home=')) {
      continue;
    } else {
      throw new Error(`Unsupported task dispatch argument: ${token.split('=')[0]}`);
    }
  }
  if (actionCount > 1) throw new Error('--action may be given only once');
  return actionCount === 1;
}

async function workDispatch(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  const mutating = validateDispatchInvocation(args);
  const repo = basename(state.repoCacheRoot);
  if (!mutating) {
    const dispatchState = await loadDispatch(state.evidenceDir, repo);
    args.print({ repo, state: dispatchState ?? null }, dispatchText(repo, dispatchState));
    return 0;
  }
  const text = await readStreamText(args.io.stdin ?? process.stdin);
  const action = parseDispatchAction(text);
  const result = await updateDispatch({
    evidenceDir: state.evidenceDir,
    repo,
    action,
    verifyTarget: (request) => verifyDispatchTarget(state.root, state.storePath, request),
  });
  args.print({ repo, changed: result.changed, state: result.state }, dispatchText(repo, result.state));
  return 0;
}

async function workSplit(args: Invocation, state: Awaited<ReturnType<typeof workState>>): Promise<number> {
  return runTaskSplit(
    {
      cwd: args.cwd,
      positionals: args.positionals,
      commandArgs: args.commandArgs,
      value: (name) => args.value(name),
      flag: (name) => args.flag(name),
      readStdin: () => readStreamText(args.io.stdin ?? process.stdin),
      print: (data, text) => args.print(data, text),
    },
    {
      storePath: state.storePath,
      reconcileTarget: async (rawId) => (await observeAndReconcileAll(args, state, { skipRemote: true, targetId: rawId })).store,
      resolveBase: (explicitRef) => resolveWorkBase(state.root, explicitRef),
      resolveExternalBinding: (requestedWorktree, requestedBranch, baseRef, baseSha) =>
        resolveExternalWorkBinding(state.root, args.cwd, requestedWorktree, requestedBranch, baseRef, baseSha),
      createWorktree: ({ jobId, baseSha, branch }) => createIsolatedWorktree({
        repoRoot: state.root,
        cacheRoot: state.repoCacheRoot,
        jobId,
        baseRef: baseSha,
        ...(branch === undefined ? {} : { branch }),
      }),
      removeWorktree: (isolated, deleteBranch) => removeIsolatedWorktree(isolated, { deleteBranch }),
    },
  );
}

async function work(args: Invocation): Promise<number> {
  const rawAction = args.positionals[0] ?? 'status';
  const actionMap: Readonly<Record<string, 'add' | 'reproduce' | 'run-checks' | 'record-review' | 'split' | 'approve-exception' | 'check-merge' | 'merge' | 'land' | 'stop' | 'status' | 'next' | 'plan-waves' | 'plan-next' | 'check-worker' | 'dispatch' | TaskRecordAction>> = {
    add: 'add',
    reproduce: 'reproduce',
    repro: 'reproduce',
    'run-checks': 'run-checks',
    gate: 'run-checks',
    'record-review': 'record-review',
    verdict: 'record-review',
    split: 'split',
    'approve-exception': 'approve-exception',
    'check-merge': 'check-merge',
    merge: 'merge',
    land: 'land',
    stop: 'stop',
    status: 'status',
    next: 'next',
    'plan-waves': 'plan-waves',
    'plan-next': 'plan-next',
    'check-worker': 'check-worker',
    dispatch: 'dispatch',
    intervention: 'intervention',
    'record-regression': 'record-regression',
    regressions: 'regressions',
  };
  const action = Object.hasOwn(actionMap, rawAction) ? actionMap[rawAction] : undefined;
  if (action === undefined) {
    throw new Error('Task action must be one of add, reproduce, run-checks, record-review, split, approve-exception, check-merge, merge, stop, status, next, plan-waves, plan-next, check-worker, dispatch, intervention, record-regression, regressions');
  }
  if (action === 'plan-waves') return workPlanWaves(args);
  if (action === 'plan-next') return workPlanNext(args);
  if (action === 'check-worker') return workCheckWorker(args);
  if (action === 'add') {
    required(args.positionals[1], 'Task title');
    if (args.flag('bug') && args.flag('change')) throw new Error('Choose either --bug or --change');
    const model = args.value('model');
    const harness = args.value('harness');
    requireTaskIdentity({
      ...(model === undefined ? {} : { model }),
      ...(harness === undefined ? {} : { harness }),
    });
  } else if (action === 'run-checks') {
    required(args.positionals[1], 'Task ID');
    declaredRetryIdentity(args);
  } else if (action === 'split') {
    required(args.positionals[1], 'Task ID');
    required(args.value('children'), '--children');
  }
  const state = await workState(args);
  if (action === 'dispatch') return workDispatch(args, state);
  if (action === 'intervention' || action === 'record-regression' || action === 'regressions') return runTaskRecords(action, args, state);
  switch (action) {
    case 'add': return workAdd(args, state);
    case 'reproduce': return workRepro(args, state);
    case 'run-checks': return workGate(args, state);
    case 'record-review': return workVerdict(args, state);
    case 'split': return workSplit(args, state);
    case 'approve-exception': return workApproveException(args, state);
    case 'check-merge': return workLand(args, state, 'check-merge');
    case 'merge': return workLand(args, state, 'merge');
    case 'land': return workLand(args, state, 'land');
    case 'stop': return workStop(args, state);
    case 'status': return workStatus(args, state);
    case 'next': return workNext(args, state);
  }
}

async function isRegisteredPack(args: Invocation, root: string, manifestPath: string): Promise<boolean> {
  const registrations = await loadPackRegistry(join(args.configDir, 'packs.json'));
  const paths = await Promise.all(registrations.map(({ source }) => {
    const parsed = parsePackSource(source, root);
    return parsed.kind === 'file' || parsed.kind === 'in-repo' ? realpath(parsed.path).catch(() => undefined) : undefined;
  }));
  return paths.includes(manifestPath) || paths.includes(dirname(manifestPath));
}

async function evolve(args: Invocation): Promise<number> {
  const action = choose(args.positionals[0] ?? 'mine', ['mine', 'apply', 'audit-prose'], 'Evolve action');
  const repo = await repository(args);
  const { root } = repo;
  if (action === 'audit-prose') {
    const { policy } = await resolvePolicy(args, repo);
    const findings = await auditRedundantProse({ worktreeRoot: root, policy });
    const lines = findings.map(({ file, line, text, alreadyEnforcedBy }) => `${file}:${line} — ${text} [${alreadyEnforcedBy}]`);
    args.print(findings, lines.join('\n') || 'No redundant instruction lines found.');
    return 0;
  }
  const cachePaths = resolveCachePaths(repo.stack, computeWorktreeId(root), args.env);
  await assertOutsideWorktree(root, cachePaths.rootDir, join(resolveOutcomeDir(cachePaths), 'trail.jsonl'));
  const mining = {
    worktreeRoot: root, cachePaths,
    lookbackCommits: integer(args.value('lookback') ?? '100', '--lookback'),
    minOccurrences: integer(args.value('min-occurrences') ?? '2', '--min-occurrences', 1),
  };
  if (action === 'mine') {
    const format = choose(args.value('format') ?? 'text', ['text', 'markdown'], '--format');
    const { policy } = await resolvePolicy(args, repo);
    const report = await buildEvolveReport({ ...mining, policy });
    args.print(report, format === 'markdown' ? formatEvolveReportMarkdown(report) : formatEvolveReportText(report));
    return 0;
  }
  const pack = resolve(args.cwd, required(args.value('rules-file') ?? args.value('pack'), '--rules-file'));
  const path = await realpath(statSync(pack).isDirectory() ? join(pack, 'svega-pack.json') : pack);
  const dryRun = args.flag('dry-run');
  const ids = args.value('ids')?.split(',').map((id) => required(id.trim(), 'Rule ID'));
  const classes = await mineMistakeClasses(mining);
  const lockDir = join(cachePaths.rootDir, 'locks');
  const lockName = `evolve-pack-${computeWorktreeId(path)}`;
  if (!dryRun) await assertOutsideWorktree(root, path, lockDir, join(lockDir, `${lockName}.lock`));
  const lock = dryRun ? undefined : await acquireLock(lockDir, lockName);
  try {
    const manifest = validatePolicyPack(await readJsonIfExists(path));
    const result = applyEvolvedRulesToPack(manifest, classes, ids);
    const writesPack = !dryRun && result.addedRuleIds.length > 0;
    const repinRequired = writesPack && await isRegisteredPack(args, root, path);
    if (writesPack) await writeJsonAtomic(path, result.manifest);
    const lines = result.addedRuleIds.map((id) => `- ${id}`);
    if (repinRequired) lines.push('Review the rule file changes, then run svega pack sync --update-all-checksums to refresh saved checksums.');
    args.print({ path, dryRun, ...result, ...(repinRequired ? { repinRequired } : {}) }, lines.length === 0
      ? 'No new rules to apply.' : [`${dryRun ? 'Would add rules to' : 'Added rules to'} ${path}`, ...lines].join('\n'));
    return 0;
  } finally {
    if (lock !== undefined) await releaseLock(lock);
  }
}

async function loadJobs(args: Invocation, repo: Repository, operand?: string, useCandidates = false): Promise<readonly AgentJobSpec[]> {
  const manifest = args.value('jobs') ?? operand;
  if (manifest !== undefined) return parseJobsManifest(await readFile(resolve(args.cwd, manifest), 'utf8'));
  const prompt = args.value('prompt');
  if (prompt !== undefined) return [{ id: args.value('job-id') ?? 'job', role: args.value('role') ?? 'implement', prompt }];
  if (useCandidates) {
    return (await loadCandidates(outcomeDir(args, repo)))
      .filter((candidate) => !('requiresHumanApproval' in candidate) || candidate.requiresHumanApproval !== true).map(({ id, prompt, role, cwd }) =>
      ({ id, role: role ?? 'implement', prompt, ...(cwd === undefined ? {} : { cwd }) }));
  }
  throw new Error('Provide --jobs <manifest> or --prompt <text>');
}

function commandExecutor(env: NodeJS.ProcessEnv) {
  return ({ command, args, cwd, stdin, env: extraEnv }: HarnessCommandSpec & { readonly env?: NodeJS.ProcessEnv }) =>
    new Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>((done) => {
      const childEnv = withoutReceiptSigningKeys({ ...env, ...extraEnv, NODE_TEST_CONTEXT: undefined });
      const launch = resolveCommandLaunch(command, args, childEnv, cwd);
      const child = execFile(launch.command, launch.args, {
        cwd, env: childEnv,
        ...MISSION_PROCESS_LIMITS,
        windowsVerbatimArguments: launch.windowsVerbatimArguments ?? false,
      }, (error, stdout, stderr) => {
        const exitCode = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        done({ exitCode, stdout, stderr: stderr || error?.message || '' });
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(stdin);
    });
}

function gateVerifier(args: Invocation, approvalRoot: string) {
  return async ({ worktreePath, baseSha }: { readonly worktreePath: string; readonly baseSha: string }) => {
    const report = await gate(args, worktreePath, baseSha, false, [], undefined, approvalRoot);
    return { passed: report.status === 'pass', summary: formatGateReportText(report), checks: report.checks };
  };
}

async function resolveMissionJobPolicy(args: Invocation, source: Repository, worktreePath: string, forPreparation = false) {
  if (!isInside(worktreePath, await prospectivePath(join(worktreePath, '.svega.json')))) {
    throw new Error('Mission repository overlay must stay inside the job worktree');
  }
  const repo = await repository(args, worktreePath, source.root);
  const resolved = await resolvePolicy(args, repo, undefined, { source, forPreparation });
  return { repo, resolved };
}

function missionTestRunner(args: Invocation, source: Repository, nativeEnvironment?: NodeJS.ProcessEnv) {
  return async (worktreePath: string, mode: TestRunMode, requireConfigured?: boolean) => {
    const { repo, resolved } = await resolveMissionJobPolicy(args, source, worktreePath);
    if (!Object.hasOwn(resolved.policy.tests, mode)) {
      const required = requireConfigured ?? Object.hasOwn((await resolvePolicy(args, source)).policy.tests, mode);
      if (!required) {
        if (args.value('svega-bin') !== undefined) return undefined;
        try {
          return await executeTestMode(args, repo, mode, {
            resolved, sourceRoot: source.root, nativeLimits: MISSION_PROCESS_LIMITS,
            ...(nativeEnvironment === undefined ? {} : { nativeEnvironment }),
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { exitCode: 1, stdout: '', stderr: `svega: ${msg}\n` };
        }
      }
    }
    return executeTestMode(args, repo, mode, { requireConfigured: true, resolved, sourceRoot: source.root });
  };
}

function missionWorkflowAuthorization(args: Invocation, source: Repository): NonNullable<MissionGateOptions['authorizeWorkflows']> {
  return async (job, workflows) => {
    const { repo, resolved } = await resolveMissionJobPolicy(args, source, job.worktreePath);
    const trusted = workflows.every((command) => resolved.policy.workflows.some((item) =>
      item.id === command.id && item.stage === command.stage && item.command === command.command
      && isExecutableOriginTrusted(item.origin, repo, resolved, source.root)));
    return trusted ? 'trusted' : 'untrusted';
  };
}

function missionSamples(report: MissionReport, targets: readonly AgentTarget[]): readonly ModelRunSample[] {
  const models = new Map(targets.map(({ id, model }) => [id, model]));
  const timestamp = new Date().toISOString();
  return report.jobs.flatMap(({ jobId, attempts }) =>
    attempts.map(({ round, builderTargetId, approved }, index) => {
      const previous = attempts[index - 1]?.builderTargetId;
      const model = models.get(builderTargetId);
      return {
        ...(model === undefined ? {} : { model }),
        runId: report.runId, jobId, attempt: round, targetId: builderTargetId, passed: approved, timestamp,
        ...(previous === undefined || previous === builderTargetId ? {} : { escalatedFromTargetId: previous }),
      };
    }));
}

function missionSchedule(jobs: readonly AgentJobSpec[]) {
  const declared = (field: 'ownedPaths' | 'dependsOn' | 'features' | 'resources') => Object.fromEntries(jobs.flatMap((job) => {
    const values = job[field];
    return values === undefined ? [] : [[job.id, values] as const];
  }));
  return {
    jobPaths: declared('ownedPaths'), jobDependencies: declared('dependsOn'),
    jobFeatures: declared('features'), jobResources: declared('resources'),
  };
}

async function mission(args: Invocation, useCandidates = false): Promise<number> {
  const [rawAction = 'run', first, second] = args.positionals;
  const action = rawAction === 'run-checks' ? 'gate' : rawAction === 'finish' ? 'finalize' : rawAction;
  const parallel = integer(args.value('parallel') ?? '1', '--parallel', 1);
  const lineBudget = args.value('max-diff-lines');
  const maxDiffLines = lineBudget === undefined ? undefined : integer(lineBudget, '--max-diff-lines', 1);
  const cacheRoot = resolve(resolveCacheRoot(args.env));
  const executable = args.value('svega-bin');
  const invocation = executable === undefined
    ? { svegaBin: process.execPath, svegaArgs: [fileURLToPath(new URL('./cli.js', import.meta.url))] }
    : { svegaBin: executable };
  const nativeEnvironment = { ...args.env, HOME: args.home, SVEGA_CACHE_DIR: cacheRoot };
  const executor = args.io.commandExecutor ?? commandExecutor(nativeEnvironment);
  if (action === 'gate' || action === 'finalize') {
    const runId = required(args.value('run-id') ?? first, 'Run ID');
    const jobId = required(args.value('job-id') ?? second, 'Job ID');
    const run = await loadPreparedMissionRun(cacheRoot, runId);
    const repo = await repository(args, run.repoRoot);
    if (action === 'gate') {
      const report = await runMissionGate({
        cacheRoot, runId, jobId, ...invocation, executor, gateVerifier: gateVerifier(args, repo.root),
        runTestMode: missionTestRunner(args, repo, nativeEnvironment), authorizeWorkflows: missionWorkflowAuthorization(args, repo),
      });
      args.print(report, `Job checks ${jobId} — ${report.status}
${report.checks.map(({ id, status, summary }) =>
        `  ${id} ${status}${summary ? ` — ${summary}` : ''}`).join('\n')}`);
      return report.status === 'pass' ? 0 : 1;
    }
    const dir = outcomeDir(args, repo);
    await assertOutsideWorktree(repo.root, dir);
    const rawVerdict = required(args.value('verdict'), '--verdict');
    const normalizedVerdict = rawVerdict === 'accepted'
      ? 'approve'
      : rawVerdict === 'changes-needed'
        ? 'reject'
        : rawVerdict === 'decision-needed'
          ? 'escalate'
          : rawVerdict;
    const verdict = choose(normalizedVerdict, ['approve', 'reject', 'escalate'], 'Verdict');
    const summary = required(args.value('summary'), '--summary');
    const owner = args.value('owner');
    const verifier = args.value('verifier');
    const outcome = await finalizeMissionJob({
      cacheRoot, runId, jobId, verdict, summary, blockingReasons: args.list('blocking-reason'),
      ...(owner === undefined ? {} : { ownerId: required(owner, '--owner') }),
      ...(verifier === undefined ? {} : { verifierId: required(verifier, '--verifier') }),
      openDraftPr: args.flag('open-draft-pr'), onTrailEvent: (entry) => appendOutcomeTrail(dir, entry),
    });
    const builder = run.jobs.find((job) => job.jobId === jobId)?.builderTarget;
    if (builder !== undefined) {
      await recordEconomicsSamples(args, repo.root, [{
        runId, jobId, attempt: 1, targetId: builder.id, passed: outcome.verdict === 'approve',
        ...(builder.model === undefined ? {} : { model: builder.model }),
        timestamp: new Date().toISOString(),
      }]);
    }
    const verdictLabel = outcome.verdict === 'approve' ? 'Accepted' : outcome.verdict === 'reject' ? 'Changes needed' : 'Decision needed';
    args.print(outcome, `Job ${jobId} — ${verdictLabel}
${outcome.summary}`);
    return 0;
  }
  if (action !== 'prepare' && action !== 'run') throw new Error(`Unknown mission action: ${action}`);
  const repo = await repository(args);
  const [routing, jobs] = await Promise.all([agentRouting(args), loadJobs(args, repo, first, useCandidates)]);
  if (jobs.length === 0) {
    if (!useCandidates) throw new Error('Mission requires at least one job');
    args.print({ status: 'pass', jobs: [] }, 'No eligible Scout candidates');
    return 0;
  }
  const externalWorktree = args.value('worktree');
  if (externalWorktree !== undefined) {
    if (action !== 'prepare') throw new Error('--worktree is only supported with job-run prepare');
    if (jobs.length !== 1) throw new Error('--worktree applies to a single mission job; set worktree per job in the manifest for multiple jobs');
  }
  const resolvedJobs = externalWorktree === undefined
    ? jobs
    : jobs.map((job) => ({ ...job, worktree: resolve(args.cwd, required(externalWorktree, '--worktree')) }));
  const mode = choose(
    args.value('mode') ?? (action === 'run' ? 'headless' : resolvedJobs.some(({ worktree }) => worktree !== undefined) ? 'orchestrator-native' : 'harness-native'),
    ['harness-native', 'orchestrator-native', 'headless'], 'Mission mode',
  );
  const keepBranches = choose(args.value('keep-branches') ?? 'verified-only', ['verified-only', 'all', 'none'], 'Branch retention');
  const target = args.value('target');
  const builderTarget = routing.targets.find(({ id }) => id === args.value('builder'));
  const verifierTarget = routing.targets.find(({ id }) => id === args.value('verifier'));
  if (args.value('builder') !== undefined && builderTarget === undefined) throw new Error('Unknown builder target');
  if (args.value('verifier') !== undefined && verifierTarget === undefined) throw new Error('Unknown verifier target');
  const test = args.value('test-mode');
  const skillDir = join(svegaRoot, 'skills', 'svega');
  const skillRoot = statSync(join(skillDir, 'worker.md'), { throwIfNoEntry: false })?.isFile() ? skillDir : undefined;
  const settings = {
    repoRoot: repo.root, cacheRoot, jobs: resolvedJobs, routing, keepBranches, pstackState: skillContext(args, repo).pstack,
    resolveJobPolicy: async (worktreePath: string) => (await resolveMissionJobPolicy(args, repo, worktreePath, true)).resolved.policy,
    extensions: loadExtensionsConfig(join(args.configDir, 'extensions.json')),
    requireDistinctVerifier: !args.flag('allow-same-verifier'),
    ...(skillRoot === undefined ? {} : { skillRoot }),
    baseRef: args.value('base') ?? 'HEAD', ...(test === undefined ? {} : { testMode: required(test, '--test-mode') }),
    ...(target === undefined ? {} : { routingOverrides: { target } }),
    ...(builderTarget === undefined ? {} : { builderTarget }),
    ...(verifierTarget === undefined ? {} : { verifierTarget }),
  };
  if (action === 'prepare') {
    const report = await prepareMission({ ...settings, executionMode: mode });
    args.print(report);
    return 0;
  }
  if (mode !== 'headless') throw new Error('Use job-run prepare for harness-native or orchestrator-native execution');
  const dir = outcomeDir(args, repo);
  await assertOutsideWorktree(repo.root, dir);
  const schedule = missionSchedule(resolvedJobs);
  const report = await runMission({
    ...settings, ...invocation, executionMode: mode, executor, gateVerifier: gateVerifier(args, repo.root),
    parallel, ...schedule,
    scopeBudget: { jobAllowedPaths: schedule.jobPaths, ...(maxDiffLines === undefined ? {} : { maxDiffLines }) },
    runTestMode: missionTestRunner(args, repo, nativeEnvironment), authorizeWorkflows: missionWorkflowAuthorization(args, repo),
    maxFixRounds: integer(args.value('max-fix-rounds') ?? '1', 'Fix rounds'),
    openDraftPr: args.flag('open-draft-pr'), onTrailEvent: (entry) => appendOutcomeTrail(dir, entry),
  });
  await recordEconomicsSamples(args, repo.root, missionSamples(report, routing.targets));
  args.print(report, formatMissionReportText(report));
  return report.status === 'pass' ? 0 : 1;
}

function cacheFor(args: Invocation, repo: Pick<Repository, 'root' | 'stack'>) {
  return resolveCachePaths(repo.stack, computeWorktreeId(repo.root), args.env);
}

async function recordTestTiming(args: Invocation, repo: Repository, result: TestRunResult): Promise<void> {
  const { execution, mode, durationMs } = result;
  if (execution?.status !== 'success' && execution?.status !== 'failure') return;
  if (execution.format === undefined || (execution.passed ?? 0) + (execution.failed ?? 0) <= 0) return;
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  const status = execution.status === 'failure' && result.status === 'pass' ? 'fail' : result.status;
  const timestamp = new Date().toISOString();
  const evidenceDir = await prospectivePath(resolveRepoStateDir(await gitCommonDir(repo.root), args.env));
  if (!isInside(realpathSync.native(resolveCacheRoot(args.env)), evidenceDir)) return;
  await assertOutsideWorktree(repo.root, evidenceDir);
  let ancestor = evidenceDir;
  while (statSync(ancestor, { throwIfNoEntry: false }) === undefined) ancestor = dirname(ancestor);
  if (await isInsideAnyGitWorktree(ancestor)) return;
  await appendTestTiming(evidenceDir, { timestamp, mode, status, durationMs, worktreeId: computeWorktreeId(repo.root) });
}

async function executeTestMode(args: Invocation, repo: Repository, mode: TestRunMode, settings: {
  readonly file?: string;
  readonly files?: readonly string[];
  readonly impact?: TestImpactSelection;
  readonly isolated?: boolean;
  readonly dryRun?: boolean;
  readonly requireConfigured?: boolean;
  readonly resolved?: PolicyResolution;
  readonly sourceRoot?: string;
  readonly nativeEnvironment?: NodeJS.ProcessEnv;
  readonly nativeLimits?: typeof MISSION_PROCESS_LIMITS;
} = {}) {
  const resolved = settings.resolved ?? await resolvePolicy(args, repo);
  const { file, files, impact, isolated = false, dryRun = false } = settings;
  const cacheRoot = resolveCacheRoot(args.env);
  const packageManager = detectPackageManager(repo.root);
  const configuredModeBudget = resolved.policy.testBudget !== undefined
    ? resolveEffectiveModeBudgets(resolved.policy, resolved.policy.policyPreset)[mode]
    : undefined;
  const budgetBaseSha = configuredModeBudget !== undefined && !dryRun
    ? (impact?.baseSha ?? await resolveCommit(repo.root, 'HEAD').catch(() => undefined))
    : undefined;
  const budgetPlan = configuredModeBudget === undefined
    ? undefined
    : {
        mode,
        budget: configuredModeBudget,
        explicit: true,
        ...(budgetBaseSha === undefined ? {} : { baseSha: budgetBaseSha }),
        ...(impact === undefined ? {} : { scopeOverride: 'affected' as const }),
      };
  const options = {
    worktreeRoot: repo.root, mode, cacheRoot, isolated,
    env: settings.nativeEnvironment ?? args.env,
    ...(file === undefined ? {} : { file }),
    ...(files === undefined ? {} : { files }),
    ...(impact === undefined ? {} : { impact }),
    ...(packageManager === undefined ? {} : { packageManager }),
    ...(budgetPlan === undefined ? {} : { budgetPlan }),
  };
  const record = async (result: TestRunResult) => {
    if (!dryRun && settings.sourceRoot === undefined) await recordTestTiming(args, repo, result).catch(() => undefined);
    return result;
  };
  const tests = resolved.policy.tests;
  const spec = Object.hasOwn(tests, mode) ? tests[mode] : undefined;
  if (impact !== undefined && impact.selectedUnits.length === 0) {
    if (spec !== undefined) {
      const originTrust = executableOriginTrust(spec.origin, repo, resolved, settings.sourceRoot);
      if (!originTrust.trusted) {
        return runGenericTest({
          ...options, spec, dryRun, trustStatus: 'untrusted', trustFix: originTrust.fix,
          ...(spec.origin.packDir === undefined ? {} : { packDir: spec.origin.packDir }),
          ...(args.io.workExecutor === undefined ? {} : { executor: args.io.workExecutor }),
        });
      }
    } else {
      if (isolated) throw new Error(`No isolated command for mode "${mode}". Define tests.${mode}.isolatedCommand in a Policy Pack or .svega.json.`);
      if (settings.requireConfigured || mode !== 'unit' || (!jsStacks.has(repo.stack) && packageManager === undefined)) {
        throw new Error(`No test command for mode "${mode}". Define tests.${mode} in a Policy Pack or .svega.json.`);
      }
    }
    const zeroDigest = createHash('sha256')
      .update(JSON.stringify({ version: 1, mode, scope: 'affected', baseSha: impact.baseSha, units: [] }))
      .digest('hex');
    return {
      tool: (spec === undefined ? 'node-test' : 'generic-test') as TestRunResult['tool'],
      mode,
      command: `svega test --mode ${mode} --affected (0 affected units)`,
      status: 'pass' as const,
      exitCode: 0,
      durationMs: 0,
      stdout: dryRun ? '' : 'No affected test units to run.\n',
      stderr: '',
      scrubbedEnvKeys: [],
      execution: {
        status: dryRun ? ('not-run' as const) : ('skipped' as const),
        total: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        cancelled: 0,
      },
      impact,
      ...(configuredModeBudget !== undefined && !dryRun ? {
        budget: {
          mode,
          adapter: configuredModeBudget.adapter ?? 'auto',
          observed: true,
          totalUnits: 0,
          totalCases: 0,
          decision: {
            kind: 'pass' as const,
            scope: 'affected' as const,
            coverage: 'structural-only' as const,
            evidenceDigest: zeroDigest,
          },
        },
      } : {}),
    };
  }
  if (spec !== undefined) {
    const { origin } = spec;
    const originTrust = executableOriginTrust(origin, repo, resolved, settings.sourceRoot);
    const trustStatus = originTrust.trusted ? 'trusted' : 'untrusted';
    if (!dryRun && trustStatus === 'trusted') await assertOutsideWorktree(repo.root, cacheRoot);
    return record(await runGenericTest({
      ...options, spec, dryRun, trustStatus,
      ...(originTrust.trusted ? {} : { trustFix: originTrust.fix }),
      ...(origin.packDir === undefined ? {} : { packDir: origin.packDir }),
      ...(args.io.workExecutor === undefined ? {} : { executor: args.io.workExecutor }),
    }));
  }
  if (isolated) throw new Error(`No isolated command for mode "${mode}". Define tests.${mode}.isolatedCommand in a Policy Pack or .svega.json.`);
  if (settings.requireConfigured || mode !== 'unit' || (!jsStacks.has(repo.stack) && packageManager === undefined)) {
    throw new Error(`No test command for mode "${mode}". Define tests.${mode} in a Policy Pack or .svega.json.`);
  }
  if (dryRun) {
    const command = await previewTsJsTestCommand(options);
    return {
      mode, command, status: 'pass' as const, exitCode: 0, stdout: '', stderr: '', scrubbedEnvKeys: [], execution: { status: 'not-run' as const },
      ...(impact === undefined ? {} : { impact }),
    };
  }
  const trustStatus = repo.trust.status;
  if (trustStatus !== 'untrusted' && trustStatus !== 'changed') await assertOutsideWorktree(repo.root, cacheRoot);
  return record(await runTsJsTest({ ...options, trustStatus }, settings.nativeEnvironment ?? args.env, settings.nativeLimits, args.io.workExecutor));
}

async function runTests(args: Invocation): Promise<number> {
  const mode = required(args.value('mode'), '--mode');
  const file = args.value('file');
  const affected = args.flag('affected');
  const baseRef = args.value('base');
  if (file !== undefined && affected) {
    throw new Error('Cannot combine --file and --affected.');
  }
  if (baseRef !== undefined && !affected) {
    throw new Error('--base requires --affected.');
  }
  const dryRun = args.flag('dry-run');
  const repo = await repository(args);
  const resolved = await resolvePolicy(args, repo);
  const impact = affected
    ? await selectAffectedTestUnits({
        worktreeRoot: repo.root,
        ...(baseRef === undefined ? {} : { baseRef }),
      })
    : undefined;
  const report = await executeTestMode(args, repo, mode, {
    dryRun,
    isolated: args.flag('isolated'),
    resolved,
    ...(file === undefined ? {} : { file }),
    ...(impact === undefined ? {} : { files: impact.selectedUnits, impact }),
  });
  const effectiveBudgets = dryRun ? resolveEffectiveModeBudgets(resolved.policy, resolved.policy.policyPreset) : undefined;
  const activeModeBudget = effectiveBudgets !== undefined && Object.hasOwn(effectiveBudgets, mode) ? effectiveBudgets[mode] : undefined;
  const budgetAttach = dryRun && activeModeBudget !== undefined && resolved.policy.testBudget !== undefined
    ? { testBudget: activeModeBudget }
    : {};
  const scrubbed = dryRun && report.scrubbedEnvKeys?.length ? `Scrubbed environment keys: ${report.scrubbedEnvKeys.join(', ')}` : '';
  args.print(dryRun && report.status === 'pass' ? { ...report, ...budgetAttach, status: 'dry-run', dryRun } : { ...report, ...budgetAttach },
    [report.command, scrubbed, report.stdout.trim(), report.stderr.trim()].filter(Boolean).join('\n'));
  return report.exitCode;
}

function policyAsset(value: string, origin: PackOrigin): string {
  return resolvePolicyAsset(required(origin.packDir, `Directory for policy ${origin.packId}`), value);
}

async function verify(args: Invocation): Promise<number> {
  const repo = await repository(args);
  const resolved = await resolvePolicy(args, repo);
  const packConfig = resolved.policy.verify;
  const configPath = args.value('config');
  const specFilter = args.value('spec') ?? args.positionals[0];
  const dryRun = args.flag('dry-run');
  const cachePaths = cacheFor(args, repo);
  const origins = [
    policyFieldOrigin(resolved, ({ verify }) => verify?.command !== undefined),
    ...(dryRun ? [] : [
      policyFieldOrigin(resolved, ({ verify }) => verify?.env !== undefined),
      configPath === undefined ? policyFieldOrigin(resolved, ({ verify }) => verify?.config !== undefined) : undefined,
    ]),
  ];
  const blocked = origins
    .filter((origin): origin is PackOrigin => origin !== undefined)
    .map((origin) => ({ origin, trust: executableOriginTrust(origin, repo, resolved) }))
    .find(({ trust }) => !trust.trusted);
  if (blocked !== undefined && !blocked.trust.trusted) {
    const error = `Policy verification settings require trust approval for ${blocked.origin.packId}. Run: ${blocked.trust.fix}`;
    args.print({ status: 'error', error }, error);
    return 1;
  }
  await assertOutsideWorktree(repo.root, cachePaths.evidenceDir);
  const report = await runUiVerify({
    worktreeRoot: repo.root, cachePaths, dryRun,
    trustStatus: packConfig?.command === undefined ? repo.trust.status : 'trusted',
    ...(packConfig === undefined ? {} : { packConfig }),
    ...(configPath === undefined ? {} : { configPath }),
    ...(specFilter === undefined ? {} : { specFilter }),
    ...(args.io.workExecutor === undefined ? {} : {
      executor: async (cmd, cmdArgs, execCwd, execEnv, timeoutMs) => {
        const w = args.io.workExecutor;
        if (w === undefined) return { exitCode: 1, stdout: '', stderr: '' };
        const [shell, shellArgs, shellOptions] = shellInvocation(cmd);
        const res = packConfig?.command !== undefined
          ? await w(shell, shellArgs, { cwd: execCwd, env: execEnv, timeoutMs, ...shellOptions })
          : await w(cmd, cmdArgs, { cwd: execCwd, env: execEnv, timeoutMs });
        return { exitCode: res.exitCode ?? 1, timedOut: res.timedOut, stdout: res.stdout.toString('utf8'), stderr: res.stderr.toString('utf8') };
      },
    }),
  });
  args.print(report, formatVerifyReportText(report));
  return report.status === 'pass' || report.status === 'dry-run' ? 0 : 1;
}

async function contract(args: Invocation): Promise<number> {
  const repo = await repository(args);
  const resolved = await resolvePolicy(args, repo);
  const explicit = args.value('spec') ?? args.positionals[0];
  const apiCwd = args.value('api-cwd');
  const explicitExtractor = args.value('route-extractor');
  const spec = resolved.policy.contract?.openApiSpec;
  const specOrigin = policyFieldOrigin(resolved, ({ contract }) => contract?.openApiSpec !== undefined);
  const extractorOrigin = policyFieldOrigin(resolved, ({ contract }) => contract?.routeExtractor !== undefined);
  const routeExtractor = explicitExtractor ?? resolved.policy.contract?.routeExtractor;
  const extractorTrust = extractorOrigin === undefined ? undefined : executableOriginTrust(extractorOrigin, repo, resolved);
  const trusted = explicitExtractor !== undefined || extractorTrust?.trusted === true;
  const clientRoot = resolve(args.cwd, args.value('client-root') ?? repo.root);
  const base = args.value('base');
  const scope = args.flag('changed') || base !== undefined ? await computeChangedScope(repo.root, base) : undefined;
  const { formatContractReportText, runContractCheck } = await import('./runners/contract.js');
  const report = await runContractCheck({
    clientRoot, cachePaths: cacheFor(args, repo),
    contract: {
      ...(explicit === undefined && spec !== undefined && specOrigin !== undefined ? { openApiSpec: policyAsset(spec, specOrigin) } : {}),
      ...(routeExtractor === undefined ? {} : { routeExtractor }),
    },
    trustStatus: trusted ? 'trusted' : 'untrusted',
    ...(!trusted && extractorTrust !== undefined && !extractorTrust.trusted ? { trustFix: extractorTrust.fix } : {}),
    ...(explicit === undefined ? {} : { openApiSpecPath: resolve(args.cwd, explicit) }),
    ...(apiCwd === undefined ? {} : { apiRoot: resolve(args.cwd, apiCwd) }),
    ...(scope === undefined ? {} : { changedFiles: scope.changedFiles.map((file) => resolve(repo.root, file)) }),
    ...(args.io.workExecutor === undefined ? {} : {
      executor: async (cmd, execCwd) => {
        const w = args.io.workExecutor;
        if (w === undefined) throw new Error('missing workExecutor');
        const [shell, shellArgs, shellOptions] = shellInvocation(cmd);
        const res = await w(shell, shellArgs, { cwd: execCwd, env: args.env, timeoutMs: 0, ...shellOptions });
        if ((res.exitCode ?? 1) !== 0) {
          throw new Error(res.stderr.toString('utf8').trim() || `Route extractor exited with code ${String(res.exitCode)}`);
        }
        return res.stdout.toString('utf8');
      },
    }),
  });
  args.print(report, formatContractReportText(report));
  return report.status === 'pass' ? 0 : 1;
}

async function formal(args: Invocation): Promise<number> {
  const repo = await repository(args);
  const resolved = await resolvePolicy(args, repo);
  const explicit = args.list('dir');
  const specId = args.value('spec') ?? args.positionals[0];
  const cache = resolveCacheRoot(args.env);
  await assertOutsideWorktree(repo.root, cache);
  const report = await runFormalChecks({
    worktreeRoot: repo.root,
    ...(explicit.length > 0
      ? { explicitDirs: explicit.map((dir) => resolve(args.cwd, dir)) }
      : {
        repositoryModelDirs: resolved.policy.repositoryModelDirs.map((entry) => entry.dir),
        packFormalDirs: resolved.policy.formalDirs.map(({ dir, origin }) => ({
          dir: policyAsset(dir, origin),
          packId: origin.packId,
          packScope: origin.scope,
        })),
      }),
    all: args.flag('all'),
    verifyMutants: args.flag('verify-mutants'),
    ...(specId === undefined ? {} : { specId }),
    env: args.env,
    ...(args.io.formalTypedExecutor === undefined ? {} : { typedExecutor: args.io.formalTypedExecutor }),
  });
  args.print(report, formatFormalReportText(report));
  return report.status === 'pass' ? 0 : 1;
}

async function scout(args: Invocation, defaults?: readonly ScoutLens[]): Promise<number> {
  const repo = await repository(args);
  const { policy } = await resolvePolicy(args, repo);
  const trackerValue = args.value('tracker');
  const tracker = trackerValue === undefined ? undefined : choose(trackerValue, ['github', 'linear'], 'Tracker');
  const trackerTokens = args.optionTokens.filter((token) => token === '--tracker' || token.startsWith('--tracker='));
  const backlogTokens = args.optionTokens.filter((token) => token === '--backlog' || token.startsWith('--backlog='));
  if (trackerTokens.length > 1) throw new Error('--tracker may be given only once');
  if (tracker !== undefined && backlogTokens.length > 1) throw new Error('--backlog may be given only once with --tracker');
  const rawSelected = [...args.positionals, ...args.list('source'), ...args.list('lens')]
    .flatMap((value) => value.split(','))
    .map((value) => value.trim());
  const selected = rawSelected.filter(Boolean);
  const lenses = selected.length
    ? selected.map((value): ScoutLens => {
        const normalized = value === 'maintenance' ? 'tech-debt' : value;
        return choose(normalized, ['bugs', 'tickets', 'tech-debt', 'impact'], 'Source');
      })
    : defaults;
  const baseRef = args.value('base');
  const backlogPath = args.value('backlog');
  const businessContext = args.value('business-context');
  let ticketFetcher: (() => Promise<readonly ScoutSuggestion[]>) | undefined;
  if (tracker !== undefined) {
    if (!backlogPath) throw new Error('--tracker requires --backlog <path|->');
    if (rawSelected.length > 1 || rawSelected.some((value) => value !== 'tickets')) throw new Error('--tracker accepts only one tickets source');
    ticketFetcher = async () => {
      const source = backlogPath === '-' ? await readStreamText(args.io.stdin ?? process.stdin)
        : await readFile(resolve(args.cwd, backlogPath), 'utf8');
      let data: unknown;
      try {
        data = JSON.parse(source) as unknown;
      } catch {
        throw new Error('Invalid tracker JSON input');
      }
      return readTrackerTickets(tracker, data).map((ticket) => ({
        ...ticket,
        prompt: `Review issue ${ticket.id} before planning work.`,
      }));
    };
  }
  const selectedLenses: readonly ScoutLens[] | undefined = tracker === undefined ? lenses : ['tickets'];
  const report = await runScout({
    repoRoot: repo.root, policy, ...(selectedLenses === undefined ? {} : { lenses: selectedLenses }),
    ...(baseRef === undefined ? {} : { baseRef }),
    ...(backlogPath === undefined ? {} : { backlogPath: resolve(args.cwd, backlogPath) }),
    ...(businessContext === undefined ? {} : { businessContext }),
    ...(ticketFetcher === undefined ? {} : { ticketFetcher }),
  });
  const candidates = tracker === undefined ? report.candidates
    : report.candidates.map((candidate) => ({ ...candidate, requiresHumanApproval: true }));
  const output = candidates === report.candidates ? report : { ...report, candidates };
  if (!args.flag('dry-run')) {
    const dir = outcomeDir(args, repo);
    await assertOutsideWorktree(repo.root, dir);
    await saveCandidates(dir, candidates);
  }
  args.print(output, formatScoutReportText(output));
  return 0;
}

async function digest(args: Invocation): Promise<number> {
  const repo = await repository(args);
  const dir = outcomeDir(args, repo);
  const [candidates, entries] = await Promise.all([loadCandidates(dir), readOutcomeTrail(dir)]);
  const configured = args.value('since');
  const since = configured === undefined ? undefined : new Date(configured);
  if (since !== undefined && !Number.isFinite(since.getTime())) throw new Error('Invalid --since date');
  const report = buildMorningDigest(candidates, entries, since === undefined ? {} : { since });
  args.print(report, args.flag('markdown') ? formatMorningDigestMarkdown(report) : formatMorningDigestText(report));
  return 0;
}

async function schedule(args: Invocation): Promise<number> {
  const positionals = args.positionals[0] === 'generate' ? args.positionals.slice(1) : args.positionals;
  const target = args.value('target') ?? positionals[0];
  const mode = args.value('mode') ?? positionals[1];
  if (!isScheduleTarget(target)) throw new Error('Choose a supported schedule target');
  if (!isScheduleMode(mode)) throw new Error('Choose a supported schedule mode');
  const slug = args.value('slug');
  const hour = args.value('hour');
  const minute = args.value('minute');
  const svegaBin = args.value('svega-bin');
  const cacheRoot = args.value('cache-root');
  const artifact = generateScheduleArtifact({
    target, mode, repoRoot: await repoRoot(args.cwd), homeDir: args.home,
    ...(slug === undefined ? {} : { slug }),
    ...(hour === undefined ? {} : { hour: integer(hour, 'Hour') }),
    ...(minute === undefined ? {} : { minute: integer(minute, 'Minute') }),
    ...(svegaBin === undefined ? {} : { svegaBin }),
    ...(cacheRoot === undefined ? {} : { cacheRoot: resolve(args.cwd, cacheRoot) }),
  });
  args.print(artifact, artifact.files.map(({ filename, content }) => `# ${filename}
${content.trimEnd()}`).join('\n\n'));
  return 0;
}

function isModelRunSample(value: unknown): value is ModelRunSample {
  if (!isRecord(value)) return false;
  const { runId, targetId, model, passed, timestamp, costUsd, escalatedFromTargetId } = value;
  return typeof runId === 'string' && typeof targetId === 'string' && typeof passed === 'boolean' && typeof timestamp === 'string'
    && (costUsd === undefined || (typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0))
    && (escalatedFromTargetId === undefined || typeof escalatedFromTargetId === 'string')
    && (model === undefined || typeof model === 'string');
}

async function loadModelRunSamples(path: string): Promise<readonly ModelRunSample[]> {
  const source = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error(`--samples is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) throw new Error('--samples must contain a JSON array of run samples');
  return parsed.map((sample: unknown, index) => {
    if (isModelRunSample(sample)) return sample;
    throw new Error(`--samples entry ${index} is malformed: expected string runId, targetId and timestamp, boolean passed, `
      + 'optional nonnegative number costUsd and optional strings model and escalatedFromTargetId');
  });
}

function economicsRepoId(commonDir: string, env: NodeJS.ProcessEnv): string {
  return basename(dirname(resolveRepoStateDir(commonDir, env)));
}

async function economicsStorePath(args: Invocation, root: string): Promise<string> {
  const repoId = economicsRepoId(await gitCommonDir(root), args.env);
  return resolve(economicsSamplesPath(resolveCacheRoot(args.env), repoId));
}

function economicsSampleKey({ runId, jobId, attempt }: ModelRunSample): string {
  return JSON.stringify([runId, jobId ?? '', attempt ?? 0]);
}

async function appendUnrecordedSamples(
  path: string, existing: readonly ModelRunSample[], samples: readonly ModelRunSample[],
): Promise<void> {
  const recorded = new Set(existing.map(economicsSampleKey));
  for (const sample of samples) {
    const key = economicsSampleKey(sample);
    if (recorded.has(key)) continue;
    await appendModelRunSample(path, sample);
    recorded.add(key);
  }
}

async function recordEconomicsSamples(args: Invocation, root: string, samples: readonly ModelRunSample[]): Promise<void> {
  try {
    const repoId = economicsRepoId(await gitCommonDir(root), args.env);
    const path = resolve(economicsSamplesPath(resolveCacheRoot(args.env), repoId));
    const lockDir = resolve(resolveCacheRoot(args.env), 'locks');
    const lockName = `economics-${repoId}`;
    await assertOutsideWorktree(root, path, lockDir, join(lockDir, `${lockName}.lock`));
    const pathStat = await lstat(path).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (pathStat !== undefined && !pathStat.isFile()) throw new Error(`Economics store path ${path} must be a regular file.`);
    let lock;
    try {
      lock = await acquireWorkLockWithRetry(lockDir, lockName, 30_000);
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith(`Lock ${lockName} is held by PID `))) throw error;
      await appendUnrecordedSamples(path, await readModelRunSamples(path).catch(() => []), samples);
      return;
    }
    try {
      await appendUnrecordedSamples(path, await readModelRunSamples(path), samples);
    } finally {
      await releaseLock(lock);
    }
  } catch (error) {
    write(args.io.stderr ?? process.stderr, `Could not record model economics: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function economicsSamples(args: Invocation): Promise<readonly ModelRunSample[]> {
  const samplesPath = args.value('samples');
  if (samplesPath !== undefined) return loadModelRunSamples(resolve(args.cwd, samplesPath));
  const { root } = await repository(args);
  return readModelRunSamples(await economicsStorePath(args, root));
}

async function compareAgents(args: Invocation): Promise<number> {
  const path = resolve(args.cwd, required(args.value('input'), '--input'));
  const input: unknown = JSON.parse(await readFile(path, 'utf8'));
  const report = compareExperiment(input);
  const shown = (value: number | null) => value === null ? 'unknown' : value.toFixed(4);
  args.print(report, [
    `Paired trials: ${report.pairedTrials}; observation days: ${report.observationDays}`,
    'arm\tmodel\tsuccess\tattempts\tcost per success (USD)\tunknown values',
    ...report.arms.map((arm) => [`${arm.priceTier}/${arm.gate}`, arm.model, `${arm.successes}/${arm.trials}`,
      arm.attempts, shown(arm.costPerSuccessUsd),
      Object.entries(arm).filter(([, value]) => value === null).map(([name]) => name).join(', ') || '-'].join('\t')),
  ].join('\n'));
  return 0;
}

function assertReportIdentity({ runId, harness, model, jobId, attempt }: ModelRunSample, index: number): void {
  if (!(typeof runId === 'string' && runId.trim() !== '')) {
    throw new Error(`--samples entry ${index} has an invalid runId: expected a nonblank string`);
  }
  if (harness !== undefined && !(isAgentHarness(harness) && classifyTaskModel(model).kind === 'specified')) {
    throw new Error(`--samples entry ${index} has an invalid harness and model pair`);
  }
  if (jobId !== undefined && !(typeof jobId === 'string' && jobId.trim() !== '')) {
    throw new Error(`--samples entry ${index} has an invalid jobId: expected a nonblank string`);
  }
  if (attempt !== undefined && !(Number.isSafeInteger(attempt) && attempt >= 0)) {
    throw new Error(`--samples entry ${index} has an invalid attempt: expected a nonnegative integer`);
  }
}

function reportDollars(value: number | null): string {
  if (value === null) return 'unknown';
  return value > 0 && value < 0.00005 ? '<0.0001' : value.toFixed(4);
}

async function reportAgentIdentities(args: Invocation): Promise<number> {
  if (args.positionals.length > 1) throw new Error('agents identities takes no other arguments');
  if (args.flag('recommend')) throw new Error('agents identities does not accept --recommend');
  const samples = await economicsSamples(args);
  samples.forEach(assertReportIdentity);
  const identities = summarizeHarnessModels(samples);
  args.print({ identities }, [
    'harness\tmodel\treviewed runs\tpassed\tfailed\tpriced\tunpriced\tknown cost (USD)\ttotal cost (USD)',
    ...identities.map((row) => [row.harness ?? 'unknown', row.model ?? 'unknown', row.totalRuns, row.passedRuns,
      row.failedRuns, row.pricedRuns, row.unpricedRuns, reportDollars(row.pricedCostUsd),
      reportDollars(row.totalCostUsd)].join('\t')),
  ].join('\n'));
  return 0;
}

async function executionStore(args: Invocation): Promise<{ readonly root: string; readonly path: string }> {
  const { root } = await repository(args);
  const repoId = economicsRepoId(await gitCommonDir(root), args.env);
  return { root, path: resolve(executionCostsPath(resolveCacheRoot(args.env), repoId)) };
}

async function recordAgentExecution(args: Invocation): Promise<number> {
  const [, file, ...extra] = args.positionals;
  if (extra.length > 0) throw new Error('agents record-execution takes exactly one file');
  if (args.value('samples') !== undefined) throw new Error('agents record-execution does not accept --samples');
  if (args.flag('recommend')) throw new Error('agents record-execution does not accept --recommend');
  if (!file?.trim()) throw new Error('Execution record file is required');
  const cost = parseExecutionRecord(await readObservationFile(resolve(args.cwd, file)));
  const { root, path } = await executionStore(args);
  await assertOutsideWorktree(root, path);
  const status = await recordExecutionCost(path, cost);
  args.print({ status }, status === 'recorded' ? 'Execution cost recorded' : 'Execution cost already recorded');
  return 0;
}

async function reportAgentExecutions(args: Invocation): Promise<number> {
  if (args.positionals.length > 1) throw new Error('agents executions takes no other arguments');
  if (args.value('samples') !== undefined) throw new Error('agents executions does not accept --samples');
  if (args.flag('recommend')) throw new Error('agents executions does not accept --recommend');
  const { path } = await executionStore(args);
  const phases = summarizeExecutionCosts(await readExecutionCosts(path));
  const usd = (value: number | null) => value === null ? 'missing' : reportDollars(value);
  args.print({ phases }, phases.length === 0 ? 'No execution costs recorded for this repository' : [
    'phase\texecutions\tduration (ms)\tmeasured\tmeasured (USD)\testimated\testimated (USD)\tmissing\ttotal measured (USD)',
    ...phases.map((row) => [row.phase, row.executions, row.durationMs, row.measuredCount, usd(row.measuredUsd),
      row.estimatedCount, usd(row.estimatedUsd), row.missingCount, usd(row.totalMeasuredUsd)].join('\t')),
  ].join('\n'));
  return 0;
}

async function agents(args: Invocation): Promise<number> {
  const [action = 'list', first, second] = args.positionals;
  if (action === 'compare') return compareAgents(args);
  if (action === 'identities') return reportAgentIdentities(args);
  if (action === 'executions') return reportAgentExecutions(args);
  if (action === 'record-execution') return recordAgentExecution(args);
  if (action === 'record-cost') {
    const measured = parseCostEntry({
      'run-id': args.list('run-id'),
      'job-id': args.list('job-id'),
      attempt: args.list('attempt'),
      'cost-usd': args.list('cost-usd'),
    }, args.positionals.slice(1));
    const path = await economicsStorePath(args, args.cwd);
    await assertOutsideWorktree(args.cwd, path);
    const status = await recordMeasuredCost(path, measured);
    args.print({ status, ...measured }, `${status === 'recorded' ? 'Recorded' : 'Unchanged'} measured cost for run ${measured.runId}, job ${measured.jobId}, attempt ${measured.attempt}: $${measured.costUsd}`);
    return 0;
  }
  const routing = action === 'init' ? detectedRouting(args) : await agentRouting(args);
  if (action === 'list') {
    args.print(routing, routing.targets.map((target) => `${target.id} (${target.harness})`).join('\n') || 'No agent targets detected');
    return 0;
  }
  if (action === 'economics') {
    const recorded = await economicsSamples(args);
    const economics = summarizeModelEconomics(recorded);
    const models = summarizeActualModels(recorded);
    const recommendation = args.flag('recommend')
      ? recommendTargetForTask({ targets: routing.targets, economics }) : undefined;
    args.print({ economics, ...(models.length === 0 ? {} : { models }), ...(recommendation === undefined ? {} : { recommendation }) }, [
      'target\truns\tpassed\tpass rate\tavg cost (USD)\tescalations',
      ...economics.map((summary) => [summary.targetId, summary.totalRuns, summary.passedRuns,
        `${(summary.passRate * 100).toFixed(1)}%`, averageCostText(summary), summary.escalationCount].join('\t')),
      ...actualModelLines(models),
      ...(recommendation === undefined ? [] : [`Recommended: ${recommendation.target.id} (${recommendation.reason})${costAdvantageNote(routing.targets, economics)}`]),
    ].join('\n'));
    return 0;
  }
  let updated = routing;
  switch (action) {
    case 'init':
      break;
    case 'use':
      updated = { ...routing, strategy: { kind: 'fixed', target: required(first, 'Target') } };
      break;
    case 'set-role': {
      const target = required(second, 'Target');
      const role = required(first, 'Role');
      const key = role === 'builder' ? 'implement' : role === 'verifier' ? 'review' : role;
      const current = routing.strategy;
      const roles = current.kind === 'by-role' ? current.roles : {};
      const fallback = current.kind === 'by-role' || current.kind === 'per-task' ? current.fallback
        : (current.kind === 'fixed' ? current.target : undefined) ?? routing.targets[0]?.id ?? target;
      updated = { ...routing, strategy: { kind: 'by-role', roles: { ...roles, [key]: target }, fallback } };
      break;
    }
    case 'set-weights':
    case 'set-ratio':
      updated = { ...routing, strategy: { kind: 'ratio', targets: parseRatioSpec(required(first, 'Weight spec')) } };
      break;
    default: throw new Error(`Unknown agents action: ${action}`);
  }
  const path = join(args.configDir, 'agents.json');
  await assertStatePaths(args, [path]);
  await saveAgentRoutingConfig(updated, path);
  args.print(updated);
  return 0;
}

async function dispatch(args: Invocation, mode: 'route' | 'run' | 'batch'): Promise<number> {
  const repo = await repository(args);
  const routing = await agentRouting(args);
  const operand = args.positionals[0];
  const manifest = args.value('jobs') ?? (mode === 'batch' ? operand : undefined);
  const prompt = args.value('prompt') ?? (mode === 'run' ? args.positionals.join(' ') || undefined : undefined);
  const jobs = manifest !== undefined || mode === 'batch' ? await loadJobs(args, repo, manifest, true)
    : [{ id: args.value('job-id') ?? 'job', role: args.value('role') ?? (mode === 'route' ? operand : undefined) ?? 'implement',
      ...(prompt === undefined ? {} : { prompt }) }];
  if (mode === 'run' && manifest === undefined && prompt === undefined) throw new Error('Provide a prompt for run');
  const target = args.value('target');
  const routingOverrides = target === undefined ? {} : { target };
  if (mode === 'route' || args.flag('dry-run')) {
    const plan = routeJobs(routing, jobs, routingOverrides);
    const economics = args.flag('economics') && target === undefined
      ? summarizeModelEconomics(await economicsSamples(args)) : [];
    if (!economics.some(({ targetId }) => routing.targets.some(({ id }) => id === targetId))) {
      args.print(plan, formatRoutingPlan(plan));
      return 0;
    }
    const economicsRecommendation = recommendTargetForTask({ targets: routing.targets, economics });
    const recommended = plan.map(({ job }) => ({ job, target: economicsRecommendation.target, economicsRecommendation }));
    args.print(recommended,
      `${formatRoutingPlan(recommended)}\nEconomics: ${economicsRecommendation.target.id} (${economicsRecommendation.reason})`
      + costAdvantageNote(routing.targets, economics));
    return 0;
  }
  const cacheRoot = resolve(resolveCacheRoot(args.env));
  const count = args.value('concurrency');
  const keepBranches = choose(args.value('keep-branches') ?? 'verified-only',
    ['verified-only', 'all', 'none'], 'Branch retention');
  const report = await dispatchAgentJobs({
    repoRoot: repo.root, jobs, routing, routingOverrides, cacheRoot, keepBranches,
    baseRef: args.value('base') ?? 'HEAD', parallel: count === undefined ? args.flag('parallel') : integer(count, 'Concurrency', 1),
    executor: args.io.commandExecutor ?? commandExecutor(args.env), gateVerifier: gateVerifier(args, repo.root),
  });
  args.print(report, [`Dispatch ${report.status}`, ...report.jobs.map(({ jobId, status, error }) =>
    `  ${jobId} ${status}${error === undefined ? '' : ` — ${error}`}`)].join('\n'));
  return report.status === 'pass' ? 0 : 1;
}

async function scope(args: Invocation): Promise<number> {
  const [action = 'show', operand] = args.positionals;
  const path = join(args.configDir, 'projects.json');
  const { config } = await loadProjectScopeConfig(path);
  let updated = config;
  switch (action) {
    case 'show':
      args.print(config);
      return 0;
    case 'init':
      break;
    case 'add-org':
      updated = { ...config, orgs: [...new Set([...config.orgs, required(operand, 'Organization')])] };
      break;
    case 'add-dir':
      updated = { ...config, includeDirs: [...new Set([...config.includeDirs, resolve(args.cwd, required(operand, 'Directory'))])] };
      break;
    case 'exclude-dir':
      updated = { ...config, excludeDirs: [...new Set([...config.excludeDirs, resolve(args.cwd, required(operand, 'Directory'))])] };
      break;
    default:
      throw new Error(`Unknown scope action: ${action}`);
  }
  await assertStatePaths(args, [path]);
  await saveProjectScopeConfig(updated, path);
  args.print(updated);
  return 0;
}

async function extend(args: Invocation): Promise<number> {
  const [action = 'list', first, second] = args.positionals;
  const path = join(args.configDir, 'extensions.json');
  const root = await repoRoot(args.cwd).catch(() => undefined);
  const config = loadExtensionsConfig(path);
  let updated = config;
  if (action === 'list') {
    const extensions = root === undefined ? config : resolveRepoExtensions(root, config);
    args.print(extensions, formatExtensionsText(extensions));
    return 0;
  }
  if (action === 'suggest') {
    if (root === undefined) throw new Error('Run extensions suggest in a Git worktree');
    const printRepoConfig = args.flag('print-repo-config') || args.flag('emit-overlay');
    if (args.flag('apply') && printRepoConfig) throw new Error('Choose --apply or --print-repo-config');
    const suggestion = suggestRepoExtensions(root);
    if (args.flag('apply')) updated = applyWorkflowSuggestion(config, suggestion);
    else {
      const overlay = { workflows: suggestion.workflows.map(({ id, command, stage, required }) => ({ id, command, stage, required })) };
      if (printRepoConfig) args.print(overlay);
      else args.print(suggestion, formatWorkflowSuggestionText(suggestion));
      return 0;
    }
  } else if (action !== 'init') {
    const id = required(first, 'Extension ID');
    const stage = args.value('stage');
    const description = args.value('description');
    const repoMatch = args.value('repo-match');
    const base = {
      id, ...(description === undefined ? {} : { description }), ...(repoMatch === undefined ? {} : { repoMatch }),
    };
    switch (action) {
      case 'add-skill':
        updated = { ...config, skills: [...config.skills.filter((item) => item.id !== id), {
          ...base, path: required(args.value('path') ?? second, 'Skill path'),
          stage: choose(stage ?? 'any', ['pre-build', 'post-build', 'pre-pr', 'scout', 'any'], 'Skill stage'),
          required: args.flag('required'),
        }] };
        break;
      case 'add-workflow':
        updated = { ...config, workflows: [...config.workflows.filter((item) => item.id !== id), {
          ...base, command: required(args.value('command') ?? second, 'Workflow command'),
          stage: choose(stage ?? 'pre-pr', ['pre-build', 'post-build', 'pre-pr'], 'Workflow stage'),
          required: args.flag('required'),
        }] };
        break;
      case 'add-convention':
        updated = { ...config, conventions: [...config.conventions.filter((item) => item.id !== id), {
          ...base, path: required(args.value('path') ?? second, 'Convention path'),
          stage: choose(stage ?? 'any', ['pre-build', 'pre-pr', 'any'], 'Convention stage'),
        }] };
        break;
      case 'remove':
        updated = {
          ...config, skills: config.skills.filter((item) => item.id !== id),
          conventions: config.conventions.filter((item) => item.id !== id), workflows: config.workflows.filter((item) => item.id !== id),
        };
        break;
      default: throw new Error(`Unknown extend action: ${action}`);
    }
  }
  saveExtensionsConfig(updated, path, root === undefined ? {} : { forbidInsideDir: root });
  args.print(updated, formatExtensionsText(updated));
  return 0;
}

async function install(args: Invocation): Promise<number> {
  const rawAction = args.positionals[0];
  if (rawAction !== undefined && rawAction !== 'install' && rawAction !== 'remove') {
    throw new Error(`Unknown integrations action: ${rawAction}. Use install or remove.`);
  }
  const selected = [...args.list('tool'), ...args.list('harness')].flatMap((value) => value.split(',')).filter(Boolean);
  const uninstall = rawAction === 'remove' || args.flag('uninstall');
  const dryRun = args.flag('dry-run');
  const harnesses = selected.includes('all') || (uninstall && !selected.length) ? ALL_HARNESSES
    : selected.length ? [...new Set(selected.map((value) => choose(value, ALL_HARNESSES, 'Tool')))]
    : detectInstalledHarnesses(args.home, args.env);
  const svegaBin = args.value('svega-bin');
  const options = { harnesses, homeDir: args.home, env: args.env, svegaRoot, dryRun, currentVersion: cliVersion(),
    ...(svegaBin === undefined ? {} : { svegaBin }) };
  if (!dryRun) await assertHarnessPaths(args);
  const statuses = await (uninstall ? uninstallHarnesses : installHarnesses)(options);
  args.print({ dryRun, uninstall, harnesses: statuses }, [
    dryRun ? 'Integrations dry-run' : uninstall ? 'Coding tool integrations removed' : 'Coding tool integrations installed',
    ...statuses.map(({ harness, hookInstalled, skillsInstalled }) =>
      `  ${harness} — ${hookInstalled ? 'hook installed' : 'hook missing'}, ${skillsInstalled} linked instructions`),
  ].join('\n'));
  return 0;
}

async function assertHarnessPaths(args: Invocation): Promise<void> {
  const paths = [
    args.home, args.configDir, join(args.home, '.agents', 'skills'),
    ...[args.env.XDG_CONFIG_HOME, args.env.CLAUDE_CONFIG_DIR, args.env.CODEX_HOME, args.env.GEMINI_CLI_HOME]
      .filter((path): path is string => path !== undefined),
  ];
  for (const { harness, hookPath } of listHarnessHookPaths({ homeDir: args.home, env: args.env, svegaRoot })) {
    const dir = dirname(hookPath);
    const root = harness === 'opencode' || harness === 'build' ? dirname(dir) : dir;
    paths.push(hookPath, join(root, 'skills'));
  }
  paths.push(join(args.home, '.t3', 'skills'));
  await assertStatePaths(args, paths);
}

const SESSION_START_REMINDER_LINE = 'Vega uses built-in checks here. Run /svega set up to add project checks.';
const SESSION_START_TRUST_LINE = 'Project commands await approval. Run svega trust status.';
const SESSION_START_DEADLINE_MS = 2_000;
const LANDING_GUARD_DEADLINE_MS = 5_000;
const GH_PR_VIEW_TIMEOUT_MS = 3_000;

async function readStreamText(stream: AsyncIterable<string | Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const data of stream) chunks.push(typeof data === 'string' ? Buffer.from(data) : data);
  return Buffer.concat(chunks).toString('utf8');
}

function normalizedPolicyHash(
  root: string,
  repoCommonDir: string,
  resolved: PolicyResolution,
): string {
  const { policy, entries } = resolved;
  const checkoutPolicy = entries.some(({ packDir }) => packDir === root);
  const packDir = checkoutPolicy ? join(repoCommonDir, '.svega-worktree') : root;
  return computeConfigHash(packDir === root
    ? policy
    : mergeResolvedPolicy(entries.map((entry) => entry.packDir === root ? { ...entry, packDir } : entry), policy.policyPreset));
}

function resolvePullRequestViaGh(
  root: string,
  env: NodeJS.ProcessEnv,
  workExecutor: WorkExecutor = defaultWorkExecutor,
): (selector: PullRequestSelector) => Promise<ResolvedPullRequest | undefined> {
  return async (selector) => {
    const targetArgs = selector.type === 'number'
      ? [String(selector.number)]
      : selector.type === 'branch'
        ? [selector.branch]
        : [];
    const args = ['pr', 'view', ...targetArgs, '--json', 'number,headRefName,baseRefName,headRefOid'];
    const result = await workExecutor('gh', args, { cwd: root, env, timeoutMs: GH_PR_VIEW_TIMEOUT_MS }).catch(() => undefined);
    if (result === undefined || result.timedOut || result.exitCode !== 0) return undefined;
    try {
      const parsed: unknown = JSON.parse(result.stdout.toString('utf8'));
      if (!isRecord(parsed)
        || typeof parsed.number !== 'number' || !Number.isSafeInteger(parsed.number) || parsed.number <= 0
        || typeof parsed.headRefName !== 'string' || !parsed.headRefName.trim()
        || typeof parsed.baseRefName !== 'string' || !parsed.baseRefName.trim()) {
        return undefined;
      }
      const headSha = typeof parsed.headRefOid === 'string' && parsed.headRefOid.trim() ? parsed.headRefOid.trim() : undefined;
      return {
        number: parsed.number,
        headBranch: parsed.headRefName.trim(),
        baseBranch: parsed.baseRefName.trim(),
        ...(headSha === undefined ? {} : { headSha }),
      };
    } catch {
      return undefined;
    }
  };
}

async function hookSessionStart(args: Invocation): Promise<number> {
  const stdout = args.io.stdout ?? process.stdout;
  const rawHarness = args.positionals[1];
  const validHarness: SessionStartHarness | undefined = rawHarness === 'claude' || rawHarness === 'codex'
    || rawHarness === 'gemini' || rawHarness === 'devin'
    ? rawHarness
    : undefined;
  const emit = (line: string | undefined): 0 => {
    if (validHarness !== undefined) {
      const rendered = renderSessionStart(validHarness, line);
      if (rendered !== undefined) write(stdout, rendered);
    }
    return 0;
  };
  const reminderDisabled = args.env.SVEGA_SESSION_REMINDER === 'off' || args.env.SVEGA_SESSION_NUDGE === 'off';
  if (validHarness === undefined || reminderDisabled) return emit(undefined);

  const needsLiveStdinDeadline = args.io.stdin === undefined && !process.stdin.isTTY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = needsLiveStdinDeadline
    ? new Promise<undefined>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(undefined), SESSION_START_DEADLINE_MS);
      })
    : undefined;
  try {
    const evaluate = async (): Promise<string | undefined> => {
      const rawJson = args.io.stdin !== undefined
        ? await readStreamText(args.io.stdin)
        : process.stdin.isTTY
          ? ''
          : await readStreamText(process.stdin);
      const eventCwd = parseSessionStartCwd(rawJson);
      const targetCwd = eventCwd === undefined ? args.cwd : resolve(args.cwd, eventCwd);
      const root = await repoRoot(targetCwd).catch(() => undefined);
      if (root === undefined) return undefined;
      const repo = await repository(args, root);
      const resolved = await resolvePolicy(args, repo, undefined, undefined, true);
      const readiness = readinessFor(repo, resolved, undefined, []);
      if (readiness.level === 'built-in-only') {
        return readiness.gaps[0]?.id === 'checks-untrusted' ? SESSION_START_TRUST_LINE : SESSION_START_REMINDER_LINE;
      }
      const version = cliVersion();
      const upgradeState = await inspectUpgradeState({
        cwd: root,
        env: args.env,
        svegaRoot,
        currentVersion: version,
        ...(args.homeOverride === undefined ? {} : { homeDir: args.homeOverride }),
      });
      const plan = upgradeState.plan;
      if (plan.upToDate) return undefined;
      const autoCount = plan.reconciliation?.autoCount ?? plan.actions.length;
      if (autoCount > 0) {
        return `Vega upgraded to ${version}. Run svega upgrade --apply to refresh integrations and rule files.`;
      }
      const firstManual = plan.findings.find((finding) => finding.severity === 'error') ?? plan.findings[0];
      if (firstManual !== undefined) {
        return `Vega needs attention (${firstManual.message}). ${firstManual.fixCommand}`;
      }
      return undefined;
    };
    const line = timeout === undefined ? await evaluate() : await Promise.race([evaluate(), timeout]);
    return emit(line);
  } catch {
    return emit(undefined);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function hook(args: Invocation): Promise<number> {
  if (args.positionals[0] === 'session-start') return hookSessionStart(args);
  const harness = choose(
    required(args.positionals[0], 'Hook harness'),
    ['claude', 'codex', 'cursor', 'build', 'gemini', 'devin'],
    'Hook harness',
  );
  const stdout = args.io.stdout ?? process.stdout;
  const stderr = args.io.stderr ?? process.stderr;
  try {
    const rawJson = await readStreamText(args.io.stdin ?? process.stdin);
    const event = parseHookPayload(harness, rawJson);
    const cwd = resolve(args.cwd, event?.cwd ?? '.');
    const root = event === undefined ? undefined : await repoRoot(cwd).catch(() => undefined);
    const repo = root === undefined ? undefined : await repository(args, root);
    const resolvedPolicy = repo === undefined ? undefined : await resolvePolicy(args, repo);
    const policy = resolvedPolicy === undefined ? mergePolicyPacks([]) : resolvedPolicy.policy;
    const result = evaluateHookEvent({
      harness, rawJson, policy, fallbackCwd: args.cwd, ...(repo === undefined ? {} : { scopeConfig: repo.projects.config }),
    });
    if (!result.allow) {
      if (args.flag('json')) args.print(result);
      else if (result.stdout !== undefined) write(stdout, result.stdout);
      if (result.stderr !== undefined) write(stderr, result.stderr);
      return result.exitCode;
    }

    if (event?.kind === 'bash') {
      const intents = detectLandingCommands(event.command);
      if (intents.length > 0 && (policy.landing?.enabled === true || intents.some((intent) => intent.gitDir !== undefined))) {
        const effectivePolicy = repo === undefined || !policy.landing?.enabled
          ? policy
          : (scopePolicyForHook(cwd, repo.root, policy, repo.projects.config) ?? policy);
        for (const intent of intents) {
          let targetRepo = repo;
          let targetResolved = resolvedPolicy;
          let targetPolicy = effectivePolicy;
          if (intent.gitDir !== undefined) {
            const intentCwd = resolve(cwd, intent.gitDir);
            const intentRoot = await repoRoot(intentCwd).catch(() => undefined);
            if (intentRoot === undefined) continue;
            targetRepo = await repository(args, intentRoot);
            targetResolved = await resolvePolicy(args, targetRepo);
            targetPolicy = scopePolicyForHook(intentCwd, targetRepo.root, targetResolved.policy, targetRepo.projects.config)
              ?? targetResolved.policy;
          }
          const landingRule = targetPolicy.landing;
          if (targetRepo === undefined || targetResolved === undefined || landingRule === undefined || !landingRule.enabled) {
            continue;
          }
          let ledger: readonly VerdictRecord[];
          let workItems: readonly WorkItem[];
          let policyHash: string;
          try {
            const state = await autopilotState(args, targetRepo.root);
            const [sharedLedger, workStore] = await Promise.all([
              loadSharedVerdictLedgerReadOnly(state.ledger, state.legacy),
              loadWorkStore(defaultWorkStorePath(state.evidenceDir)).catch(() => undefined),
            ]);
            ledger = sharedLedger.records;
            workItems = workStore?.items ?? [];
            policyHash = normalizedPolicyHash(targetRepo.root, state.repoCommonDir, targetResolved);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const failClosed = renderHookVerdict(harness, {
              action: 'block',
              reason: `Could not verify review evidence: ${message}.`,
              suggestedCommand: 'svega task status',
              ruleId: 'landing/required',
              origin: landingRule.origin,
              locked: landingRule.enforce === 'locked',
            });
            if (args.flag('json')) args.print(failClosed);
            else if (failClosed.stdout !== undefined) write(stdout, failClosed.stdout);
            if (failClosed.stderr !== undefined) write(stderr, failClosed.stderr);
            return failClosed.exitCode;
          }
          const repoSlug = targetRepo.org === undefined ? undefined : `${targetRepo.org}/${targetRepo.name}`;
          const hookRepo = targetRepo;
          const hookResolved = targetResolved;
          const hookPolicy = targetPolicy;
          const hookAuth = verdictAuthPolicy(args.env);
          const landingVerdict = await evaluateLandingGuard({
            intent,
            repoRoot: hookRepo.root,
            ...(repoSlug === undefined ? {} : { repoSlug }),
            rule: landingRule,
            ledger,
            workItems,
            policyHash,
            authPolicy: hookAuth,
            resolvePullRequest: resolvePullRequestViaGh(hookRepo.root, args.env, args.io.workExecutor),
            ...(hookPolicy.testBudget === undefined ? {} : {
              verifyTestBudget: async ({ baseSha, headSha, trunkSha: liveTrunkSha, record }) => {
                const signingKey = hookAuth.verifierSigningKey ?? hookAuth.signingKey;
                const checkRes = await checkCandidateTestBudget({
                  repoRoot: hookRepo.root,
                  cacheRoot: resolveCacheRoot(args.env),
                  baseSha,
                  headSha,
                  trunkSha: liveTrunkSha,
                  ownerId: record.ownerId,
                  verifierId: record.verifierId,
                  ...(signingKey === undefined ? {} : { signingKey }),
                  requireSignature: signingKey !== undefined || hookAuth.requireSignedReceipts === true,
                  policy: hookPolicy,
                  isTrusted: (origin) => isExecutableOriginTrusted(origin, hookRepo, hookResolved),
                  env: args.env,
                });
                return checkRes.valid && checkRes.receipt !== undefined
                  ? { valid: true, receiptDigest: checkRes.receipt.receiptDigest }
                  : { valid: false, reason: checkRes.reasons.join(' ') || 'Missing test-budget receipt.' };
              },
            }),
            deadlineMs: LANDING_GUARD_DEADLINE_MS,
          });
          if (landingVerdict.action === 'block') {
            const blocked = renderHookVerdict(harness, landingVerdict);
            if (args.flag('json')) args.print(blocked);
            else if (blocked.stdout !== undefined) write(stdout, blocked.stdout);
            if (blocked.stderr !== undefined) write(stderr, blocked.stderr);
            return blocked.exitCode;
          }
        }
      }
    }

    if (args.flag('json')) args.print(result);
    else if (result.stdout !== undefined) write(stdout, result.stdout);
    if (result.stderr !== undefined) write(stderr, result.stderr);
    return result.exitCode;
  } catch (error) {
    const reason = `Svega could not load hook policy. ${error instanceof Error ? error.message : String(error)}`;
    write(stderr, reason);
    if (harness === 'gemini' || harness === 'build') write(stdout, JSON.stringify({ decision: 'deny', reason }));
    if (harness === 'cursor') write(stdout, JSON.stringify({ permission: 'deny', user_message: reason, agent_message: reason }));
    return 2;
  }
}

function orchestrators(args: Invocation): number {
  const [action = 'list', kind] = args.positionals;
  if (action === 'list') {
    const statuses = detectOrchestrators({ homeDir: args.home, env: args.env });
    args.print(statuses, formatOrchestratorStatusText(statuses));
  } else if (action === 'setup-example' || action === 'snippet') {
    const selected = choose(required(kind, 'Worker tool'), ALL_ORCHESTRATORS, 'Worker tool');
    const snippet = renderOrchestratorIntegration(selected, args.value('svega-bin'));
    args.print({ kind: selected, snippet }, snippet);
  } else throw new Error(`Unknown worker-tools action: ${action}`);
  return 0;
}

async function updateBaselineForCommit(args: Invocation, repo: Repository, sha: string): Promise<{
  readonly path: string;
  readonly snapshot: BaselineSnapshot;
}> {
  const path = join(cacheFor(args, repo).baselineDir, `${sha}.json`);
  const { outputs } = await inspectChecks(args, repo.root, sha, true);
  const errors = outputs.flatMap(({ error }) => error === undefined ? [] : [error]);
  if (errors.length) throw new Error(`Baseline update failed\n${errors.join('\n')}`);
  const snapshot: BaselineSnapshot = { version: 1, fingerprints: outputs.flatMap(snapshotCheckFindings).sort() };
  await assertOutsideWorktree(repo.root, path);
  await saveBaseline(path, snapshot);
  return { path, snapshot };
}

async function baseline(args: Invocation): Promise<number> {
  const rawAction = args.positionals[0];
  if (rawAction !== undefined && rawAction !== 'show' && rawAction !== 'record') {
    throw new Error(`Unknown baseline action: ${rawAction}. Use show or record.`);
  }
  const repo = await repository(args);
  const base = args.value('base') ?? 'HEAD';
  const fastBaseSha = await tryResolveLooseCommit(repo.root, base);
  const sha = typeof fastBaseSha === 'string'
    ? fastBaseSha
    : (await execGit(repo.root, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`])).trim();
  const path = join(cacheFor(args, repo).baselineDir, `${sha}.json`);
  const dryRun = args.flag('dry-run');
  const update = rawAction === 'record' || args.flag('update');
  let snapshot = await loadBaseline(path);
  if (update && !dryRun) {
    snapshot = (await updateBaselineForCommit(args, repo, sha)).snapshot;
  }
  const action = dryRun && update ? 'Would update' : update ? 'Updated' : 'Read';
  args.print({ path, baseSha: sha, dryRun, updated: update && !dryRun, baseline: snapshot ?? null },
    `${action} baseline ${path} (${snapshot?.fingerprints.length ?? 0} fingerprints)`);
  return 0;
}

async function log(args: Invocation): Promise<number> {
  const repo = await repository(args);
  const limit = integer(args.value('limit') ?? '20', 'Log limit');
  const entries = (await readGateLog(cacheFor(args, repo).evidenceDir)).reverse().slice(0, limit);
  args.print(entries, entries.map(({ timestamp, stack, status, baseSha }) => `${timestamp} ${stack} ${status} ${baseSha}`).join('\n') || 'No gate runs recorded');
  return 0;
}

function formatCommandUsage(command: CanonicalCommand): string {
  const { usage } = commands[command];
  return `Usage: svega ${command}${usage ? ` ${usage}` : ''} [--cwd <dir>] [--home <dir>] [--json]`;
}

function helpJson() {
  const entries = Object.entries<CommandDefinition>(commands);
  return {
    primary: entries.filter(([, def]) => def.primary === true).map(([name]) => name),
    commands: entries.map(([name, { group, summary, usage }]) => ({ name, group, summary, usage })),
  };
}

function formatHelpText(all: boolean): string {
  const entries = Object.entries<CommandDefinition>(commands)
    .filter(([, def]) => all || def.primary === true);
  const width = Math.max(10, ...entries.map(([name]) => name.length + 2));
  const lines = [
    'Vega checks code changes and tracks tasks through review and merge.',
    '',
    'Usage: svega <command> [options]',
  ];
  for (const { id, heading } of commandGroupOrder) {
    const groupEntries = entries.filter(([, def]) => def.group === id);
    if (groupEntries.length === 0) continue;
    lines.push('', heading);
    for (const [name, { summary }] of groupEntries) {
      lines.push(`  ${name.padEnd(width)}${summary}`);
    }
  }
  if (!all) {
    lines.push('', 'In a coding tool, type /svega and say what you want built or fixed.');
  } else {
    lines.push('');
  }
  lines.push('Run "svega help --all" for every command, "svega <command> --help" for options.');
  return lines.join('\n');
}

function help(args: Invocation): number {
  if (args.flag('all')) {
    args.print(helpJson(), formatHelpText(true));
    return 0;
  }
  const target = args.positionals[0];
  if (target !== undefined) {
    const resolved = resolveCommand(target);
    if (resolved === undefined) throw new Error(`Unknown command: ${target}. Run: svega help --all`);
    args.print(helpJson(), formatCommandUsage(resolved.canonical));
    return 0;
  }
  args.print(helpJson(), formatHelpText(false));
  return 0;
}

function anyLegacyFleetParentExists(legacyPaths: readonly { readonly fleet: string }[]): boolean {
  if (legacyPaths.length === 0) return false;
  const checked = new Map<string, boolean>();
  for (const { fleet } of legacyPaths) {
    const genericDir = dirname(dirname(dirname(fleet)));
    let exists = checked.get(genericDir);
    if (exists === undefined) {
      exists = statSync(genericDir, { throwIfNoEntry: false })?.isDirectory() === true;
      checked.set(genericDir, exists);
    }
    if (exists) return true;
  }
  return false;
}

async function readFleetItemsReadOnly(
  args: Invocation,
  preResolved?: Pick<Awaited<ReturnType<typeof autopilotState>>, 'repoCommonDir' | 'evidenceDir' | 'legacy'>,
) {
  const { repoCommonDir, evidenceDir, legacy } = preResolved ?? await autopilotState(args);
  const path = defaultFleetStorePath({ evidenceDir });
  const checkLegacy = anyLegacyFleetParentExists(legacy);
  const [store, snapshots] = await Promise.all([
    loadFleetStore(path, repoCommonDir),
    checkLegacy ? Promise.all(legacy.map(({ fleet, root }) => loadFleetStore(fleet, root))) : Promise.resolve([]),
  ]);
  const existing = new Set(store.items.map(({ id }) => id));
  const additions = new Map(
    snapshots
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
      .flatMap(({ items }) => items)
      .filter(({ id }) => !existing.has(id))
      .map((item) => [item.id, item] as const),
  );
  return [...store.items, ...additions.values()];
}

async function readWorkItemsReadOnly(
  args: Invocation,
  preResolved?: Pick<Awaited<ReturnType<typeof autopilotState>>, 'evidenceDir'>,
): Promise<{ readonly items: readonly WorkItem[]; readonly warning?: string }> {
  try {
    const { evidenceDir } = preResolved ?? await autopilotState(args);
    return { items: (await loadWorkStore(defaultWorkStorePath(evidenceDir))).items };
  } catch (error) {
    return { items: [], warning: error instanceof Error ? error.message : String(error) };
  }
}

async function upgrade(args: Invocation): Promise<number> {
  const apply = args.flag('apply');
  const allPacks = args.flag('all-packs');
  const noBootstrap = args.flag('skip-generated-rules') || args.flag('no-bootstrap');
  const noHarnesses = args.flag('skip-integrations') || args.flag('no-harnesses');
  const checkRemote = args.flag('check-remote');
  const rawChannel = args.value('channel');
  const svegaBin = args.value('svega-bin');
  const currentVersion = cliVersion();

  if (rawChannel !== undefined && !checkRemote) {
    throw new Error('--channel requires --check-remote.');
  }

  if (checkRemote) {
    if (apply || allPacks || noBootstrap || noHarnesses) {
      throw new Error('--check-remote cannot be combined with --apply, --all-packs, --skip-integrations, or --skip-generated-rules.');
    }
    const channel = rawChannel === undefined
      ? undefined
      : rawChannel === 'github-main' || rawChannel === 'npm-latest'
        ? rawChannel
        : (() => { throw new Error(`Invalid --channel "${rawChannel}". Use github-main or npm-latest.`); })();
    const { result, exitCode } = await checkRemoteVersion({
      svegaRoot,
      installedVersion: currentVersion,
      ...(channel === undefined ? {} : { channel }),
      ...(args.io.remoteFetch === undefined ? {} : { fetchImpl: args.io.remoteFetch }),
      ...(args.io.remoteInstallInfo === undefined ? {} : { installInfo: args.io.remoteInstallInfo }),
    });
    args.print(result, formatRemoteVersionText(result));
    return exitCode;
  }

  const inspectOptions = {
    cwd: args.cwd,
    env: args.env,
    svegaRoot,
    currentVersion,
    allPacks,
    skipHarnesses: noHarnesses,
    skipBootstrap: noBootstrap,
    ...(args.homeOverride === undefined ? {} : { homeDir: args.homeOverride }),
    ...(svegaBin === undefined ? {} : { svegaBin }),
  };

  if (!apply) {
    const state = await inspectUpgradeState(inspectOptions);
    args.print(state.plan, formatUpgradePlanText(state.plan));
    return (state.plan.reconciliation?.unavailableCount ?? 0) > 0 ? 1 : 0;
  }

  let latestState: Awaited<ReturnType<typeof inspectUpgradeState>> | undefined;
  const registryPath = join(args.configDir, 'packs.json');

  const result = await executeUpgradeReconciliation({
    observe: async () => {
      const state = await inspectUpgradeState(inspectOptions);
      latestState = state;
      return {
        plan: state.plan,
        preparedUnits: state.preparedUnits,
        skippedActions: state.skippedActions,
      };
    },
    executeUnit: async (unit: PreparedUpgradeUnit): Promise<UpgradeUnitResult> => {
      const now = new Date().toISOString();
      switch (unit.kind) {
        case 'integrations': {
          await assertHarnessPaths(args);
          await installHarnesses({
            harnesses: [...unit.harnesses],
            homeDir: args.home,
            env: args.env,
            svegaRoot,
            currentVersion,
            ...(svegaBin === undefined ? {} : { svegaBin }),
          });
          const appliedAction: UpgradeAction = {
            kind: 'refresh-harnesses',
            target: unit.target,
            summary: `Refreshed hooks and skills for ${unit.target}`,
          };
          return { kind: 'applied', unitId: unit.unitId, actions: [appliedAction] };
        }
        case 'settings': {
          const currentGlobal = await loadSvegaConfig(unit.configPath);
          if (currentGlobal.source === 'file' && currentGlobal.config.lastInitVersion === unit.nextLastInitVersion) {
            return { kind: 'already-satisfied', unitId: unit.unitId };
          }
          if (currentGlobal.config.lastInitVersion !== unit.expectedLastInitVersion) {
            return {
              kind: 'stale',
              unitId: unit.unitId,
              detail: `Global config lastInitVersion changed on disk (expected ${unit.expectedLastInitVersion ?? 'unset'}, found ${currentGlobal.config.lastInitVersion ?? 'unset'}).`,
            };
          }
          await assertStatePaths(args, [unit.configPath]);
          await saveSvegaConfig({ ...currentGlobal.config, lastInitVersion: unit.nextLastInitVersion }, unit.configPath);
          const appliedAction: UpgradeAction = {
            kind: 'update-init-version',
            target: 'config.json',
            summary: `Recorded lastInitVersion ${unit.nextLastInitVersion} in config.json`,
          };
          return { kind: 'applied', unitId: unit.unitId, actions: [appliedAction] };
        }
        case 'rule-set': {
          const currentSha = await computeDirectorySha256(unit.localPath);
          if (currentSha !== unit.expectedSha256) {
            return {
              kind: 'stale',
              unitId: unit.unitId,
              detail: `Pack ${unit.packId} changed on disk since planning (expected ${unit.expectedSha256}, got ${currentSha}).`,
            };
          }

          const protectedPaths = unit.bootstrapStatePath === undefined
            ? [unit.manifestPath, registryPath]
            : [unit.manifestPath, registryPath, unit.bootstrapStatePath];
          await assertStatePaths(args, protectedPaths);
          if (latestState?.inRepo) {
            await assertOutsideAllWorktrees(latestState.worktreeRoot, ...protectedPaths);
          }

          const [prevManifestBytes, prevRegistryBytes, prevStateBytes] = await Promise.all([
            readBytesIfExists(unit.manifestPath),
            readBytesIfExists(registryPath),
            unit.bootstrapStatePath === undefined ? undefined : readBytesIfExists(unit.bootstrapStatePath),
          ]);
          let modifiedManifest = false;
          let modifiedRegistry = false;
          let modifiedState = false;

          try {
            await assertWritableIfExists(unit.manifestPath);
            await writeJsonAtomic(unit.manifestPath, unit.nextManifest);
            modifiedManifest = true;

            const newSha = await computeDirectorySha256(unit.localPath);
            const currentRegistrations = await loadPackRegistry(registryPath);
            const nextRegistrations = currentRegistrations.map((entry) =>
              entry.id === unit.packId ? { ...entry, sha256: newSha, lastSyncedAt: now } : entry,
            );
            await assertWritableIfExists(registryPath);
            await savePackRegistry(nextRegistrations, registryPath);
            modifiedRegistry = true;

            if (unit.nextBootstrapState !== undefined && unit.bootstrapStatePath !== undefined) {
              await assertWritableIfExists(unit.bootstrapStatePath);
              await writeJsonAtomic(unit.bootstrapStatePath, unit.nextBootstrapState);
              modifiedState = true;
            }
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            try {
              if (modifiedState && unit.bootstrapStatePath !== undefined) {
                await restoreBytesOrRemove(unit.bootstrapStatePath, prevStateBytes);
              }
              if (modifiedRegistry) await restoreBytesOrRemove(registryPath, prevRegistryBytes);
              if (modifiedManifest) await restoreBytesOrRemove(unit.manifestPath, prevManifestBytes);
              return { kind: 'rolled-back', unitId: unit.unitId, detail };
            } catch (rollbackError) {
              const rbDetail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
              return {
                kind: 'recovery-required',
                unitId: unit.unitId,
                detail: `${detail} (rollback failed: ${rbDetail})`,
              };
            }
          }

          const unitApplied: UpgradeAction[] = [];
          if (unit.didMigrate) {
            unitApplied.push({
              kind: 'migrate-pack',
              target: unit.packId,
              summary: unit.migrationChanges.join('; '),
            });
          }
          if (unit.didBootstrap) {
            unitApplied.push({
              kind: 'refresh-bootstrap',
              target: unit.packId,
              summary: `Applied ${unit.bootstrapWritten.join(', ')} to ${unit.packId}`,
            });
          }
          return { kind: 'applied', unitId: unit.unitId, actions: unitApplied };
        }
      }
    },
  });

  args.print(result, formatUpgradeApplyText(result));
  return result.outcome === 'clean' ? 0 : 1;
}

async function status(args: Invocation): Promise<number> {
  const repo = await repository(args);
  const headSha = await resolveCommit(repo.root, 'HEAD').catch(() => undefined);
  const hasBase = headSha !== undefined;
  const cachePaths = resolveCachePaths(repo.stack, computeWorktreeId(repo.root), args.env);
  const apPromise = autopilotState(args, args.cwd, repo.root);
  const [resolved, changed, fleetItems, workRead, upgradeState, lastFormalRun, dirtyText] = await Promise.all([
    resolvePolicy(args, repo),
    hasBase ? computeChangedScope(repo.root) : undefined,
    apPromise.then((st) => readFleetItemsReadOnly(args, st)),
    apPromise.then(
      (st) => readWorkItemsReadOnly(args, st),
      (error: unknown) => ({ items: [] as readonly WorkItem[], warning: error instanceof Error ? error.message : String(error) }),
    ),
    inspectUpgradeState({
      cwd: repo.root,
      preResolvedWorktreeRoot: repo.root,
      env: args.env,
      svegaRoot,
      currentVersion: cliVersion(),
      ...(args.homeOverride === undefined ? {} : { homeDir: args.homeOverride }),
    }),
    loadFormalLastRun(cachePaths.evidenceDir),
    tryIsWorktreeCleanAtHead(repo.root).then((clean) =>
      clean === true ? '' : execGit(repo.root, ['status', '--porcelain', '--untracked-files=all']).catch(() => '')),
  ]);
  const workItems = workRead.items;
  const readiness = readinessFor(repo, resolved, undefined, changed?.changedFiles ?? []);
  const modelCatalog = discoverModelCatalog({
    worktreeRoot: repo.root,
    worktreeRootIsReal: true,
    repositoryModelDirs: resolved.policy.repositoryModelDirs.map((entry) => entry.dir),
    packFormalDirs: resolved.policy.formalDirs.map(({ dir, origin }) => ({
      dir: policyAsset(dir, origin),
      packId: origin.packId,
      packScope: origin.scope,
    })),
  });
  const hasModelsSurface = modelCatalog.entries.length > 0
    || modelCatalog.roots.length > 0
    || modelCatalog.diagnostics.length > 0
    || resolved.policy.requiredModelChecks.length > 0;
  const dirty = dirtyText.trim().length > 0;
  const modelStatus = !hasModelsSurface
    ? undefined
    : (() => {
        const mapped = modelCatalog.entries.filter((entry) => entry.coveredFiles.length > 0).length;
        const covering = modelCatalog.entries.filter((entry) =>
          matchCoveredPaths(entry, changed?.changedFiles ?? [], repo.root).length > 0,
        );
        const firstSpec = covering[0]?.id ?? modelCatalog.entries[0]?.id;
        let lastCheckLabel: string;
        if (lastFormalRun === undefined) {
          lastCheckLabel = firstSpec === undefined
            ? 'never run'
            : `never run (run svega check-model --spec ${firstSpec} --verify-mutants)`;
        } else if (dirty || (headSha !== undefined && lastFormalRun.headSha !== headSha)) {
          lastCheckLabel = `stale (${dirty ? 'dirty worktree' : 'HEAD changed'})`;
        } else if (lastFormalRun.warnings.length > 0 && lastFormalRun.status === 'pass') {
          lastCheckLabel = `inconclusive (${lastFormalRun.warnings[0]})`;
        } else {
          lastCheckLabel = `${lastFormalRun.status} (at HEAD)`;
        }
        const coverPhrase = covering.length === 1 ? '1 covers this change' : `${covering.length} cover this change`;
        return {
          mapped,
          total: modelCatalog.entries.length,
          required: resolved.policy.requiredModelChecks.length,
          coveringCurrentChange: covering.length,
          ...(lastFormalRun === undefined ? {} : { lastRun: lastFormalRun }),
          line: `  Models  ${mapped} mapped, ${coverPhrase} · Last check: ${lastCheckLabel}`,
        };
      })();
  const openWork = workItems.filter(isOpenWorkItem);
  const openFleet = fleetItems.filter(({ stage }) => stage !== 'merged' && stage !== 'stopped' && stage !== 'failed');
  const openSummary = openWork.length > 0
    ? openWork.map((item) => ({
        id: item.id,
        displayId: formatTaskDisplayId(item.id),
        title: item.title,
        stage: item.stage,
        stageLabel: formatTaskStageLabel(item),
        ...(item.pr !== undefined && item.pr > 0 ? { pr: item.pr } : {}),
      }))
    : openFleet.map(({ id, title, stage, prNumber }) => ({
        id,
        title,
        stage,
        ...(prNumber !== undefined && prNumber > 0 ? { pr: prNumber } : {}),
      }));
  const next = readiness.level === 'built-in-only' || readiness.gaps[0]?.id === 'checks-untrusted'
    ? (readiness.next ?? SETUP_NEXT_STEP)
    : openWork.length > 0
      ? 'svega task next'
      : openFleet.length > 0
        ? 'svega parallel-tasks summary'
        : readiness.gaps[0] !== undefined
          ? readiness.gaps[0].fix
          : 'In your coding tool: /svega <what you want built or fixed>';

  const repoLabel = repo.org === undefined ? repo.name : `${repo.org}/${repo.name}`;
  const setupLabel = formatReadinessLevelLabel(readiness.level);
  const gateLine = readiness.level === 'built-in-only'
    ? `  Check setup  ${setupLabel} (${readiness.gaps[0]?.why ?? 'no rule set defines a check or test for this repository'})`
    : `  Check setup  ${setupLabel} (${readiness.gate.effective.length} configured checks)`;
  const skippedLines = readiness.gate.vacuous
    .filter(({ kind }) => kind === 'no-input' || kind === 'misconfigured')
    .map(({ id, reason }) => `  Skipped ${id}: ${reason}`);
  const ungatedLines = readiness.gate.ungated.length > 0
    ? [`  Outside the configured checks  ${formatUngatedList(readiness.gate.ungated)}`]
    : [];
  const modelLines = modelStatus === undefined ? [] : [modelStatus.line];
  const warningLines = workRead.warning === undefined
    ? []
    : [`  Warning  Could not read task store: ${workRead.warning}`];
  const openLine = openWork.length > 0
    ? (() => {
      if (openWork.length === 1 && openWork[0] !== undefined) {
        const only = openWork[0];
        const prSuffix = only.pr !== undefined && only.pr > 0 ? ` · PR #${only.pr}` : '';
        return `  Open task  ${formatTaskLabel(only)} · ${formatTaskStageLabel(only)}${prSuffix}`;
      }
      const shown = openWork.slice(0, 5).map((item) => {
        const prSuffix = item.pr !== undefined && item.pr > 0 ? ` (PR #${item.pr})` : '';
        return `${formatTaskLabel(item)} · ${formatTaskStageLabel(item)}${prSuffix}`;
      });
      const extra = openWork.length - shown.length;
      return `  Open tasks  ${openWork.length}: ${shown.join(', ')}${extra > 0 ? `, and ${extra} more` : ''}`;
    })()
    : openFleet.length > 0
      ? (() => {
        const shown = openFleet.slice(0, 5).map(({ id, title, stage, prNumber }) =>
          `${id}  ${title} · ${stage}${prNumber !== undefined && prNumber > 0 ? ` (PR #${prNumber})` : ''}`);
        const extra = openFleet.length - shown.length;
        return `  Open   ${openFleet.length} ${openFleet.length === 1 ? 'record' : 'records'}: ${shown.join(', ')}${extra > 0 ? `, and ${extra} more` : ''}`;
      })()
      : '  Open   none';
  const upgradePlan = upgradeState.plan;
  const upgradeLines = upgradePlan.upToDate
    ? []
    : (() => {
      const reconciliation = upgradePlan.reconciliation;
      const autoCount = reconciliation?.autoCount ?? upgradePlan.actions.length;
      const manualCount = (reconciliation?.manualCount ?? 0) + (reconciliation?.unavailableCount ?? 0);
      if (autoCount > 0 && manualCount === 0) {
        return [`  Upgrade  ${autoCount} ${autoCount === 1 ? 'update' : 'updates'} available for v${upgradePlan.currentVersion} — run svega upgrade --apply`];
      }
      if (autoCount > 0 && manualCount > 0) {
        return [`  Upgrade  ${autoCount} automatic ${autoCount === 1 ? 'update' : 'updates'}, ${manualCount} manual ${manualCount === 1 ? 'item' : 'items'} — run svega upgrade --apply`];
      }
      const totalManual = manualCount || upgradePlan.findings.length;
      return [`  Upgrade  ${totalManual} manual ${totalManual === 1 ? 'item' : 'items'} need attention — ${upgradePlan.next}`];
    })();

  const data = {
    repo: {
      name: repo.name,
      ...(repo.org === undefined ? {} : { org: repo.org }),
      stack: repo.stack,
      root: repo.root,
    },
    readiness,
    ...(modelStatus === undefined ? {} : {
      models: {
        mapped: modelStatus.mapped,
        total: modelStatus.total,
        required: modelStatus.required,
        coveringCurrentChange: modelStatus.coveringCurrentChange,
        ...(modelStatus.lastRun === undefined ? {} : { lastRun: modelStatus.lastRun }),
      },
    }),
    open: openSummary,
    ...(workRead.warning === undefined ? {} : { workStoreWarning: workRead.warning }),
    upgrade: upgradePlan,
    next,
  };
  const text = [
    `Vega · ${repoLabel} (${repo.stack})`,
    gateLine,
    ...skippedLines,
    ...ungatedLines,
    ...modelLines,
    ...warningLines,
    openLine,
    ...upgradeLines,
    `  Next   ${next}`,
  ].join('\n');
  args.print(data, text);
  return 0;
}

function updatesConfig(command: CanonicalCommand, args: Invocation): boolean {
  const [action] = args.positionals;
  switch (command) {
    case 'init': return !args.flag('dry-run');
    case 'upgrade': return args.flag('apply') && !args.flag('check-remote');
    case 'config': return action === 'set' || action === 'add-resolver' || action === 'remove-resolver';
    case 'trust': return action === 'approve' || action === 'revoke' || action === 'add-source' || action === 'remove-source';
    case 'pack': return action === 'register' || action === 'add' || action === 'unregister' || action === 'remove'
      || action === 'sync' || action === 'add-pattern-check' || action === 'add-rule'
      || (action === 'synth-rule' && args.value('promote') !== undefined)
      || ((action === 'generate' || action === 'bootstrap' || action === 'migrate') && args.flag('apply'));
    case 'agents': return action !== undefined && action !== 'list' && action !== 'economics' && action !== 'compare' && action !== 'identities' && action !== 'executions' && action !== 'record-execution' && action !== 'record-cost';
    case 'repositories': return action !== undefined && action !== 'show';
    case 'extensions': return action === 'suggest' ? args.flag('apply') : action !== undefined && action !== 'list';
    default: return false;
  }
}

async function execute(command: CanonicalCommand, args: Invocation, invokedAs: string): Promise<number> {
  if (!updatesConfig(command, args)) return runCommand(command, args, invokedAs);
  const dir = join(args.configDir, 'locks');
  await assertStatePaths(args, [dir]);
  const lock = await acquireLock(dir, 'cli-config');
  try {
    return await runCommand(command, args, invokedAs);
  } finally {
    await releaseLock(lock);
  }
}

async function runCommand(command: CanonicalCommand, args: Invocation, invokedAs: string): Promise<number> {
  switch (command) {
    case 'doctor': {
      const report = await inspectDoctor(args, true);
      args.print(report, formatDoctorReportText(report));
      return report.status === 'error' ? 1 : 0;
    }
    case 'init': return init(args);
    case 'status': return status(args);
    case 'help': return help(args);
    case 'config': return configure(args);
    case 'trust': return trust(args);
    case 'pack': return pack(args, invokedAs === 'evolve' ? 'find-recurring-issues' : 'list');
    case 'context': return context(args);
    case 'check': return check(args, invokedAs === 'nightly-audit' || args.flag('full'));
    case 'audit-architecture': return auditArchitecture(args);
    case 'job-run': return mission(args);
    case 'test': return runTests(args);
    case 'test-ui': return verify(args);
    case 'check-api': return contract(args);
    case 'check-model': return formal(args);
    case 'suggest-tasks': {
      if (invokedAs === 'ticket-harvester') return scout(args, ['tickets']);
      if (invokedAs === 'impact-scout') return scout(args, ['impact']);
      return scout(args);
    }
    case 'run-summary': return digest(args);
    case 'schedule': return schedule(args);
    case 'agents': return agents(args);
    case 'repositories': return scope(args);
    case 'extensions': return extend(args);
    case 'integrations': return install(args);
    case 'upgrade': return upgrade(args);
    case 'hook': return hook(args);
    case 'worker-tools': return orchestrators(args);
    case 'baseline': return baseline(args);
    case 'check-history': return log(args);
    case 'pr': return prCommand(args, invokedAs === 'verdict' ? 'verdict' : invokedAs === 'land' ? 'land' : 'pr');
    case 'parallel-tasks': return fleet(args);
    case 'task': return work(args);
    case 'select-agent': return dispatch(args, 'route');
    case 'run-agent': return dispatch(args, 'run');
    case 'run-jobs': return dispatch(args, 'batch');
    case 'fix-suggestions': return mission(args, true);
  }
}

function splitCommand(argv: readonly string[]) {
  let index = 0;
  while (index < argv.length) {
    const value = argv[index];
    if (value === undefined) break;
    if (value === '--cwd' || value === '--home') index += 2;
    else if (value === '--json' || /^--(?:cwd|home)=/.test(value)) index++;
    else break;
  }
  return { command: argv[index], args: [...argv.slice(0, index), ...argv.slice(index + 1)] };
}

function splitResolverArgs(command: CanonicalCommand, args: readonly string[]) {
  if (command === 'task') {
    const separator = args.indexOf('--');
    if (separator >= 0) {
      return { options: args.slice(0, separator), commandArgs: args.slice(separator + 1) };
    }
    return { options: args, commandArgs: [] };
  }
  const index = command === 'config' && args.includes('add-resolver')
    ? args.findIndex((value) => value === '--command' || value.startsWith('--command=')) : -1;
  if (index < 0) return { options: args, commandArgs: [] };
  const options = args.slice(0, index);
  const argument = args[index];
  const commandArgs = argument?.startsWith('--command=') ? [argument.slice('--command='.length)] : [];
  for (let cursor = index + 1; cursor < args.length; cursor++) {
    const value = args[cursor];
    if (value === undefined) break;
    if (value === '--') {
      commandArgs.push(...args.slice(cursor + 1));
      break;
    }
    if (value === '--cwd' || value === '--home') {
      options.push(value, required(args[++cursor], value));
    } else if (value === '--json' || /^--(?:cwd|home)=/.test(value)) {
      options.push(value);
    } else {
      commandArgs.push(value);
    }
  }
  return { options, commandArgs };
}

function isPlanNextTaskSubcommand(args: readonly string[], options: ParseArgsOptionsConfig): boolean {
  try {
    const { positionals } = parseArgs({ args, options, strict: false, allowPositionals: true });
    return positionals[0] === 'plan-next';
  } catch {
    let index = 0;
    while (index < args.length) {
      const value = args[index];
      if (value === undefined || value === '--') return false;
      if (value.startsWith('--')) {
        const name = value.slice(2).split('=', 1)[0];
        const definition = name === undefined ? undefined : options[name];
        if (!value.includes('=') && definition?.type === 'string') index++;
        index++;
        continue;
      }
      if (value.startsWith('-')) {
        index++;
        continue;
      }
      return value === 'plan-next';
    }
    return false;
  }
}

function validatePlanNextTaskUsage(args: readonly string[], hasSeparator: boolean): void {
  const usage = 'Usage: svega task plan-next --json';
  const positionals = args.filter((value) => value === 'plan-next');
  const flags = args.filter((value) => value !== 'plan-next');
  const jsonCount = flags.filter((value) => value === '--json').length;
  const helpCount = flags.filter((value) => value === '--help' || value === '-h').length;
  const validFlags = flags.every((value) => value === '--json' || value === '--help' || value === '-h');
  const oneHelpSpelling = helpCount === 0 || (
    helpCount === 1 && flags.includes('--help') !== flags.includes('-h')
  );
  if (hasSeparator || positionals.length !== 1 || !validFlags || jsonCount > 1 || !oneHelpSpelling
    || (helpCount === 0 && jsonCount !== 1)) {
    throw new Error(usage);
  }
}

export async function runCli(argv: readonly string[], io: CliIO = {}): Promise<number> {
  enterGitCliTurnScope();
  enterDoctorCliTurnScope();
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  try {
    const { command: rawCommand, args } = splitCommand(argv);
    const featureAction = rawCommand === 'pr'
      ? parseArgs({ args, options: { ...globalOptions, ...commands.pr.options }, strict: false }).positionals[0] : undefined;
    if (featureAction === 'verify-features' || featureAction === 'check-features') {
      try {
        parseFeatureArguments(args);
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Invalid feature arguments';
        if (featureAction === 'check-features') {
          if (args.includes('--json')) write(stdout, JSON.stringify({ pr: null, head: null, trunk: null,
            candidateTree: null, mode: null, valid: false, eligible: false, reasons: [reason], risk: null }));
          else write(stderr, `svega: ${reason}`);
          return 1;
        }
        if (args.includes('--json')) write(stdout, JSON.stringify({ pr: null, head: null,
          trunk: null, candidateTree: null, valid: false, receiptPath: null, reasons: [reason] }));
        else write(stderr, `svega: ${reason}`);
        return 1;
      }
    }
    if (rawCommand === '--version' || rawCommand === '-v') {
      write(stdout, args.includes('--json') ? JSON.stringify({ version: cliVersion() }) : `svega ${cliVersion()}`);
      return 0;
    }
    if (rawCommand === '--help' || rawCommand === '-h') {
      write(stdout, args.includes('--json') ? JSON.stringify(helpJson(), null, 2) : formatHelpText(args.includes('--all')));
      return 0;
    }
    let command = rawCommand;
    if (command === undefined) {
      const { values } = parseArgs({ args, options: globalOptions, allowPositionals: true });
      if (values.help) {
        write(stdout, values.json ? JSON.stringify(helpJson(), null, 2) : formatHelpText(false));
        return 0;
      }
      const base = resolve(io.cwd ?? process.cwd());
      const cwd = resolve(base, typeof values.cwd === 'string' ? values.cwd : '.');
      const inRepo = await gitWorktreeRoot(cwd).then(() => true, () => false);
      if (!inRepo) {
        write(stdout, values.json ? JSON.stringify(helpJson(), null, 2) : formatHelpText(false));
        return 0;
      }
      command = 'status';
    }
    const resolved = resolveCommand(command);
    if (resolved === undefined) throw new Error(`Unknown command: ${command}. Run: svega help --all`);
    const { canonical, invokedAs } = resolved;
    const definition = commands[canonical];
    let options: ParseArgsOptionsConfig = { ...globalOptions, ...definition.options };
    const parsed = splitResolverArgs(canonical, args);
    if (canonical === 'task' && isPlanNextTaskSubcommand(parsed.options, options)) {
      validatePlanNextTaskUsage(parsed.options, args.includes('--'));
    }
    if (canonical === 'task'
      && parseArgs({ args: parsed.options, options: globalOptions, strict: false }).positionals[0] === 'dispatch') {
      options.action = option;
    }
    if (invokedAs === 'pr' && parseArgs({ args: parsed.options, options, strict: false }).positionals[0] === 'list-holds') {
      options = { ...globalOptions };
    }
    if (invokedAs === 'pr' && parseArgs({ args: parsed.options, options, strict: false }).positionals[0] === 'resolve-hold') {
      options = { ...globalOptions, by: option, reason: option, 'recheck-ref': option };
    }
    if (canonical === 'agents') {
      const action = parseArgs({ args: parsed.options, options, strict: false }).positionals[0];
      if (action !== 'compare') delete options.input;
      if (action === 'record-cost') {
        delete options.samples;
        delete options.recommend;
      } else {
        delete options['run-id'];
        delete options['job-id'];
        delete options.attempt;
        delete options['cost-usd'];
      }
    }
    const singleUse = canonical === 'job-run' ? [{ owners: ['run'], names: ['parallel', 'max-diff-lines'] }]
      : canonical === 'task' ? [
          { owners: ['add', 'run-checks', 'gate'], names: ['model', 'harness'] },
          { owners: ['run-checks', 'gate'], names: ['max-diff-lines', 'hard-max-diff-lines'] },
          { owners: ['split'], names: ['children'] },
          { owners: ['check-merge', 'merge', 'land'], names: ['dry-run'] },
          { owners: ['check-merge', 'merge'], names: ['merge-commit'] },
          { owners: ['record-review', 'verdict'], names: ['scope-target', 'scope-decision', 'scope-reason'] },
        ] : [];
    if (singleUse.length > 0) {
      const { positionals: [action = 'run'], tokens } = parseArgs({ args: parsed.options, options, strict: false, tokens: true });
      for (const { owners, names } of singleUse) {
        for (const name of names) {
          if (!owners.includes(action)) delete options[name];
          else if (tokens.filter((token) => token.kind === 'option' && token.name === name).length > 1) {
            throw new Error(`--${name} may be given only once`);
          }
        }
      }
    }
    if (canonical === 'audit-architecture') {
      const { tokens } = parseArgs({ args: parsed.options, options, strict: false, tokens: true });
      for (const name of ['policy', 'base', 'head']) {
        if (tokens.filter((token) => token.kind === 'option' && token.name === name).length > 1) {
          throw new Error(`--${name} may be given only once`);
        }
      }
    }
    const { values, positionals } = parseArgs({
      args: canonical === 'check' ? expandFileOptions(parsed.options) : parsed.options,
      options, allowPositionals: true,
    });
    const recheckCount = parsed.options.filter((token) => token === '--recheck-features' || token.startsWith('--recheck-features=')).length;
    const recordHolds = parsed.options.some((token) => token === '--record-holds' || token.startsWith('--record-holds='));
    if (recheckCount > 0 && (invokedAs !== 'pr' || positionals[0] !== 'watch-post-merge')) {
      throw new Error('--recheck-features is only valid for pr watch-post-merge');
    }
    if (recheckCount > 1) throw new Error('--recheck-features may be given only once');
    if (recordHolds) {
      if (invokedAs !== 'pr') throw new Error('--record-holds is only valid for pr watch-post-merge');
      assertHoldRecordingOptions(parsed.options);
    }
    if (values.help) {
      write(stdout, values.json ? JSON.stringify(helpJson(), null, 2) : formatCommandUsage(canonical));
      return 0;
    }
    const base = resolve(io.cwd ?? process.cwd());
    const cwd = resolve(base, typeof values.cwd === 'string' ? values.cwd : '.');
    const homeOverride = typeof values.home === 'string' ? resolve(base, values.home) : undefined;
    const env = environmentForHome(homeOverride, io.env ?? process.env);
    const home = resolve(homeOverride ?? env.HOME ?? homedir());
    const configDir = defaultSvegaConfigDir(homeOverride ?? (env.XDG_CONFIG_HOME ? undefined : home), env);
    return await withAmbientEnv(env, () => execute(canonical, {
      cwd, home, env, configDir, positionals, io, commandArgs: parsed.commandArgs, optionTokens: parsed.options,
      ...(homeOverride === undefined ? {} : { homeOverride }),
      value: (name) => typeof values[name] === 'string' ? values[name] : undefined,
      flag: (name) => values[name] === true,
      list: (name) => {
        const value = values[name];
        return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
      },
      print: (data, text) => write(stdout, values.json || text === undefined ? JSON.stringify(data, null, 2) : text),
    }, invokedAs));
  } catch (error) {
    write(stderr, `svega: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    leaveGitCliTurnScope();
    leaveDoctorCliTurnScope();
  }
}
