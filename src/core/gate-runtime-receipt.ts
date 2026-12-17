import type { GateRuntimeCliReceipt, GateRuntimeReceipt, GateRuntimeSkillsReceipt } from '../types.js';

const receiptFields = ['schemaVersion', 'baseSha', 'headSha', 'policyHash', 'checkPolicyHash', 'cli', 'bundledSkills'];
const matchingCliFields = ['status', 'entry', 'buildId', 'modulesSha256'];
const nonmatchingCliFields = ['status'];
const skillsFields = ['sha256', 'files'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value);
  return keys.length === fields.length && keys.every((key) => typeof key === 'string' && fields.includes(key));
}

function isNonzeroHex(value: unknown, width: number): value is string {
  return typeof value === 'string'
    && new RegExp(`^[0-9a-f]{${width}}$`).test(value)
    && /[1-9a-f]/.test(value);
}

function isObjectIdPair(baseSha: unknown, headSha: unknown): baseSha is string {
  return typeof baseSha === 'string'
    && (baseSha.length === 40 || baseSha.length === 64)
    && isNonzeroHex(baseSha, baseSha.length)
    && isNonzeroHex(headSha, baseSha.length);
}

function isSkills(value: unknown): value is GateRuntimeSkillsReceipt | null {
  if (value === null) return true;
  if (!isRecord(value) || !hasExactFields(value, skillsFields)) return false;
  return isNonzeroHex(value.sha256, 64)
    && typeof value.files === 'number'
    && Number.isSafeInteger(value.files)
    && value.files > 0;
}

function isCli(value: unknown): value is GateRuntimeCliReceipt {
  if (!isRecord(value) || typeof value.status !== 'string') return false;
  if (value.status === 'matches') {
    return hasExactFields(value, matchingCliFields)
      && (value.entry === 'bin/svega' || value.entry === 'dist/cli.js')
      && isNonzeroHex(value.buildId, 64)
      && isNonzeroHex(value.modulesSha256, 64);
  }
  return (value.status === 'missing'
      || value.status === 'mismatch'
      || value.status === 'invalid'
      || value.status === 'unavailable'
      || value.status === 'changed')
    && hasExactFields(value, nonmatchingCliFields);
}

export function isGateRuntimeReceipt(value: unknown): value is GateRuntimeReceipt {
  if (!isRecord(value) || !hasExactFields(value, receiptFields)) return false;
  return value.schemaVersion === 1
    && isObjectIdPair(value.baseSha, value.headSha)
    && isNonzeroHex(value.policyHash, 64)
    && isNonzeroHex(value.checkPolicyHash, 64)
    && isCli(value.cli)
    && isSkills(value.bundledSkills);
}
