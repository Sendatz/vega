import type { RequiredCheckList } from './required-ci.js';

export interface RequiredPolicy {
  readonly requiredChecks: RequiredCheckList;
  readonly sources: readonly { readonly name: string; readonly appId: number }[];
  readonly mergeQueue?: true;
}

type CheckBindings = Map<string, number | undefined>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isNonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function appendChecks(
  bindings: CheckBindings,
  entries: unknown,
  idField: 'app_id' | 'integration_id',
): boolean {
  if (!isArray(entries)) return false;
  for (const entry of entries) {
    if (!isRecord(entry) || !isNonblank(entry.context)) return false;
    const name = entry.context;
    const id = idField in entry ? entry[idField] : null;
    if (id === null || id === -1) {
      if (!bindings.has(name)) bindings.set(name, undefined);
      continue;
    }
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return false;
    const existing = bindings.get(name);
    if (existing !== undefined && existing !== id) return false;
    bindings.set(name, id);
  }
  return true;
}

function branchBindings(status: Record<string, unknown>): CheckBindings | undefined {
  const hasChecks = 'checks' in status;
  const checks: CheckBindings = new Map();
  if (hasChecks && !appendChecks(checks, status.checks, 'app_id')) return undefined;
  if (!('contexts' in status)) return hasChecks ? checks : undefined;
  if (!isArray(status.contexts)) return undefined;

  const ordered: CheckBindings = new Map();
  for (const name of status.contexts) {
    if (!isNonblank(name) || (hasChecks && !checks.has(name))) return undefined;
    ordered.set(name, checks.get(name));
  }
  return hasChecks && ordered.size !== checks.size ? undefined : ordered;
}

function unreadable(reason: string): RequiredPolicy {
  return { requiredChecks: { kind: 'unreadable', reason }, sources: [] };
}

export function requiredPolicy(
  branch: unknown,
  rulePages: unknown,
  expectedName: string,
  expectedSha: string,
): RequiredPolicy {
  if (!isRecord(branch) || branch.name !== expectedName ||
      !isRecord(branch.commit) || branch.commit.sha !== expectedSha) {
    return unreadable('Branch name or commit does not match the requested branch.');
  }
  if (!isRecord(branch.protection) || !isRecord(branch.protection.required_status_checks)) {
    return unreadable('Branch protection required checks are missing or malformed.');
  }
  const bindings = branchBindings(branch.protection.required_status_checks);
  if (bindings === undefined) {
    return unreadable('Branch protection required checks are malformed or inconsistent.');
  }

  let mergeQueue = false;
  if (!isArray(rulePages) || rulePages.length === 0) {
    return unreadable('Active rule pages are missing or malformed.');
  }
  for (const page of rulePages) {
    if (!isArray(page)) return unreadable('An active rule page is malformed.');
    for (const rule of page) {
      if (!isRecord(rule) || !isNonblank(rule.type)) {
        return unreadable('An active rule has a missing or malformed type.');
      }
      if (rule.type === 'workflows') return unreadable('Required workflows cannot be resolved.');
      if (rule.type === 'merge_queue') mergeQueue = true;
      if (rule.type !== 'required_status_checks') continue;
      if (!isRecord(rule.parameters) ||
          !appendChecks(bindings, rule.parameters.required_status_checks, 'integration_id')) {
        return unreadable('Active required checks are malformed or have conflicting app bindings.');
      }
    }
  }

  const queue: Pick<RequiredPolicy, 'mergeQueue'> = mergeQueue ? { mergeQueue: true } : {};
  const [first, ...rest] = bindings.keys();
  if (first === undefined) return { requiredChecks: { kind: 'none' }, sources: [], ...queue };
  const sources: RequiredPolicy['sources'][number][] = [];
  for (const [name, appId] of bindings) {
    if (appId !== undefined) sources.push({ name, appId });
  }
  return { requiredChecks: { kind: 'names', names: [first, ...rest] }, sources, ...queue };
}
