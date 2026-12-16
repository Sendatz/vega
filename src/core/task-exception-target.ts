import type { GateReport, RatchetedCheckResult } from '../types.js';
import { computeConfigHash } from './trust.js';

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

const TARGET_KEYS: readonly (keyof ExceptionTarget)[] = [
  'taskId', 'ownerId', 'baseSha', 'headSha', 'treeSha', 'policyHash', 'ruleId', 'file', 'line', 'column',
];
const TASK_ID = /^task-([1-9][0-9]*)$/u;
const GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const POLICY_HASH = /^[0-9a-f]{64}$/u;
const TYPESCRIPT_FILE = /\.(?:ts|tsx|cts|mts)$/u;
const UNSAFE_PATH_CHARACTER = /[\\*?\p{Cc}]/u;
const DRIVE_PREFIX = /^[A-Za-z]:/u;

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function isPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isTaskId(value: unknown): boolean {
  return typeof value === 'string' && isPosition(Number(TASK_ID.exec(value)?.[1]));
}

function isOwnerId(value: unknown): boolean {
  return typeof value === 'string' && value !== '' && value === value.trim();
}

function isTargetFile(value: unknown): boolean {
  return matches(value, TYPESCRIPT_FILE) && !UNSAFE_PATH_CHARACTER.test(value) && !DRIVE_PREFIX.test(value)
    && value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function hasExactKeys(value: object): value is Record<keyof ExceptionTarget, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  const keys = Reflect.ownKeys(value);
  return (prototype === Object.prototype || prototype === null) && keys.length === TARGET_KEYS.length && TARGET_KEYS.every((key) => Object.hasOwn(value, key));
}

export function isExceptionTarget(value: unknown): value is ExceptionTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !hasExactKeys(value)) return false;
  const { taskId, ownerId, baseSha, headSha, treeSha, policyHash, ruleId, file, line, column } = value;
  return isTaskId(taskId) && isOwnerId(ownerId)
    && matches(baseSha, GIT_OID) && matches(headSha, GIT_OID) && matches(treeSha, GIT_OID)
    && headSha.length === baseSha.length && treeSha.length === baseSha.length
    && matches(policyHash, POLICY_HASH) && ruleId === 'ts/no-non-null-assertion'
    && isTargetFile(file) && isPosition(line) && isPosition(column);
}

function isClean(check: RatchetedCheckResult): boolean {
  return (check.status === 'pass' || check.status === 'skip') && check.blocking.length === 0
    && check.error === undefined;
}

function isBuiltInPolicyFailure(check: RatchetedCheckResult): boolean {
  return check.mode === 'baseline-fingerprint' && check.command === 'svega TypeScript policy audit'
    && check.status === 'fail' && check.skip === undefined && check.error === undefined
    && check.customCheckId === undefined;
}

export function taskExceptionTarget(binding: ExceptionBinding, report: GateReport): ExceptionTarget | undefined {
  if (report.status !== 'fail' || report.baseSha !== binding.baseSha) return undefined;
  if (report.models?.some((model) => model.blocking)) return undefined;
  const policies = report.checks.filter((check) => check.tool === 'policy');
  const [policy] = policies;
  if (policies.length !== 1 || policy === undefined || !isBuiltInPolicyFailure(policy)) return undefined;
  if (!report.checks.every((check) => check === policy || isClean(check))) return undefined;
  const [finding] = policy.blocking;
  if (policy.blocking.length !== 1 || finding === undefined) return undefined;
  if (finding.tool !== 'policy' || finding.severity !== 'error') return undefined;
  const { taskId, ownerId, baseSha, headSha, treeSha, policyHash } = binding;
  const { ruleId, file, line, column } = finding;
  const target = { taskId, ownerId, baseSha, headSha, treeSha, policyHash, ruleId, file, line, column };
  return isExceptionTarget(target) ? target : undefined;
}

export function exceptionTargetId(target: ExceptionTarget): string {
  return computeConfigHash(['svega-task-exception-target', 1, ...TARGET_KEYS.map((key) => target[key])]);
}
