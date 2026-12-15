import type { WaveTaskInput } from './core/task-wave-planner.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseWaveTask(value: unknown, index: number): WaveTaskInput {
  const label = `Task ${index + 1}`;
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  const { id, ownedPaths, dependsOn, features, resources } = value;
  if (typeof id !== 'string' || !id.trim()) throw new Error(`${label} needs a non-empty string id`);
  if (!isStringArray(ownedPaths)) throw new Error(`${label} needs ownedPaths as an array of strings`);
  if (dependsOn !== undefined && !isStringArray(dependsOn)) throw new Error(`${label} needs dependsOn as an array of strings`);
  if (features !== undefined && !isStringArray(features)) throw new Error(`${label} needs features as an array of strings`);
  if (resources !== undefined && !isStringArray(resources)) throw new Error(`${label} needs resources as an array of strings`);
  return {
    id,
    paths: ownedPaths,
    ...(dependsOn === undefined ? {} : { dependsOn }),
    ...(features === undefined ? {} : { features }),
    ...(resources === undefined ? {} : { resources }),
  };
}

export function parseWaveTasks(text: string): WaveTaskInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in --tasks input: ${error instanceof Error ? error.message : String(error)}`);
  }
  const tasks = isRecord(parsed) ? parsed.tasks : parsed;
  if (!Array.isArray(tasks)) throw new Error('--tasks input must be a JSON array of tasks or { "tasks": [...] }');
  return tasks.map(parseWaveTask);
}
