import type { ArchitectureModule, ArchitecturePolicy, EnforcedArchitecturePolicy, RetiredExport } from '../types.js';

export type { ArchitectureModule, ArchitecturePolicy, ArchitecturePolicySpec, RetiredExport } from '../types.js';

export class ArchitecturePolicyError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid architecture policy: ${issues.join('; ')}`);
    this.name = 'ArchitecturePolicyError';
    this.issues = issues;
  }
}

const moduleIdPattern = /^[A-Za-z0-9_.@:-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unknownKeys(record: Record<string, unknown>, allowed: readonly string[], where: string, issues: string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) issues.push(`${where} has unknown key "${key}"`);
  }
}

function invalidRoot(root: string): string | undefined {
  if (root.includes('\\')) return 'must use "/" separators';
  if (root.startsWith('/')) return 'must be relative to the repository root';
  if (root.endsWith('/')) return 'must not end with "/"';
  if (root.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return 'must not contain empty, "." or ".." segments';
  }
  return undefined;
}

function readString(record: Record<string, unknown>, key: string, where: string, issues: string[]): string | undefined {
  const value = record[key];
  if (typeof value !== 'string' || value === '' || value !== value.trim()) {
    issues.push(`${where}.${key} must be a non-empty string without surrounding whitespace`);
    return undefined;
  }
  return value;
}

function parseModule(raw: unknown, index: number, issues: string[]): ArchitectureModule | undefined {
  const where = `modules[${index}]`;
  if (!isRecord(raw)) {
    issues.push(`${where} must be an object`);
    return undefined;
  }
  unknownKeys(raw, ['id', 'root', 'allow'], where, issues);
  const id = readString(raw, 'id', where, issues);
  const root = readString(raw, 'root', where, issues);
  if (id !== undefined && !moduleIdPattern.test(id)) issues.push(`${where}.id contains unsupported characters`);
  if (root !== undefined) {
    const problem = invalidRoot(root);
    if (problem !== undefined) issues.push(`${where}.root ${problem}`);
  }
  const allow = raw.allow;
  if (!Array.isArray(allow) || !allow.every((entry): entry is string => typeof entry === 'string' && entry !== '')) {
    issues.push(`${where}.allow must be an array of non-empty strings`);
    return undefined;
  }
  return id === undefined || root === undefined ? undefined : { id, root, allow };
}

function parseRetired(raw: unknown, index: number, issues: string[]): RetiredExport | undefined {
  const where = `retired[${index}]`;
  if (!isRecord(raw)) {
    issues.push(`${where} must be an object`);
    return undefined;
  }
  unknownKeys(raw, ['module', 'export', 'replacement'], where, issues);
  const module = readString(raw, 'module', where, issues);
  const exported = readString(raw, 'export', where, issues);
  const replacement = readString(raw, 'replacement', where, issues);
  if (module === undefined || exported === undefined || replacement === undefined) return undefined;
  if (exported === replacement) issues.push(`${where}.replacement must differ from export`);
  return { module, export: exported, replacement };
}

function duplicates(values: readonly string[]): string[] {
  return [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];
}

export function parseArchitecturePolicy(input: unknown): ArchitecturePolicy {
  const issues: string[] = [];
  if (!isRecord(input)) throw new ArchitecturePolicyError(['policy must be an object']);
  unknownKeys(input, ['modules', 'retired'], 'policy', issues);
  const rawModules = input.modules;
  const rawRetired = input.retired;
  if (!Array.isArray(rawModules)) issues.push('policy.modules must be an array');
  if (!Array.isArray(rawRetired)) issues.push('policy.retired must be an array');
  const modules = (Array.isArray(rawModules) ? rawModules as unknown[] : [])
    .map((entry, index) => parseModule(entry, index, issues))
    .filter((entry): entry is ArchitectureModule => entry !== undefined);
  const retired = (Array.isArray(rawRetired) ? rawRetired as unknown[] : [])
    .map((entry, index) => parseRetired(entry, index, issues))
    .filter((entry): entry is RetiredExport => entry !== undefined);

  for (const id of duplicates(modules.map((entry) => entry.id))) issues.push(`duplicate module id "${id}"`);
  for (const root of duplicates(modules.map((entry) => entry.root))) issues.push(`duplicate module root "${root}"`);
  const ids = new Set(modules.map((entry) => entry.id));
  for (const entry of modules) {
    for (const id of duplicates(entry.allow)) issues.push(`module "${entry.id}" lists "${id}" twice in allow`);
    for (const target of entry.allow) {
      if (target === entry.id) issues.push(`module "${entry.id}" must not allow itself`);
      else if (!ids.has(target)) issues.push(`module "${entry.id}" allows unknown module "${target}"`);
    }
  }
  for (const entry of retired) {
    if (!ids.has(entry.module)) issues.push(`retired export "${entry.export}" names unknown module "${entry.module}"`);
  }
  for (const key of duplicates(retired.map((entry) => `${entry.module}#${entry.export}`))) {
    issues.push(`duplicate retired entry "${key}"`);
  }
  if (issues.length > 0) throw new ArchitecturePolicyError(issues);
  return { modules, retired };
}

export function enforcesArchitecture(policy: Pick<ArchitecturePolicy, 'modules'>): boolean {
  return policy.modules.length > 0;
}

export function parseArchitecturePolicySpec(input: unknown): EnforcedArchitecturePolicy {
  if (!isRecord(input)) throw new ArchitecturePolicyError(['policy must be an object']);
  const { enforce, ...rest } = input;
  const policy = parseArchitecturePolicy({ retired: [], ...rest });
  if (enforce === undefined) return policy;
  if (enforce !== 'default' && enforce !== 'advisory' && enforce !== 'locked') {
    throw new ArchitecturePolicyError(['policy.enforce must be one of default, advisory, locked']);
  }
  return { ...policy, enforce };
}
