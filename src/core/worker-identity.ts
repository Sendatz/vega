import { type AgentHarness, isAgentHarness } from './agent-router.js';
import { classifyTaskModel } from './task-model.js';

export type WorkerIdentity = Readonly<
  | { kind: 'matched'; harness: AgentHarness; model: string }
  | { kind: 'unverified'; reason: 'request' | 'binding' | 'catalog' | 'display' }
>;

interface WorkerLaunch {
  readonly harness: AgentHarness;
  readonly model: string;
  readonly workerId: string;
  readonly worktree: string;
}

interface CatalogRow {
  readonly id: string;
  readonly resolvedModel: string;
  readonly label: string;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/\p{Cc}/u.test(value);
}

function ownFields(value: unknown): ReadonlyMap<string, unknown> {
  const isRecord = typeof value === 'object' && value !== null && !Array.isArray(value);
  return new Map(isRecord ? Object.entries(value) : []);
}

function catalogRow(value: unknown): CatalogRow | undefined {
  const fields = ownFields(value);
  const id = fields.get('id');
  const resolvedModel = fields.get('resolvedModel');
  const label = fields.get('label');
  return isText(id) && isText(resolvedModel) && isText(label) ? { id, resolvedModel, label } : undefined;
}

function catalogRows(value: unknown): readonly CatalogRow[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.map(catalogRow);
  return rows.every((row) => row !== undefined) ? rows : undefined;
}

function unverified(reason: 'request' | 'binding' | 'catalog' | 'display'): WorkerIdentity {
  return { kind: 'unverified', reason };
}

export function reconcileWorkerIdentity(request: WorkerLaunch, observation: unknown): WorkerIdentity {
  const { harness, model, workerId, worktree } = request;
  if (!isAgentHarness(harness) || classifyTaskModel(model).kind !== 'specified'
    || !isText(workerId) || !isText(worktree)) return unverified('request');

  const observed = ownFields(observation);
  if (!observed.has('display') || !observed.has('catalog') || observed.get('harness') !== harness
    || observed.get('workerId') !== workerId || observed.get('worktree') !== worktree) return unverified('binding');

  const rows = catalogRows(observed.get('catalog'));
  const [canonical, ...duplicates] = rows?.filter((row) => row.id === model) ?? [];
  if (!rows || canonical?.resolvedModel !== model || duplicates.length > 0) return unverified('catalog');

  const sharedLabel = rows.some((row) => row.label === canonical.label && row.resolvedModel !== model);
  if (sharedLabel || observed.get('display') !== canonical.label) return unverified('display');
  return { kind: 'matched', harness, model };
}
