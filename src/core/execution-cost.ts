import { type AgentHarness, isAgentHarness } from './agent-router.js';
import { classifyTaskModel } from './task-model.js';

const PHASES = ['implementation', 'verification', 'review', 'ci'] as const;

export type ExecutionPhase = (typeof PHASES)[number];

export type ExecutionModel =
  | Readonly<{ observed: string; harness: AgentHarness; missing?: never }>
  | Readonly<{ missing: string; observed?: never; harness?: never }>;

export type ExecutionCharge =
  | Readonly<{ kind: 'measured' | 'estimated'; usd: number; reason?: never }>
  | Readonly<{ kind: 'missing'; reason: string; usd?: never }>;

export type ExecutionCost = Readonly<{
  runId: string;
  jobId: string;
  attempt: number;
  phase: ExecutionPhase;
  executionId: string;
  source: string;
  durationMs: number;
  model: ExecutionModel;
  charge: ExecutionCharge;
}>;

function reject(): never {
  throw new Error('Invalid execution cost');
}

function jsonFields(value: unknown): ReadonlyMap<string, unknown> {
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) return reject();
  return new Map(Reflect.ownKeys(value).map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor)) return reject();
    const field: unknown = descriptor.value;
    return [key, field];
  }));
}

function exactFields(fields: ReadonlyMap<string, unknown>, keys: readonly string[]): ReadonlyMap<string, unknown> {
  if (fields.size !== keys.length || !keys.every((key) => fields.has(key))) return reject();
  return fields;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value !== value.trim()) return reject();
  return value;
}

function amount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return reject();
  return value === 0 ? 0 : value;
}

function count(value: unknown): number {
  const parsed = amount(value);
  return Number.isSafeInteger(parsed) ? parsed : reject();
}

function phase(value: unknown): ExecutionPhase {
  return PHASES.find((candidate) => candidate === value) ?? reject();
}

function model(value: unknown): ExecutionModel {
  const fields = jsonFields(value);
  if (fields.has('missing')) return { missing: text(exactFields(fields, ['missing']).get('missing')) };
  const pair = exactFields(fields, ['observed', 'harness']);
  const observed = classifyTaskModel(pair.get('observed'));
  const harness = pair.get('harness');
  if (observed.kind !== 'specified' || !isAgentHarness(harness)) return reject();
  return { observed: observed.id, harness };
}

function charge(value: unknown): ExecutionCharge {
  const fields = jsonFields(value);
  const kind = fields.get('kind');
  if (kind === 'missing') return { kind, reason: text(exactFields(fields, ['kind', 'reason']).get('reason')) };
  if (kind !== 'measured' && kind !== 'estimated') return reject();
  return { kind, usd: amount(exactFields(fields, ['kind', 'usd']).get('usd')) };
}

export function parseExecutionCost(value: unknown): ExecutionCost {
  const fields = exactFields(jsonFields(value), [
    'runId', 'jobId', 'attempt', 'phase', 'executionId', 'source', 'durationMs', 'model', 'charge',
  ]);
  return {
    runId: text(fields.get('runId')),
    jobId: text(fields.get('jobId')),
    attempt: count(fields.get('attempt')),
    phase: phase(fields.get('phase')),
    executionId: text(fields.get('executionId')),
    source: text(fields.get('source')),
    durationMs: count(fields.get('durationMs')),
    model: model(fields.get('model')),
    charge: charge(fields.get('charge')),
  };
}
