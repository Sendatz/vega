import type { WorkKind } from '../types.js';
import { parseUniqueObservationJson } from './observation-json.js';
import { requireTaskIdentity } from './task-model.js';

export interface WorkSplitChildSpec {
  readonly title: string;
  readonly contract: string;
  readonly kind?: WorkKind;
  readonly ownerId?: string;
  readonly model?: string;
  readonly harness?: string;
  readonly branch?: string;
  readonly worktree?: string;
  readonly base?: string;
}

const allowedKeys = new Set([
  'title',
  'expectedResult',
  'contract',
  'kind',
  'owner',
  'model',
  'harness',
  'branch',
  'worktree',
  'base',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function optionalString(record: Record<string, unknown>, field: string, index: number): string | undefined {
  if (!Object.hasOwn(record, field) || record[field] === undefined) return undefined;
  const value = record[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Split child #${index + 1} field "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

export function parseWorkSplitSpecs(rawText: string): readonly WorkSplitChildSpec[] {
  if (rawText.trim().length === 0) {
    throw new Error('Split children input must be a JSON array of at least 2 child specs.');
  }
  const parsed = parseUniqueObservationJson(rawText);
  if (!parsed.ok) {
    throw new Error('Split children input must be valid JSON with unique keys.');
  }
  if (!Array.isArray(parsed.value) || parsed.value.length < 2) {
    throw new Error('Task split requires at least 2 child contracts.');
  }

  const seenBranches = new Set<string>();
  const seenWorktrees = new Set<string>();
  const specs: WorkSplitChildSpec[] = [];

  for (let index = 0; index < parsed.value.length; index += 1) {
    if (!Object.hasOwn(parsed.value, index)) {
      throw new Error(`Split child #${index + 1} must be an object.`);
    }
    const raw: unknown = parsed.value[index];
    if (!isRecord(raw)) {
      throw new Error(`Split child #${index + 1} must be an object.`);
    }
    for (const key of Object.keys(raw)) {
      if (!allowedKeys.has(key)) {
        throw new Error(`Split child #${index + 1} contains unsupported field "${key}".`);
      }
    }

    const title = optionalString(raw, 'title', index);
    if (title === undefined) {
      throw new Error(`Split child #${index + 1} requires a non-empty "title".`);
    }
    const expectedResult = optionalString(raw, 'expectedResult', index);
    const contractField = optionalString(raw, 'contract', index);
    if (expectedResult !== undefined && contractField !== undefined && expectedResult !== contractField) {
      throw new Error(`Split child #${index + 1} specifies conflicting "expectedResult" and "contract" values.`);
    }
    const contract = expectedResult ?? contractField;
    if (contract === undefined) {
      throw new Error(`Split child #${index + 1} requires a non-empty "expectedResult" (or "contract").`);
    }

    let kind: WorkKind | undefined;
    if (Object.hasOwn(raw, 'kind') && raw.kind !== undefined) {
      if (raw.kind !== 'change' && raw.kind !== 'bug') {
        throw new Error(`Split child #${index + 1} field "kind" must be "change" or "bug".`);
      }
      kind = raw.kind;
    }

    const ownerId = optionalString(raw, 'owner', index);
    const model = optionalString(raw, 'model', index);
    const harness = optionalString(raw, 'harness', index);
    const identity = requireTaskIdentity({
      ...(model === undefined ? {} : { model }),
      ...(harness === undefined ? {} : { harness }),
    });

    const branch = optionalString(raw, 'branch', index);
    if (branch !== undefined) {
      if (seenBranches.has(branch)) {
        throw new Error(`Split children must use distinct branches (duplicate "${branch}").`);
      }
      seenBranches.add(branch);
    }

    const worktree = optionalString(raw, 'worktree', index);
    if (worktree !== undefined) {
      if (seenWorktrees.has(worktree)) {
        throw new Error(`Split children must use distinct worktrees (duplicate "${worktree}").`);
      }
      seenWorktrees.add(worktree);
    }

    const base = optionalString(raw, 'base', index);

    specs.push({
      title,
      contract,
      ...(kind === undefined ? {} : { kind }),
      ...(ownerId === undefined ? {} : { ownerId }),
      ...identity,
      ...(branch === undefined ? {} : { branch }),
      ...(worktree === undefined ? {} : { worktree }),
      ...(base === undefined ? {} : { base }),
    });
  }

  return specs;
}
