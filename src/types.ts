export type StackId =
  | 'node-ts'
  | 'nextjs'
  | 'nestjs'
  | 'vue'
  | 'flutter'
  | 'mcp'
  | 'infra'
  | 'generic';

export type PackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

export type PolicyPreset = 'strict' | 'standard' | 'off';

export type OrchestratorKind =
  | 'git-worktree'
  | 't3'
  | 'orca'
  | 'conductor'
  | 'superset'
  | 'vibe-kanban';

export type PstackMode = 'auto' | 'on' | 'off';

export interface PstackState {
  readonly detected: boolean;
  readonly enabled: boolean;
  readonly mode: PstackMode;
  readonly source: 'env' | 'cli' | 'repo' | 'global' | 'default';
  readonly skillPath?: string;
  readonly adapterPath?: string;
}

export interface CustomResolverConfig {
  readonly scheme: string;
  readonly command: readonly string[];
  readonly description?: string;
}

export interface SvegaGlobalConfig {
  readonly version: 1;
  readonly pstack: {
    readonly mode: PstackMode;
  };
  readonly policyPreset: PolicyPreset;
  readonly packResolvers: readonly CustomResolverConfig[];
  readonly lastInitVersion?: string;
}

export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export interface FixedTestResult {
  readonly path: string;
  readonly sourceDigest: string;
  readonly names: readonly string[];
  readonly failed: readonly string[];
  readonly exitCode: 0 | 1;
  readonly stdoutDigest: string;
  readonly stderrDigest: string;
}

export interface FixedTestPair {
  readonly existing: FixedTestResult;
  readonly requirement: FixedTestResult;
}

export interface ChangedScope {
  readonly baseRef: string;
  readonly baseSha: string;
  readonly changedFiles: readonly string[];
  readonly changedLines: ReadonlyMap<string, readonly LineRange[]>;
}

export interface TargetProfile {
  readonly stack: StackId;
  readonly worktreeRoot: string;
  readonly worktreeId: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly scope: ChangedScope;
  readonly projectName: string;
  readonly packageManager?: PackageManager;
  readonly workspaceRoots: readonly string[];
  readonly policyPreset: PolicyPreset;
}

export type PackScope = 'personal' | 'org' | 'team' | 'product' | 'project';

export type PackLayer = 'core' | PackScope | 'repo';

export type EnforcementLevel = 'default' | 'locked';

export interface PackOrigin {
  readonly packId: string;
  readonly scope: PackLayer;
  readonly source?: string;
  readonly packDir?: string;
}

export interface PackMatch {
  readonly orgs?: readonly string[];
  readonly repos?: readonly string[];
  readonly paths?: readonly string[];
  readonly stacks?: readonly StackId[];
  readonly dependencies?: readonly string[];
  readonly files?: readonly string[];
}

export type PathMatchMode = 'auto' | 'prefix' | 'glob' | 'exact' | 'segment';

export interface ProtectedPathRule {
  readonly id: string;
  readonly pattern: string;
  readonly matchMode?: PathMatchMode;
  readonly reason: string;
  readonly suggestedCommand: string;
  readonly enforce?: EnforcementLevel;
  readonly disabled?: boolean;
}

export interface BlockedCommandRule {
  readonly id: string;
  readonly match: string;
  readonly isRegex?: boolean;
  readonly reason: string;
  readonly suggestedCommand: string;
  readonly enforce?: EnforcementLevel;
  readonly disabled?: boolean;
}

export interface PatternCheckDefinition {
  readonly id: string;
  readonly pattern: string;
  readonly isRegex?: boolean;
  readonly files?: string;
  readonly reason: string;
  readonly suggestedFix?: string;
  readonly severity?: GateSeverity;
  readonly ratchetMode?: RatchetMode;
  readonly enforce?: EnforcementLevel;
  readonly disabled?: boolean;
}

export interface LandingVerdictRule {
  readonly enabled: boolean;
  readonly enforce?: EnforcementLevel;
  readonly branches?: readonly string[];
}

export type FindingParserId =
  | 'exit-code'
  | 'vega-json'
  | 'eslint-json'
  | 'tsc'
  | 'depcruise-json'
  | 'sarif';

export type CustomCheckEvidence = 'static' | 'exercise';

export interface CustomCheckDefinition {
  readonly id: string;
  readonly command: string;
  readonly tool?: GateTool;
  readonly parser?: FindingParserId;
  readonly ratchetMode?: RatchetMode;
  readonly cwd?: string;
  readonly description?: string;
  readonly required?: boolean;
  readonly timeoutMs?: number;
  readonly evidence?: CustomCheckEvidence;
  readonly enforce?: EnforcementLevel;
  readonly disabled?: boolean;
}

export interface EnvFileAssertion {
  readonly path: string;
  readonly equals: Readonly<Record<string, string>>;
}

export interface TestModeSpec {
  readonly command: string;
  readonly isolatedCommand?: string;
  readonly scrubEnv?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly requireEnvFile?: EnvFileAssertion;
  readonly readOnlyWorktree?: boolean;
  readonly description?: string;
  readonly enforce?: EnforcementLevel;
  readonly disabled?: boolean;
}

export type CostMetric =
  | 'units'
  | 'cases'
  | 'sourceBytes'
  | 'spawnAttempts'
  | 'workerStarts'
  | 'realTimerRequests'
  | 'requestedDelayMs'
  | 'blockingWaits'
  | 'networkAttempts'
  | 'fsOps'
  | 'fixtureBytes'
  | 'moduleBytes'
  | 'fuel';

export type Assurance = 'observed' | 'enforced';

export type CostLimits = Readonly<Partial<Record<CostMetric, number>>>;

export type TestBudgetAdapter =
  | 'auto'
  | 'node-test'
  | 'jest'
  | 'vitest'
  | 'pytest'
  | 'go-test'
  | 'libtest'
  | 'dart-test'
  | 'generic';

export interface ModeBudget {
  readonly adapter?: TestBudgetAdapter;
  readonly existingCases?: 'capped' | 'nonincreasing';
  readonly require?: Readonly<Partial<Record<CostMetric, Assurance>>>;
  readonly unit?: CostLimits;
  readonly suite?: CostLimits;
}

export interface TestBudgetSpec {
  readonly version: 1;
  readonly enforce?: EnforcementLevel;
  readonly modes: Readonly<Record<string, ModeBudget>>;
}

export interface ResolvedModeBudget extends ModeBudget {
  readonly origins: readonly PackOrigin[];
  readonly locked: boolean;
}

export interface ResolvedTestBudget {
  readonly version: 1;
  readonly enforce: EnforcementLevel;
  readonly modes: Readonly<Record<string, ResolvedModeBudget>>;
  readonly origins: readonly PackOrigin[];
}

export type MetricReading =
  | { readonly kind: 'known'; readonly assurance: Assurance; readonly value: number; readonly boundary: string }
  | { readonly kind: 'partial' | 'unsupported'; readonly reason: string };

export type BudgetDecision =
  | {
      readonly kind: 'pass';
      readonly evidenceDigest: string;
      readonly scope: 'structural' | 'affected' | 'review' | 'candidate';
      readonly coverage: 'structural-only' | 'observed' | 'enforced';
    }
  | { readonly kind: 'violation'; readonly findings: readonly GateFinding[] }
  | { readonly kind: 'incomplete'; readonly reasons: readonly string[] };

export interface TestBudgetGateOutcome {
  readonly mode: string;
  readonly adapter: TestBudgetAdapter;
  readonly decision: BudgetDecision;
  readonly baseUnits: number;
  readonly headUnits: number;
  readonly headSourceBytes: number;
  readonly provisional: boolean;
  readonly durationMs: number;
}

export interface TestBudgetPlan {
  readonly mode: string;
  readonly budget: ModeBudget;
  readonly explicit: boolean;
  readonly baseSha?: string;
  readonly scopeOverride?: 'affected' | 'review';
}

export interface TestImpactSelection {
  readonly baseRef: string;
  readonly baseSha: string;
  readonly changedFiles: readonly string[];
  readonly mode: 'empty' | 'subset' | 'widened-full';
  readonly selectedUnits: readonly string[];
  readonly totalUnits: number;
  readonly widenedReason?: string;
  readonly reasons: Readonly<Record<string, readonly string[]>>;
}

export interface TestBudgetFirstEffect {
  readonly metric: CostMetric;
  readonly detail: string;
  readonly callerLocation?: string;
}

export interface TestBudgetRunReport {
  readonly mode: string;
  readonly adapter: TestBudgetAdapter;
  readonly observed: boolean;
  readonly decision: BudgetDecision;
  readonly totalUnits: number;
  readonly totalCases?: number;
  readonly firstEffects?: Readonly<Record<string, readonly TestBudgetFirstEffect[]>>;
}

export interface TestBudgetModeReceipt {
  readonly adapter: TestBudgetAdapter;
  readonly coverage: 'structural-only' | 'observed' | 'enforced';
  readonly scope: 'candidate';
  readonly evidenceDigest: string;
  readonly decision: 'pass';
  readonly totalUnits: number;
  readonly totalCases?: number;
}

export interface TestBudgetReceipt {
  readonly schema: 'svega-test-budget-receipt-v1';
  readonly version: 1;
  readonly policyDigest: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly trunkSha: string;
  readonly candidateTreeSha: string;
  readonly ownerId: string;
  readonly verifierId: string;
  readonly modes: Readonly<Record<string, TestBudgetModeReceipt>>;
  readonly recoveryDigest?: string;
  readonly issuedAt: string;
  readonly receiptDigest: string;
  readonly signature?: string;
}

export type ScarceEffectMetric =
  | 'spawnAttempts'
  | 'workerStarts'
  | 'realTimerRequests'
  | 'requestedDelayMs'
  | 'blockingWaits'
  | 'networkAttempts';

export type LegacyEffectFlag = 'spawn' | 'worker' | 'timer' | 'wait' | 'network';

export interface TestBudgetRatchetCeilings {
  readonly maxLegacyUnits: number;
  readonly maxTotalLegacyCases: number;
  readonly maxTotalLegacySourceBytes: number;
}

export interface NormalizedLegacyUnitBudget {
  readonly limits: CostLimits;
  readonly unboundedEffects: readonly ScarceEffectMetric[];
}

export interface NormalizedTestBudgetBaseline {
  readonly schemaVersion: 1 | 2;
  readonly boundary: string;
  readonly newUnitDefaults: CostLimits;
  readonly ratchetCeilings: TestBudgetRatchetCeilings;
  readonly legacyUnits: Readonly<Record<string, NormalizedLegacyUnitBudget>>;
}

export type VerifyTargetKind = 'web' | 'api' | 'cli' | 'library';
export type VerifySurfaceKind = VerifyTargetKind;
export type VerifyDriverKind = 'cli' | 'web' | 'api' | 'mobile' | 'custom';

export interface VerifyDriverSpec {
  readonly id: string;
  readonly kind: VerifyDriverKind;
  readonly start?: string;
  readonly diagnose?: string;
  readonly exercise: string;
  readonly evidenceGlob?: readonly string[];
  readonly teardown?: string;
  readonly timeoutMs?: number;
  readonly envTemplate?: Readonly<Record<string, string>>;
}

export interface FeatureMapEntry {
  readonly id: string;
  readonly coveredFiles: readonly string[];
  readonly driverId: string;
  readonly scenario?: string;
  readonly required?: boolean;
}

export interface VerifyTarget {
  readonly kind: VerifyTargetKind;
  readonly startCommand?: string;
  readonly checkInstructions?: string;
  readonly skill?: string;
}

export type VerifySurface = VerifyTarget;

export interface VerifyPackConfig {
  readonly config?: string;
  readonly command?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly targets?: readonly VerifyTarget[];
  readonly drivers?: readonly VerifyDriverSpec[];
  readonly featureMap?: readonly FeatureMapEntry[];
}

export interface ContractPackConfig {
  readonly openApiSpec?: string;
  readonly routeExtractor?: string;
}

export type WorkflowStage = 'pre-build' | 'post-build' | 'pre-pr' | 'scout' | 'any';

export interface WorkflowHookDefinition {
  readonly id: string;
  readonly command: string;
  readonly stage: 'pre-build' | 'post-build' | 'pre-pr';
  readonly description?: string;
  readonly required: boolean;
  readonly repoMatch?: string;
}

export interface SkillExtensionDefinition {
  readonly id: string;
  readonly path: string;
  readonly stage: WorkflowStage;
  readonly description?: string;
  readonly required?: boolean;
  readonly repoMatch?: string;
}

export interface ConventionDefinition {
  readonly id: string;
  readonly path: string;
  readonly stage: 'pre-build' | 'pre-pr' | 'any';
  readonly description?: string;
  readonly repoMatch?: string;
}

export interface ReviewCriterion {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly severity: 'blocking' | 'advisory';
  readonly enforce?: EnforcementLevel;
}

export interface ModelRequirementSelector {
  readonly source: 'repository' | 'pack';
  readonly id: string;
}

export interface ModelOrigin {
  readonly source: 'repository' | 'pack';
  readonly root: string;
  readonly packId?: string;
  readonly packScope?: PackLayer;
}

export interface FormalModelDiagnostic {
  readonly severity: 'warn' | 'error';
  readonly path: string;
  readonly message: string;
}

export interface FormalModelRoot {
  readonly origin: ModelOrigin;
  readonly relativeRoot?: string;
  readonly explicit: boolean;
  readonly exists: boolean;
}

export interface FormalModelCatalogEntry {
  readonly id: string;
  readonly origin: ModelOrigin;
  readonly manifestPath?: string;
  readonly file: string;
  readonly relativeFile: string;
  readonly main?: string;
  readonly init?: string;
  readonly step?: string;
  readonly invariant?: string;
  readonly witnessTest?: string;
  readonly bounds?: string;
  readonly args: readonly string[];
  readonly coveredFiles: readonly string[];
  readonly syncedCommitSha?: string;
  readonly mutantFile?: string;
  readonly incompleteReasons: readonly string[];
  readonly diagnostics: readonly FormalModelDiagnostic[];
}

export interface FormalModelCatalog {
  readonly roots: readonly FormalModelRoot[];
  readonly entries: readonly FormalModelCatalogEntry[];
  readonly diagnostics: readonly FormalModelDiagnostic[];
  readonly truncated: boolean;
  readonly truncatedAt?: string;
}

export interface FormalModelHint {
  readonly area: string;
  readonly files: readonly string[];
  readonly signals: readonly string[];
  readonly question: string;
}

export type FormalSolverStatus = 'pass' | 'fail' | 'inconclusive' | 'error' | 'skipped';
export type FormalMutantStatus = 'pass' | 'fail' | 'inconclusive' | 'not-run';
export type FormalWitnessStatus = 'pass' | 'fail' | 'inconclusive' | 'not-run';
export type FormalDriftStatus = 'current' | 'drift' | 'unmapped' | 'unverifiable';
export type FormalModelPolicy = 'advisory' | 'required';

export interface FormalModelGateOutcome {
  readonly id: string;
  readonly origin: ModelOrigin;
  readonly policy: FormalModelPolicy;
  readonly blocking: boolean;
  readonly solverStatus: FormalSolverStatus;
  readonly mutantStatus: FormalMutantStatus;
  readonly witnessStatus: FormalWitnessStatus;
  readonly driftStatus: FormalDriftStatus;
  readonly invariant?: string;
  readonly bounds?: string;
  readonly witnessTest?: string;
  readonly matchedPaths?: readonly string[];
  readonly driftedFiles?: readonly string[];
  readonly detail?: string;
  readonly traceDigest?: string;
  readonly durationMs: number;
}

export type FormalModelCheckEvidence = FormalModelGateOutcome;

export interface FormalLastRunSummary {
  readonly version: 1;
  readonly ranAt: string;
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly dirty?: boolean;
  readonly status: 'pass' | 'fail' | 'error';
  readonly models: readonly FormalModelGateOutcome[];
  readonly warnings: readonly string[];
}

export interface ModelReadinessSummary {
  readonly mapped: number;
  readonly manual: number;
  readonly required: number;
  readonly coveredByDiff: number;
  readonly incomplete: number;
  readonly diagnostics: number;
}

export interface TestBudgetReadinessSummary {
  readonly modes: number;
  readonly lockedModes: number;
  readonly runtimeRequiredModes: number;
  readonly structuralOnlyModes: number;
}

export interface ArchitectureModule {
  readonly id: string;
  readonly root: string;
  readonly allow: readonly string[];
}

export interface RetiredExport {
  readonly module: string;
  readonly export: string;
  readonly replacement: string;
}

export interface ArchitecturePolicy {
  readonly modules: readonly ArchitectureModule[];
  readonly retired: readonly RetiredExport[];
}

export type ArchitectureEnforcement = EnforcementLevel | 'advisory';

export type EnforcedArchitecturePolicy = ArchitecturePolicy & { readonly enforce?: ArchitectureEnforcement };

export interface ArchitecturePolicySpec {
  readonly modules: readonly ArchitectureModule[];
  readonly retired?: readonly RetiredExport[];
  readonly enforce?: ArchitectureEnforcement;
}

export interface PolicyPackManifest {
  readonly version: 1;
  readonly minVegaVersion?: string;
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly scope: PackScope;
  readonly extends?: readonly string[];
  readonly match?: PackMatch;
  readonly policyPreset?: PolicyPreset;
  readonly guard?: {
    readonly protectedPaths?: readonly ProtectedPathRule[];
    readonly blockedCommands?: readonly BlockedCommandRule[];
    readonly requirePassingReview?: LandingVerdictRule;
  };
  readonly filePatternChecks?: readonly PatternCheckDefinition[];
  readonly checks?: readonly CustomCheckDefinition[];
  readonly tests?: Readonly<Record<string, TestModeSpec>>;
  readonly testBudget?: TestBudgetSpec;
  readonly verify?: VerifyPackConfig;
  readonly contract?: ContractPackConfig;
  readonly workflows?: readonly WorkflowHookDefinition[];
  readonly skills?: readonly SkillExtensionDefinition[];
  readonly conventions?: readonly ConventionDefinition[];
  readonly reviewCriteria?: readonly ReviewCriterion[];
  readonly formalDir?: string;
  readonly repositoryModelDirs?: readonly string[];
  readonly requiredModelChecks?: readonly ModelRequirementSelector[];
  readonly architecture?: ArchitecturePolicySpec;
}

export interface PackRegistration {
  readonly id: string;
  readonly source: string;
  readonly scope?: PackScope;
  readonly sha256?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly addedAt: string;
  readonly lastSyncedAt?: string;
}

export type WithOrigin<T> = T & { readonly origin: PackOrigin };

export type ResolvedVerifyPackConfig = Omit<VerifyPackConfig, 'drivers' | 'featureMap'> & {
  readonly drivers?: readonly WithOrigin<VerifyDriverSpec>[];
  readonly featureMap?: readonly WithOrigin<FeatureMapEntry>[];
};

export interface ResolvedPolicySet {
  readonly packs: readonly {
    readonly id: string;
    readonly name: string;
    readonly scope: PackLayer;
    readonly source: string;
    readonly packDir?: string;
    readonly sha256?: string;
  }[];
  readonly policyPreset: PolicyPreset;
  readonly protectedPaths: readonly WithOrigin<ProtectedPathRule>[];
  readonly blockedCommands: readonly WithOrigin<BlockedCommandRule>[];
  readonly patternChecks: readonly WithOrigin<PatternCheckDefinition>[];
  readonly landing?: WithOrigin<{
    readonly enabled: boolean;
    readonly enforce: EnforcementLevel;
    readonly branches?: readonly string[];
  }>;
  readonly checks: readonly WithOrigin<CustomCheckDefinition>[];
  readonly tests: Readonly<Record<string, WithOrigin<TestModeSpec>>>;
  readonly testBudget?: ResolvedTestBudget;
  readonly verify?: WithOrigin<ResolvedVerifyPackConfig>;
  readonly contract?: WithOrigin<ContractPackConfig>;
  readonly workflows: readonly WithOrigin<WorkflowHookDefinition>[];
  readonly skills: readonly WithOrigin<SkillExtensionDefinition>[];
  readonly conventions: readonly WithOrigin<ConventionDefinition>[];
  readonly reviewCriteria: readonly WithOrigin<ReviewCriterion>[];
  readonly lockedRuleIds: readonly string[];
  readonly formalDirs: readonly WithOrigin<{ readonly dir: string }>[];
  readonly repositoryModelDirs: readonly WithOrigin<{ readonly dir: string }>[];
  readonly requiredModelChecks: readonly WithOrigin<ModelRequirementSelector>[];
  readonly architecture?: WithOrigin<EnforcedArchitecturePolicy>;
}

export interface TrustRecord {
  readonly repoRoot: string;
  readonly configHash: string;
  readonly approvedAt: string;
}

export interface TrustStore {
  readonly version: 1;
  readonly repos: Readonly<Record<string, TrustRecord>>;
  readonly trustedSources: readonly string[];
}

export type TrustStatus = 'trusted' | 'untrusted' | 'changed' | 'not-needed';

export type GateTool =
  | 'tsc'
  | 'vue-tsc'
  | 'js-syntax'
  | 'eslint'
  | 'policy'
  | 'suppression'
  | 'pattern'
  | 'depcruise'
  | 'flutter'
  | 'terraform'
  | 'custom'
  | 'jest'
  | 'vitest'
  | 'node-test'
  | 'generic-test'
  | 'test-budget'
  | 'architecture';

export type GateSeverity = 'error' | 'warn';

export interface GateFinding {
  readonly tool: GateTool;
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
  readonly column?: number;
  readonly severity: GateSeverity;
  readonly message: string;
  readonly fixHint?: string;
}

export type RatchetMode = 'diff-lines' | 'diff-files' | 'baseline-fingerprint';

export type CheckExecutionStatus = 'success' | 'failure' | 'not-run';

export type ReadinessLevel = 'built-in-only' | 'custom-configured' | 'shared-rules-locked';

export interface CheckSkip {
  readonly kind: 'no-input' | 'disabled';
  readonly reason: string;
}

export interface VacuousCheck {
  readonly id: string;
  readonly kind: CheckSkip['kind'] | 'misconfigured';
  readonly reason: string;
}

export interface UngatedCommand {
  readonly id: string;
  readonly command: string;
  readonly from: string;
}

export type ReadinessGapId =
  | 'checks-untrusted'
  | 'no-project-checks'
  | 'unscoped-project-pack'
  | 'vacuous-check'
  | 'ungated-commands';

export interface ReadinessGap {
  readonly id: ReadinessGapId;
  readonly why: string;
  readonly fix: string;
}

export interface ReadinessReport {
  readonly level: ReadinessLevel;
  readonly gate: {
    readonly effective: readonly string[];
    readonly vacuous: readonly VacuousCheck[];
    readonly ungated: readonly UngatedCommand[];
  };
  readonly models?: ModelReadinessSummary;
  readonly testBudget?: TestBudgetReadinessSummary;
  readonly gaps: readonly ReadinessGap[];
  readonly next?: string;
}

export interface RawCheckOutput {
  readonly tool: GateTool;
  readonly mode: RatchetMode;
  readonly durationMs: number;
  readonly findings: readonly GateFinding[];
  readonly command: string;
  readonly customCheckId?: string;
  readonly evidence?: CustomCheckEvidence;
  readonly execution?: CheckExecutionStatus;
  readonly error?: string;
  readonly skip?: CheckSkip;
}

export interface RatchetedCheckResult {
  readonly tool: GateTool;
  readonly mode: RatchetMode;
  readonly status: 'pass' | 'fail' | 'error' | 'skip';
  readonly customCheckId?: string;
  readonly evidence?: CustomCheckEvidence;
  readonly execution?: CheckExecutionStatus;
  readonly durationMs: number;
  readonly blocking: readonly GateFinding[];
  readonly advisoryFindings?: readonly GateFinding[];
  readonly suppressedBaselineCount: number;
  readonly command: string;
  readonly error?: string;
  readonly skip?: CheckSkip;
}

export interface GateReport {
  readonly stack: StackId;
  readonly worktreeRoot: string;
  readonly baseSha: string;
  readonly status: 'pass' | 'fail' | 'error';
  readonly checks: readonly RatchetedCheckResult[];
  readonly models?: readonly FormalModelGateOutcome[];
  readonly modelWarnings?: readonly string[];
  readonly testBudget?: readonly TestBudgetGateOutcome[];
  readonly totalDurationMs: number;
}

export type TestRunMode = string;

export type TestExecutionStatus = 'success' | 'failure' | 'skipped' | 'unknown' | 'not-run';
export type TestExecutionFormat = 'tap' | 'node-spec' | 'jest' | 'vitest';

export interface TestExecutionEvidence {
  readonly status: TestExecutionStatus;
  readonly format?: TestExecutionFormat;
  readonly total?: number;
  readonly passed?: number;
  readonly failed?: number;
  readonly skipped?: number;
  readonly cancelled?: number;
}

export interface TestRunOptions {
  readonly worktreeRoot: string;
  readonly mode: TestRunMode;
  readonly file?: string;
  readonly files?: readonly string[];
  readonly isolated?: boolean;
  readonly cacheRoot?: string;
  readonly packageManager?: PackageManager;
  readonly spec?: TestModeSpec;
  readonly packDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly budgetPlan?: TestBudgetPlan;
  readonly impact?: TestImpactSelection;
  readonly trustStatus?: TrustStatus;
  readonly trustFix?: string;
}

export interface TestRunResult {
  readonly tool: 'jest' | 'vitest' | 'node-test' | 'generic-test';
  readonly mode: TestRunMode;
  readonly status: 'pass' | 'fail' | 'error';
  readonly execution?: TestExecutionEvidence;
  readonly budget?: TestBudgetRunReport;
  readonly impact?: TestImpactSelection;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly command: string;
  readonly scrubbedEnvKeys?: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
}

export type GuardVerdict =
  | { readonly action: 'allow' }
  | {
      readonly action: 'block';
      readonly reason: string;
      readonly suggestedCommand: string;
      readonly ruleId?: string;
      readonly origin?: PackOrigin;
      readonly locked?: boolean;
    };

export interface CachePaths {
  readonly rootDir: string;
  readonly worktreeDir: string;
  readonly baselineDir: string;
  readonly lockDir: string;
  readonly evidenceDir: string;
  readonly packsDir: string;
}

export interface StaticCheckOptions {
  readonly profile: TargetProfile;
  readonly cachePaths: CachePaths;
  readonly svegaRoot: string;
  readonly targetFiles?: readonly string[];
  readonly policy?: ResolvedPolicySet;
  readonly env?: NodeJS.ProcessEnv;
}

export type VerdictDecision = 'pass' | 'pass-notes' | 'fail';

export type GateLooseningKind =
  | 'deleted-test'
  | 'new-suppression'
  | 'policy-weakened'
  | 'check-disabled'
  | 'gate-config-modified';

export interface GateLooseningFinding {
  readonly kind: GateLooseningKind;
  readonly file: string;
  readonly detail: string;
}

export interface CountersignRecord {
  readonly signedBy: string;
  readonly signedAt: string;
  readonly reason: string;
  readonly verifierProofRef: string;
  readonly patchId: string;
  readonly deltaFingerprint?: string;
  readonly prRef?: string;
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly receiptDigest?: string;
  readonly signature?: string;
}

export interface PendingRuleApproval {
  readonly prKey: string;
  readonly prRef: string;
  readonly ownerId: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly treeSha: string;
  readonly patchId: string;
  readonly deltaFingerprint: string;
  readonly gateLoosening: readonly GateLooseningFinding[];
  readonly countersign: CountersignRecord;
  readonly approvalDigest: string;
}

export interface ExecutionCostMetrics {
  readonly durationMs: number;
  readonly attempts: number;
  readonly model?: string;
  readonly estimatedCostUsd?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly runId?: string;
  readonly missionJobKey?: string;
  readonly role?: 'owner' | 'verifier';
  readonly decision?: VerdictDecision;
  readonly recordedAt?: string;
}

export interface VerdictAuthPolicy {
  readonly signingKey?: string;
  readonly verifierSigningKey?: string;
  readonly rootSigningKey?: string;
  readonly authorizedVerifiers?: readonly string[];
  readonly authorizedRoots?: readonly string[];
  readonly requireSignedReceipts?: boolean;
}

export interface RejectedChange {
  readonly headSha: string;
  readonly treeSha: string;
  readonly deltaFingerprint: string;
}

export interface VerdictRecord {
  readonly prRef: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly patchId: string;
  readonly deltaFingerprint?: string;
  readonly policyHash?: string;
  readonly approvalId?: string;
  readonly runId?: string;
  readonly ownerId: string;
  readonly verifierId: string;
  readonly exception?: ExceptionReceipt;
  readonly decision: VerdictDecision;
  readonly summary: string;
  readonly liveEvidence: readonly string[];
  readonly gateSummary: string;
  readonly gateLoosening: readonly GateLooseningFinding[];
  readonly countersign?: CountersignRecord;
  readonly metrics?: ExecutionCostMetrics;
  readonly attemptsHistory?: readonly ExecutionCostMetrics[];
  readonly rejectionHistory?: readonly RejectedChange[];
  readonly testBudgetDigest?: string;
  readonly receiptDigest?: string;
  readonly signature?: string;
  readonly recordedAt: string;
  readonly retired?: true | 'unsaved';
  readonly scopeBound?: true;
}

export type RetiredReview = Pick<VerdictRecord, 'prRef' | 'headSha' | 'recordedAt'>;

export type FleetStage =
  | 'triage'
  | 'repro'
  | 'build'
  | 'verify'
  | 'land'
  | 'merged'
  | 'stopped'
  | 'failed';

export type TaskStopReason =
  | 'cannot-reproduce'
  | 'expected-behavior'
  | 'high-risk'
  | 'user-requested-stop'
  | 'retry-limit-reached';

export type StopTheLineReason = TaskStopReason;

export type FleetStopReason =
  | TaskStopReason
  | 'not-reproduced'
  | 'operator-hold'
  | 'max-retries';

export interface FleetItem {
  readonly id: string;
  readonly title: string;
  readonly branch: string;
  readonly prNumber?: number;
  readonly ownerId: string;
  readonly ownerModel?: string;
  readonly stage: FleetStage;
  readonly stopReason?: FleetStopReason;
  readonly reproEvidence?: string;
  readonly lastPushedSha?: string;
  readonly lastPushedAt?: string;
  readonly lastTrailAt?: string;
  readonly firstObservedAt?: string;
  readonly startedAt: string;
  readonly stuckAfterMs: number;
  readonly attempts: number;
  readonly rebasedCount: number;
  readonly estimatedCostUsd?: number;
  readonly durationMs?: number;
  readonly costHistory?: readonly ExecutionCostMetrics[];
  readonly mergedAt?: string;
  readonly reverted?: boolean;
}

export interface ModelYieldMetrics {
  readonly runs: number;
  readonly passes: number;
  readonly firstPassCount: number;
  readonly firstPassRate: number;
  readonly totalCostUsd: number;
  readonly hasMeasuredCost?: boolean;
}

export interface FleetMetrics {
  readonly totalItems: number;
  readonly mergedCount: number;
  readonly revertedCount: number;
  readonly revertRate: number;
  readonly firstPassCount: number;
  readonly firstPassYield: number;
  readonly totalEstimatedCostUsd: number;
  readonly measuredCostItems?: number;
  readonly measuredVerdictCount?: number;
  readonly measuredDurationItems?: number;
  readonly avgCostPerMergedUsd: number;
  readonly avgDurationMs: number;
  readonly byModel: Readonly<Record<string, ModelYieldMetrics>>;
}

export type LandingAction =
  | 'merge'
  | 'rebase-required'
  | 'check-merge-result'
  | 'hold-third-rebase'
  | 'blocked-no-verdict'
  | 'blocked-unverified-loosening';

export interface TrunkImpactVerdict {
  readonly action: LandingAction;
  readonly reasons: readonly string[];
  readonly overlappingFiles: readonly string[];
  readonly lockfileChangedOnBoth: boolean;
  readonly callerFilesChanged: readonly string[];
  readonly carriedByPatchId: boolean;
}

export type MistakeEvidenceSource =
  | 'git-revert'
  | 'git-fix'
  | 'trail-reject'
  | 'gate-fail';

export interface MistakeEvidence {
  readonly source: MistakeEvidenceSource;
  readonly ref: string;
  readonly summary: string;
  readonly files: readonly string[];
}

export type EnforcementTargetLevel =
  | 'architecture'
  | 'type'
  | 'lint-or-check'
  | 'guard'
  | 'test'
  | 'prose';

export interface MistakeClass {
  readonly id: string;
  readonly count: number;
  readonly title: string;
  readonly recommendedLevel: EnforcementTargetLevel;
  readonly evidence: readonly MistakeEvidence[];
  readonly suggestedRule: {
    readonly kind: 'blocked-command' | 'protected-path' | 'structured-check' | 'review-criterion';
    readonly id: string;
    readonly summary: string;
    readonly snippet: Readonly<Record<string, unknown>>;
  };
}

export interface ProseAuditFinding {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  readonly alreadyEnforcedBy: string;
}

export interface InstructionCandidate {
  readonly sourceFile: string;
  readonly line: number;
  readonly text: string;
  readonly suggestedKind: 'blocked-command' | 'protected-path' | 'review-criterion' | 'unknown';
}

export type ProposalTier = 'auto' | 'review';
export type ProposalDisposition = 'new' | 'kept' | 'declined' | 'covered-by-builtin';

interface ProposalBase {
  readonly id: string;
  readonly sourceFile: string;
  readonly line?: number;
  readonly reason: string;
  readonly tier: ProposalTier;
  readonly disposition: ProposalDisposition;
  readonly executes: boolean;
}

export type ProposalItem =
  | (ProposalBase & { readonly kind: 'check'; readonly value: CustomCheckDefinition })
  | (ProposalBase & { readonly kind: 'test'; readonly mode: string; readonly value: TestModeSpec })
  | (ProposalBase & { readonly kind: 'protected-path'; readonly value: ProtectedPathRule })
  | (ProposalBase & { readonly kind: 'review-criterion'; readonly value: ReviewCriterion })
  | (ProposalBase & { readonly kind: 'verify-surface'; readonly value: VerifySurface; readonly verifyConfig?: string })
  | (ProposalBase & { readonly kind: 'skill'; readonly value: SkillExtensionDefinition })
  | (ProposalBase & { readonly kind: 'mined-rule'; readonly value: MistakeClass })
  | (ProposalBase & { readonly kind: 'model-dir'; readonly value: string });

export interface BootstrapProposal {
  readonly version: 1;
  readonly packId: string;
  readonly repo: { readonly org?: string; readonly name: string; readonly matchRepos: readonly string[] };
  readonly packageManager?: PackageManager;
  readonly items: readonly ProposalItem[];
  readonly instructionCandidates: readonly InstructionCandidate[];
  readonly warnings: readonly string[];
  readonly models?: FormalModelCatalog;
  readonly modelHints?: readonly FormalModelHint[];
}

export interface BootstrapSelection {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

export interface BootstrapState {
  readonly version: 1;
  readonly packId: string;
  readonly bootstrapVersion?: string;
  readonly applied: Readonly<Record<string, { readonly appliedAt: string }>>;
}

export interface PromoteOptions {
  readonly to: 'team' | 'org';
  readonly id?: string;
  readonly org?: string;
  readonly matchOrgs: readonly string[];
  readonly matchRepos: readonly string[];
  readonly keepExecutables: boolean;
  readonly packDir?: string;
}

export interface PromoteResult {
  readonly manifest: PolicyPackManifest;
  readonly dropped: readonly string[];
  readonly warnings: readonly string[];
}

export type WorkKind = 'bug' | 'change';

export type WorkStage =
  | 'created'
  | 'base-result-recorded'
  | 'in-progress'
  | 'checks-passed'
  | 'review-passed'
  | 'merged'
  | 'stopped';

export type OpenWorkStage = Exclude<WorkStage, 'merged' | 'stopped'>;
export type TaskStage = WorkStage;
export type ActiveTaskStage = OpenWorkStage;

export interface WorkBinding {
  readonly ownership: 'vega' | 'external';
  readonly worktreeRoot: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly baseSha: string;
}

export interface ReproProof {
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly stdoutDigest: string;
  readonly stderrDigest: string;
  readonly baseSha: string;
  readonly expectation: 'fail' | 'pass';
  readonly isolated: boolean;
  readonly durationMs: number;
  readonly ranAt: string;
  readonly workspaceDigest?: string;
  readonly fixedTests?: FixedTestPair;
}

export interface GateProof {
  readonly headSha: string;
  readonly treeSha: string;
  readonly baseSha: string;
  readonly policyHash: string;
  readonly runtime?: GateRuntimeReceipt;
  readonly summary: string;
  readonly checks: readonly {
    readonly tool: string;
    readonly status: 'pass' | 'skip' | 'exception';
    readonly customCheckId?: string;
    readonly evidence?: CustomCheckEvidence;
    readonly execution?: CheckExecutionStatus;
  }[];
  readonly models?: readonly FormalModelGateOutcome[];
  readonly modelWarnings?: readonly string[];
  readonly testMode?: string;
  readonly testExecution?: TestExecutionEvidence;
  readonly testBudgetDigest?: string;
  readonly reproRerun?: { readonly exitCode: 0; readonly stdoutDigest: string; readonly stderrDigest: string };
  readonly fixedTests?: FixedTestPair;
  readonly exception?: ExceptionReceipt;
  readonly ranAt: string;
}

export interface ExceptionBinding {
  readonly taskId: string;
  readonly ownerId: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly treeSha: string;
  readonly policyHash: string;
}

export interface ExceptionTarget extends ExceptionBinding {
  readonly ruleId: 'ts/no-non-null-assertion';
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

export interface ExceptionReceipt {
  readonly target: ExceptionTarget;
  readonly signedBy: string;
  readonly reason: string;
  readonly proof: string;
  readonly signedAt: string;
  readonly expiresAt: string;
  readonly digest: string;
  readonly signature: string;
}

export interface GateRuntimeReceipt {
  readonly schemaVersion: 1;
  readonly baseSha: string;
  readonly headSha: string;
  readonly policyHash: string;
  readonly checkPolicyHash: string;
  readonly cli: GateRuntimeCliReceipt;
  readonly bundledSkills: GateRuntimeSkillsReceipt | null;
}

export type GateRuntimeCliReceipt =
  | {
      readonly status: 'matches';
      readonly entry: 'bin/svega' | 'dist/cli.js';
      readonly buildId: string;
      readonly modulesSha256: string;
    }
  | {
      readonly status: 'missing' | 'mismatch' | 'invalid' | 'unavailable' | 'changed';
    };

export interface GateRuntimeSkillsReceipt {
  readonly sha256: string;
  readonly files: number;
}

export interface GateFailure {
  readonly headSha: string;
  readonly runtime?: GateRuntimeReceipt;
  readonly failing: readonly string[];
  readonly failedTests?: readonly string[];
  readonly models?: readonly FormalModelGateOutcome[];
  readonly exceptionTarget?: ExceptionTarget;
  readonly ranAt: string;
}

export interface WorkVerdictRef {
  readonly prRef: string;
  readonly verifierId: string;
  readonly decision: 'pass' | 'pass-notes';
  readonly headSha: string;
  readonly patchId: string;
  readonly recordedAt: string;
}

export interface WorkLanding {
  readonly prNumber: number;
  readonly mode: 'full' | 'stack';
  readonly source?: 'github' | 'local-git';
  readonly mergeCommitSha?: string;
  readonly mergedAt: string;
}

export type WorkImplementation =
  | { readonly kind: 'declared'; readonly model: string; readonly harness?: string }
  | { readonly kind: 'missing' | 'ambiguous' };

export interface WorkEvent {
  readonly at: string;
  readonly from: WorkStage | 'none';
  readonly to: WorkStage;
  readonly cause: 'add' | 'repro' | 'gate' | 'verdict' | 'land' | 'stop' | 'observed' | 'exception';
  readonly runtime?: GateRuntimeReceipt;
  readonly note?: string;
  readonly implementation?: WorkImplementation;
  readonly approvalId?: string;
  readonly rejectedChange?: RejectedChange;
  readonly scopeDecision?: {
    readonly target: {
      readonly taskId: string;
      readonly ownerId: string;
      readonly baseSha: string;
      readonly headSha: string;
      readonly policyHash: string;
      readonly maxDiffLines: number;
      readonly changedLineCount: number;
      readonly ranAt: string;
    };
    readonly verifierId: string;
    readonly decision: 'approve' | 'split';
    readonly reason: string;
  };
  readonly exception?: ExceptionReceipt;
  readonly retiredReviews?: readonly RetiredReview[];
}

export interface WorkActiveRun {
  readonly kind: 'repro' | 'gate';
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
  readonly ownerEvidence?: string;
}

export interface WorkSplitFields {
  readonly splitFrom?: { readonly parentId: string; readonly position: number; readonly planHash: string };
  readonly splitInto?: { readonly headSha: string; readonly planHash: string; readonly childIds: readonly string[] };
}

interface WorkCore extends WorkSplitFields {
  readonly id: string;
  readonly title: string;
  readonly contract?: string;
  readonly ownerId: string;
  readonly model?: string;
  readonly harness?: string;
  readonly binding: WorkBinding;
  readonly pr?: number;
  readonly rebases: number;
  readonly failedVerdicts: number;
  readonly reproAttempts: number;
  readonly activeRun?: WorkActiveRun;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly history: readonly WorkEvent[];
}

type FramedWorkProof =
  | { readonly kind: 'bug'; readonly repro: ReproProof }
  | { readonly kind: 'change'; readonly repro?: ReproProof };

export type WorkItem =
  | (WorkCore & { readonly stage: 'created'; readonly kind: 'bug' })
  | (WorkCore & { readonly stage: 'created'; readonly kind: 'change'; readonly repro?: ReproProof })
  | (WorkCore & { readonly stage: 'base-result-recorded'; readonly kind: 'bug'; readonly repro: ReproProof })
  | (WorkCore & FramedWorkProof & {
      readonly stage: 'in-progress';
      readonly lastGate?: GateFailure;
      readonly lastVerdict?: { readonly verifierId: string; readonly summary: string; readonly at: string };
    })
  | (WorkCore & FramedWorkProof & { readonly stage: 'checks-passed'; readonly gate: GateProof })
  | (WorkCore & FramedWorkProof & {
      readonly stage: 'review-passed';
      readonly gate: GateProof;
      readonly verdict: WorkVerdictRef;
      readonly landingPending?: { readonly status: 'queued' | 'pending-auto-merge'; readonly at: string };
    })
  | (WorkCore & FramedWorkProof & {
      readonly stage: 'merged';
      readonly gate: GateProof;
      readonly verdict: WorkVerdictRef;
      readonly landing: WorkLanding;
    })
  | (WorkCore & {
      readonly stage: 'stopped';
      readonly kind: WorkKind;
      readonly stoppedFrom: OpenWorkStage;
      readonly stop: { readonly reason: StopTheLineReason; readonly note: string; readonly at: string };
    });

export interface WorkStore {
  readonly version: 1;
  readonly updatedAt: string;
  readonly nextSeq: number;
  readonly items: readonly WorkItem[];
}

export interface WorkRemotePr {
  readonly number: number;
  readonly state: 'open' | 'closed' | 'merged';
  readonly headSha: string;
  readonly ci: 'passing' | 'failing' | 'pending' | 'none';
  readonly mergeCommitSha?: string;
  readonly mergedAt?: string;
}

export type WorkRemoteObservation =
  | { readonly available: false; readonly reason: string }
  | { readonly available: true; readonly pr?: WorkRemotePr };

export interface WorkObservation {
  readonly worktreeExists: boolean;
  readonly branchHeadSha?: string;
  readonly clean?: boolean;
  readonly headIsAncestorOfTrunk?: boolean;
  readonly exceptionBaseUnproven?: true;
  readonly exceptionUnconfirmed?: true;
  readonly verdictValid?: { readonly valid: boolean; readonly carriedByPatchId: boolean; readonly reason: string };
  readonly remote: WorkRemoteObservation;
}

export interface WorkNext {
  readonly id: string;
  readonly title: string;
  readonly stage: WorkStage;
  readonly stageLabel?: string;
  readonly actor: 'owner' | 'verifier' | 'lander' | 'none';
  readonly action: string;
  readonly command?: string;
  readonly kickoff?: string;
}

export interface WorkMetrics {
  readonly byStage: Readonly<Record<WorkStage, number>>;
  readonly openCount: number;
  readonly mergedCount: number;
  readonly stoppedCount: number;
  readonly firstPassVerified: number;
  readonly totalVerifiedOrMerged: number;
  readonly firstPassVerifyRate?: number;
  readonly strongReproCount: number;
  readonly totalBugsPastFramed: number;
  readonly medianFramedToMergedMs?: number;
  readonly staleGateCount: number;
}

export type SupportedHarness = 'opencode' | 'claude' | 'codex' | 'cursor' | 'build' | 'gemini' | 'windsurf' | 'devin' | 't3';

export interface HarnessStatus {
  readonly harness: SupportedHarness;
  readonly detected: boolean;
  readonly hookInstalled: boolean;
  readonly sessionStartInstalled?: boolean;
  readonly hookMode: 'native' | 'provider';
  readonly hookPath?: string;
  readonly hookDriftReasons?: readonly string[];
  readonly hookConflicts?: readonly string[];
  readonly skillsInstalled: number;
  readonly expectedSkillsCount?: number;
  readonly skillPaths: readonly string[];
  readonly missingSkills?: readonly string[];
  readonly brokenSkills?: readonly string[];
  readonly staleSkills?: readonly string[];
  readonly modifiedSkills?: readonly string[];
  readonly retiredSkills?: readonly string[];
}

export interface DoctorCheck {
  readonly id: 'baseline' | 'harnesses' | 'orchestrators' | 'locks' | 'trust' | 'pstack' | 'packs' | 'models' | 'upgrade' | 'tsconfig-strictness' | 'repo-hygiene' | 'feature-coverage';
  readonly status: 'ok' | 'warn' | 'error';
  readonly message: string;
  readonly details?: unknown;
}

export interface PackMigrationStep {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly description: string;
  readonly migrate: (manifest: Record<string, unknown>) => Record<string, unknown>;
}

export interface PackMigrationResult {
  readonly packId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly changed: boolean;
  readonly changes: readonly string[];
  readonly manifest: PolicyPackManifest;
}

export type UpgradeFindingCode =
  | 'init-version-drift'
  | 'harnesses-outdated'
  | 'hook-conflict'
  | 'skills-stale'
  | 'skills-modified'
  | 'retired-skills-present'
  | 'pack-schema-outdated'
  | 'pack-schema-future'
  | 'pack-missing-match'
  | 'pack-bootstrap-drift'
  | 'pack-pin-mismatch'
  | 'pack-min-version-unsatisfied'
  | 'pack-unreadable'
  | 'registry-unreadable';

export interface UpgradeFinding {
  readonly code: UpgradeFindingCode;
  readonly severity: 'warn' | 'error';
  readonly target: string;
  readonly message: string;
  readonly autoFixable: boolean;
  readonly fixCommand: string;
}

export type UpgradeActionKind =
  | 'refresh-harnesses'
  | 'migrate-pack'
  | 'refresh-bootstrap'
  | 'update-init-version'
  | 'skip';

export interface UpgradeAction {
  readonly kind: UpgradeActionKind;
  readonly target: string;
  readonly summary: string;
  readonly reason?: string;
}

export type UpgradeScope =
  | { readonly kind: 'installation' }
  | { readonly kind: 'repository'; readonly repoSlug: string; readonly worktreeRoot: string }
  | { readonly kind: 'all-packs'; readonly repoSlug?: string; readonly worktreeRoot?: string };

export type UpgradeAdvice =
  | {
      readonly kind: 'command';
      readonly argv: readonly string[];
      readonly command: string;
      readonly explanation: string;
    }
  | { readonly kind: 'instruction'; readonly text: string };

export type UpgradeDecision =
  | {
      readonly kind: 'change';
      readonly unitId: string;
      readonly unitKind: 'settings' | 'integrations' | 'rule-set';
      readonly target: string;
      readonly summary: string;
      readonly findings: readonly UpgradeFinding[];
      readonly actions: readonly UpgradeAction[];
    }
  | {
      readonly kind: 'manual';
      readonly finding: UpgradeFinding;
      readonly fix: UpgradeAdvice;
      readonly severity: 'warn' | 'error';
    }
  | {
      readonly kind: 'info';
      readonly target: string;
      readonly message: string;
    }
  | {
      readonly kind: 'unavailable';
      readonly finding: UpgradeFinding;
      readonly fix: UpgradeAdvice;
    };

export interface UpgradeCoverage {
  readonly selected: UpgradeScope;
  readonly inspected: readonly string[];
  readonly excluded: readonly string[];
  readonly outOfScopePackCount: number;
}

export type UpgradeUnitResult =
  | { readonly kind: 'applied'; readonly unitId: string; readonly actions: readonly UpgradeAction[] }
  | { readonly kind: 'already-satisfied'; readonly unitId: string }
  | { readonly kind: 'stale'; readonly unitId: string; readonly detail: string }
  | { readonly kind: 'rolled-back'; readonly unitId: string; readonly detail: string }
  | { readonly kind: 'recovery-required'; readonly unitId: string; readonly detail: string }
  | { readonly kind: 'failed'; readonly unitId: string; readonly detail: string };

export type UpgradeApplyOutcome = 'clean' | 'needs-attention' | 'incomplete' | 'failed';

export interface UpgradeReconciliation {
  readonly scope: UpgradeScope;
  readonly coverage: UpgradeCoverage;
  readonly decisions: readonly UpgradeDecision[];
  readonly autoCount: number;
  readonly manualCount: number;
  readonly unavailableCount: number;
  readonly infoCount: number;
  readonly digest: string;
}

export interface UpgradePlan {
  readonly currentVersion: string;
  readonly lastInitVersion?: string;
  readonly upToDate: boolean;
  readonly findings: readonly UpgradeFinding[];
  readonly actions: readonly UpgradeAction[];
  readonly next: string;
  readonly reconciliation?: UpgradeReconciliation;
}

export type InstallMethod = 'checkout' | 'npm-git' | 'npm-registry' | 'unknown';
export type RemoteChannel = 'github-main' | 'npm-latest';
export type RemoteVersionComparison = 'equal' | 'different' | 'newer-available' | 'ahead' | 'unknown';

export interface RemoteVersionCheckResult {
  readonly installMethod: InstallMethod;
  readonly channel: RemoteChannel | 'unknown';
  readonly channelSource: 'detected' | 'explicit' | 'unknown';
  readonly endpoint?: string;
  readonly installedVersion: string;
  readonly installedCommit?: string;
  readonly dirtyCheckout?: boolean;
  readonly observedUpstream?: string;
  readonly comparison: RemoteVersionComparison;
  readonly checkedAt: string;
  readonly message: string;
  readonly instructions: readonly string[];
  readonly error?: string;
}
