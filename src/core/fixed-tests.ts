import { resolve } from 'node:path';
import type { FixedTestPair, FixedTestResult } from '../types.js';

const RESULT_FIELDS = ['path', 'sourceDigest', 'names', 'failed', 'exitCode', 'stdoutDigest', 'stderrDigest'];

function hasFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && fields.every((field) => Object.hasOwn(value, field));
}

function isDigest(value: unknown): boolean {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && /[1-9a-f]/.test(value);
}

function isCaseName(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value === value.trim()
    && !/[\\#\p{Cc}\u2028\u2029\uFFFD]/u.test(value);
}

function isNameList(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  const items = Array.from<unknown>(value);
  return items.every(isCaseName) && new Set(items).size === items.length;
}

function isTestPath(value: unknown): boolean {
  return typeof value === 'string' && value.endsWith('.cjs') && !/\p{Cc}/u.test(value) && resolve(value) === value;
}

function isResult(value: unknown, red: boolean): value is FixedTestResult {
  if (!hasFields(value, RESULT_FIELDS) || !isTestPath(value.path)) return false;
  if (![value.sourceDigest, value.stdoutDigest, value.stderrDigest].every(isDigest)) return false;
  const { names, failed } = value;
  if (!isNameList(names) || names.length === 0 || !isNameList(failed)) return false;
  return failed.every((name) => names.includes(name))
    && (failed.length > 0) === red && value.exitCode === (red ? 1 : 0);
}

export function isFixedTestPair(value: unknown, stage: 'base' | 'head'): value is FixedTestPair {
  if (!hasFields(value, ['existing', 'requirement'])) return false;
  const { existing, requirement } = value;
  if (!isResult(existing, false) || !isResult(requirement, stage === 'base')) return false;
  return existing.path !== requirement.path && existing.sourceDigest !== requirement.sourceDigest
    && !existing.names.some((name) => requirement.names.includes(name));
}

function sameResult(base: FixedTestResult, head: FixedTestResult): boolean {
  return base.path === head.path && base.sourceDigest === head.sourceDigest
    && base.names.length === head.names.length && base.names.every((name) => head.names.includes(name));
}

export function sameFixedTests(base: FixedTestPair, head: FixedTestPair): boolean {
  return sameResult(base.existing, head.existing) && sameResult(base.requirement, head.requirement);
}
