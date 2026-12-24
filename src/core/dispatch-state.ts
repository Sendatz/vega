import type { WorkStageSlot } from './stage-capacity.js';
import { parseObservationJson } from './observation-json.js';

export interface DispatchRequest {
  readonly requestId: string;
  readonly taskId: string;
  readonly stage: WorkStageSlot;
  readonly observedHead: string;
  readonly expiresAt: number;
  readonly status: 'reserved' | 'issued' | 'unknown' | 'confirmed' | 'completed' | 'released';
  readonly receipt?: string;
}

export interface DispatchState {
  readonly repo: string;
  readonly owner: string;
  readonly generation: number;
  readonly requests: readonly DispatchRequest[];
}

interface DispatchContext {
  readonly repo: string;
  readonly owner: string;
  readonly generation: number;
}

export type DispatchAction =
  | (DispatchContext & { readonly kind: 'handoff'; readonly nextOwner: string })
  | (DispatchContext & {
      readonly kind: 'reserve';
      readonly requestId: string;
      readonly taskId: string;
      readonly stage: WorkStageSlot;
      readonly observedHead: string;
      readonly expiresAt: number;
      readonly now: number;
    })
  | (DispatchContext & { readonly kind: 'issue'; readonly requestId: string; readonly now: number })
  | (DispatchContext & { readonly kind: 'expire'; readonly requestId: string; readonly now: number })
  | (DispatchContext & { readonly kind: 'uncertain'; readonly requestId: string })
  | (DispatchContext & { readonly kind: 'confirm'; readonly requestId: string; readonly receipt: string })
  | (DispatchContext & { readonly kind: 'complete'; readonly requestId: string; readonly receipt: string });

const ACTION_FIELDS: Readonly<Record<DispatchAction['kind'], readonly string[]>> = {
  handoff: ['kind', 'repo', 'owner', 'generation', 'nextOwner'],
  reserve: ['kind', 'repo', 'owner', 'generation', 'requestId', 'taskId', 'stage', 'observedHead', 'expiresAt', 'now'],
  issue: ['kind', 'repo', 'owner', 'generation', 'requestId', 'now'],
  expire: ['kind', 'repo', 'owner', 'generation', 'requestId', 'now'],
  uncertain: ['kind', 'repo', 'owner', 'generation', 'requestId'],
  confirm: ['kind', 'repo', 'owner', 'generation', 'requestId', 'receipt'],
  complete: ['kind', 'repo', 'owner', 'generation', 'requestId', 'receipt'],
};

const STAGES: readonly WorkStageSlot[] = ['design', 'implement', 'full-check', 'review', 'land'];
const STATUSES: readonly DispatchRequest['status'][] = ['reserved', 'issued', 'unknown', 'confirmed', 'completed', 'released'];
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const PRINTABLE_RECEIPT = /[\p{L}\p{N}\p{P}\p{S}]/u;
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const LINE_OR_PARAGRAPH_SEPARATOR = /[\p{Zl}\p{Zp}]/u;
const TASK_ID = /^task-[1-9][0-9]*$/u;
const GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function fail(): never {
  throw new Error('Invalid dispatch transition');
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && !CONTROL.test(value);
}

function validReceipt(value: unknown): value is string {
  if (typeof value !== 'string' || CONTROL.test(value) || LINE_OR_PARAGRAPH_SEPARATOR.test(value)) return false;
  let hasPrintableIdentifier = false;
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return false;
    if (character !== '\u2800' && !DEFAULT_IGNORABLE.test(character) && PRINTABLE_RECEIPT.test(character)) {
      hasPrintableIdentifier = true;
    }
  }
  return hasPrintableIdentifier;
}

function validCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isDispatchActionKind(value: string): value is DispatchAction['kind'] {
  return Object.hasOwn(ACTION_FIELDS, value);
}

function validRequest(value: unknown): value is DispatchRequest {
  if (!record(value)) return false;
  const hasReceipt = Object.hasOwn(value, 'receipt');
  const keys = hasReceipt
    ? ['requestId', 'taskId', 'stage', 'observedHead', 'expiresAt', 'status', 'receipt']
    : ['requestId', 'taskId', 'stage', 'observedHead', 'expiresAt', 'status'];
  return exactKeys(value, keys)
    && validIdentifier(value.requestId)
    && typeof value.taskId === 'string'
    && TASK_ID.test(value.taskId)
    && STAGES.includes(value.stage as WorkStageSlot)
    && typeof value.observedHead === 'string'
    && GIT_OID.test(value.observedHead)
    && value.observedHead !== '0'.repeat(value.observedHead.length)
    && typeof value.expiresAt === 'number'
    && Number.isSafeInteger(value.expiresAt)
    && value.expiresAt > 0
    && STATUSES.includes(value.status as DispatchRequest['status'])
    && (hasReceipt
      ? typeof value.receipt === 'string' && value.receipt.length > 0
        && (value.status === 'confirmed' || value.status === 'completed')
      : value.status !== 'confirmed' && value.status !== 'completed');
}

export function isDispatchState(value: unknown): value is DispatchState {
  if (!record(value) || !exactKeys(value, ['repo', 'owner', 'generation', 'requests'])
    || !validIdentifier(value.repo) || !validIdentifier(value.owner)
    || typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation) || value.generation < 1
    || !Array.isArray(value.requests)) return false;
  const requests = value.requests as unknown[];
  const ids = new Set<string>();
  const receipts = new Set<string>();
  const heldTasks = new Set<string>();
  const heldKeys = new Set<string>();
  const completedKeys = new Set<string>();
  for (const request of requests) {
    if (!validRequest(request) || ids.has(request.requestId)) return false;
    ids.add(request.requestId);
    if (request.receipt !== undefined) {
      if (receipts.has(request.receipt)) return false;
      receipts.add(request.receipt);
    }
    if (request.status === 'reserved' || request.status === 'issued' || request.status === 'unknown'
      || request.status === 'confirmed') {
      const key = `${request.taskId}\u0000${request.stage}\u0000${request.observedHead}`;
      if (completedKeys.has(key)) return false;
      if (heldTasks.has(request.taskId)) return false;
      heldTasks.add(request.taskId);
      heldKeys.add(key);
    }
    if (request.status === 'completed') {
      const key = `${request.taskId}\u0000${request.stage}\u0000${request.observedHead}`;
      if (completedKeys.has(key) || heldKeys.has(key)) return false;
      completedKeys.add(key);
    }
  }
  return true;
}

function validateState(state: unknown): asserts state is DispatchState {
  if (!isDispatchState(state)) fail();
}

function freezeState(state: DispatchState): DispatchState {
  const requests = Object.freeze(state.requests.map((request) => Object.freeze({ ...request })));
  return Object.freeze({ repo: state.repo, owner: state.owner, generation: state.generation, requests });
}

export function initialDispatch(repo: string, owner: string): DispatchState {
  if (!validIdentifier(repo) || !validIdentifier(owner)) fail();
  return freezeState({ repo, owner, generation: 1, requests: [] });
}

function validateAction(state: DispatchContext, action: unknown): asserts action is DispatchAction {
  if (!record(action) || typeof action.kind !== 'string' || !isDispatchActionKind(action.kind)) fail();
  const keys = ACTION_FIELDS[action.kind];
  if (keys === undefined || !exactKeys(action, keys)
    || action.repo !== state.repo || action.owner !== state.owner || action.generation !== state.generation) fail();
  if (action.kind === 'handoff') {
    if (!validIdentifier(action.nextOwner) || action.nextOwner === state.owner
      || state.generation === Number.MAX_SAFE_INTEGER) fail();
    return;
  }
  if (!validIdentifier(action.requestId)) fail();
  if (action.kind === 'reserve') {
    if (typeof action.taskId !== 'string' || !TASK_ID.test(action.taskId)
      || !STAGES.includes(action.stage as WorkStageSlot)
      || typeof action.observedHead !== 'string' || !GIT_OID.test(action.observedHead)
      || action.observedHead === '0'.repeat(action.observedHead.length)
      || typeof action.expiresAt !== 'number' || !Number.isSafeInteger(action.expiresAt) || action.expiresAt < 1
      || !validCounter(action.now) || action.now >= action.expiresAt) fail();
    return;
  }
  if ((action.kind === 'issue' || action.kind === 'expire') && !validCounter(action.now)) fail();
  if ((action.kind === 'confirm' || action.kind === 'complete')
    && (typeof action.receipt !== 'string' || action.receipt.length === 0)) fail();
}

function structuralColonCount(raw: string): number {
  let count = 0;
  let inString = false;
  let escaped = false;
  for (const character of raw) {
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === ':') count += 1;
  }
  return count;
}

export function parseDispatchAction(raw: string): DispatchAction {
  const parsed = parseObservationJson(raw);
  if (!parsed.ok || !record(parsed.value)) fail();
  const fields = parsed.value;
  const keys = Object.keys(fields);
  if (keys.length !== structuralColonCount(raw) || typeof fields.kind !== 'string'
    || !isDispatchActionKind(fields.kind)) fail();
  const actionFields = ACTION_FIELDS[fields.kind];
  const callerFields = actionFields.filter((field) => field !== 'now');
  if (!exactKeys(fields, callerFields)) fail();
  const repo = fields.repo;
  const owner = fields.owner;
  const generation = fields.generation;
  if (!validIdentifier(repo) || !validIdentifier(owner)
    || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) fail();
  const context: DispatchContext = { repo, owner, generation };
  let candidate: unknown = actionFields.includes('now') ? { ...fields, now: 0 } : fields;
  validateAction(context, candidate);
  if ((candidate.kind === 'confirm' || candidate.kind === 'complete') && !validReceipt(candidate.receipt)) fail();
  return candidate;
}

function findRequest(state: DispatchState, requestId: string): DispatchRequest {
  const request = state.requests.find((candidate) => candidate.requestId === requestId);
  if (request === undefined) fail();
  return request;
}

function replaceRequest(state: DispatchState, next: DispatchRequest): DispatchState {
  return freezeState({ ...state, requests: state.requests.map((request) => request.requestId === next.requestId ? next : request) });
}

function requireFullCheckSlot(state: DispatchState, requestId: string): void {
  const checks = state.requests.filter((request) => request.stage === 'full-check');
  const holder = checks.find((request) => request.status === 'issued' || request.status === 'unknown' || request.status === 'confirmed')
    ?? checks.find((request) => request.status === 'reserved');
  if (holder === undefined || holder.requestId === requestId) return;
  const remedy = holder.status === 'reserved' ? 'finish it, or expire it once its deadline passes,'
    : holder.status === 'confirmed' ? 'complete it' : 'confirm and complete it';
  throw new Error(`Full-check slot is held by ${holder.taskId} (${holder.status}); ${remedy} before retrying`);
}

function advanceReserve(state: DispatchState, action: Extract<DispatchAction, { kind: 'reserve' }>): DispatchState {
  const existing = state.requests.find((request) => request.requestId === action.requestId);
  if (existing !== undefined) {
    if (existing.status === 'released') fail();
    if (existing.taskId === action.taskId && existing.stage === action.stage
      && existing.observedHead === action.observedHead && existing.expiresAt === action.expiresAt) return freezeState(state);
    return fail();
  }
  if (state.requests.some((request) => request.taskId === action.taskId
    && (request.status === 'reserved' || request.status === 'issued' || request.status === 'unknown' || request.status === 'confirmed')
    || request.taskId === action.taskId && request.status === 'completed'
      && request.stage === action.stage && request.observedHead === action.observedHead)) fail();
  if (action.stage === 'full-check') requireFullCheckSlot(state, action.requestId);
  const next: DispatchRequest = {
    requestId: action.requestId,
    taskId: action.taskId,
    stage: action.stage,
    observedHead: action.observedHead,
    expiresAt: action.expiresAt,
    status: 'reserved',
  };
  return freezeState({ ...state, requests: [...state.requests, next] });
}

function advanceRequest(state: DispatchState, action: Exclude<DispatchAction, { kind: 'handoff' | 'reserve' }>): DispatchState {
  const current = findRequest(state, action.requestId);
  if (action.kind === 'issue') {
    if (current.status !== 'reserved' || action.now >= current.expiresAt) fail();
    if (current.stage === 'full-check') requireFullCheckSlot(state, current.requestId);
    return replaceRequest(state, { ...current, status: 'issued' });
  }
  if (action.kind === 'expire') {
    if (action.now < current.expiresAt) fail();
    if (current.status === 'reserved') return replaceRequest(state, { ...current, status: 'released' });
    if (current.status === 'issued') return replaceRequest(state, { ...current, status: 'unknown' });
    return freezeState(state);
  }
  if (action.kind === 'uncertain') {
    if (current.status === 'unknown') return freezeState(state);
    if (current.status !== 'issued') fail();
    return replaceRequest(state, { ...current, status: 'unknown' });
  }
  const reusedReceipt = state.requests.find((request) => request.receipt === action.receipt && request.requestId !== action.requestId);
  if (reusedReceipt !== undefined) fail();
  if (action.kind === 'confirm') {
    if (current.status === 'confirmed' || current.status === 'completed') {
      if (current.receipt === action.receipt) return freezeState(state);
      return fail();
    }
    if (current.status !== 'issued' && current.status !== 'unknown') fail();
    return replaceRequest(state, { ...current, status: 'confirmed', receipt: action.receipt });
  }
  if (current.status === 'completed') {
    if (current.receipt === action.receipt) return freezeState(state);
    return fail();
  }
  if (current.status !== 'confirmed' || current.receipt !== action.receipt) fail();
  return replaceRequest(state, { ...current, status: 'completed', receipt: action.receipt });
}

export function advanceDispatch(state: DispatchState, action: DispatchAction): DispatchState {
  validateState(state);
  validateAction(state, action);
  if (action.kind === 'handoff') {
    return freezeState({ ...state, owner: action.nextOwner, generation: state.generation + 1 });
  }
  if (action.kind === 'reserve') return advanceReserve(state, action);
  return advanceRequest(state, action);
}
