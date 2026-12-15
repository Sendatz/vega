export interface WaveTaskInput {
  readonly id: string;
  readonly paths?: readonly string[];
  readonly features?: readonly string[];
  readonly resources?: readonly string[];
  readonly dependsOn?: readonly string[];
}

export interface TaskWave<T extends WaveTaskInput> {
  readonly waveIndex: number;
  readonly tasks: readonly T[];
}

interface OpenWave<T> {
  readonly tasks: T[];
  readonly paths: string[];
  readonly features: Set<string>;
  readonly resources: Set<string>;
  readonly exclusive: boolean;
}

function normalizePath(path: string): string {
  const unified = path.replaceAll('\\', '/');
  const segments = unified.split('/').filter((segment) => segment !== '' && segment !== '.');
  const unplaceable = unified.startsWith('/') || /^[a-z]:/i.test(segments[0] ?? '') || segments.includes('..');
  return unplaceable ? '' : segments.join('/');
}

function foldCase(text: string): string {
  return Array.from(text.normalize('NFD'), (point) => point.toLowerCase().toUpperCase()).join('').normalize('NFD');
}

function comparisonKey(path: string): string {
  let key = path;
  let next = foldCase(path);
  while (next !== key) {
    key = next;
    next = foldCase(key);
  }
  return key;
}

function covers(directory: string, path: string): boolean {
  return path.startsWith(`${directory}/`);
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || covers(a, b) || covers(b, a);
}

function validateTasks(tasks: readonly WaveTaskInput[]): void {
  const ids = new Set<string>();
  for (const { id } of tasks) {
    if (id.trim() === '') throw new Error('Task id must not be blank');
    if (ids.has(id)) throw new Error(`Duplicate task id: ${id}`);
    ids.add(id);
  }
  for (const { id, features = [], resources = [] } of tasks) {
    if ([...features, ...resources].some((token) => token.trim() === '')) throw new Error(`Task ${id} declares a blank feature or resource`);
  }
  for (const { id, dependsOn = [] } of tasks) {
    for (const dependency of dependsOn) {
      if (dependency === id) throw new Error(`Task ${id} depends on itself`);
      if (!ids.has(dependency)) throw new Error(`Task ${id} depends on unknown task: ${dependency}`);
    }
  }
}

function sortByDependencies<T extends WaveTaskInput>(tasks: readonly T[]): T[] {
  const sorted: T[] = [];
  const done = new Set<string>();
  let pending = tasks;
  while (pending.length > 0) {
    const next = pending.find((task) => (task.dependsOn ?? []).every((dependency) => done.has(dependency)));
    if (!next) throw new Error(`Task dependency cycle blocks: ${pending.map((task) => task.id).join(', ')}`);
    sorted.push(next);
    done.add(next.id);
    pending = pending.filter((task) => task !== next);
  }
  return sorted;
}

export function partitionTaskWaves<T extends WaveTaskInput>(tasks: readonly T[]): TaskWave<T>[] {
  validateTasks(tasks);
  const waves: OpenWave<T>[] = [];
  const waveOfTask = new Map<string, number>();
  for (const task of sortByDependencies(tasks)) {
    const paths = (task.paths ?? []).map((path) => comparisonKey(normalizePath(path)));
    const exclusive = paths.length === 0 || paths.includes('');
    const features = task.features ?? [];
    const resources = task.resources ?? [];
    const earliest = Math.max(-1, ...(task.dependsOn ?? []).map((dependency) => waveOfTask.get(dependency) ?? -1)) + 1;
    const found = exclusive
      ? -1
      : waves.findIndex((wave, index) => index >= earliest && !wave.exclusive
        && !wave.paths.some((taken) => paths.some((path) => pathsOverlap(taken, path)))
        && !features.some((feature) => wave.features.has(feature))
        && !resources.some((resource) => wave.resources.has(resource)));
    const open = waves[found];
    waveOfTask.set(task.id, open ? found : waves.length);
    if (open) {
      open.tasks.push(task);
      open.paths.push(...paths);
      for (const feature of features) open.features.add(feature);
      for (const resource of resources) open.resources.add(resource);
    } else {
      waves.push({ tasks: [task], paths, features: new Set(features), resources: new Set(resources), exclusive });
    }
  }
  return waves.map((wave, waveIndex) => ({ waveIndex, tasks: wave.tasks }));
}

export function ownedPathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  const leftKeys = left.map((path) => comparisonKey(normalizePath(path)));
  const rightKeys = right.map((path) => comparisonKey(normalizePath(path)));
  if (leftKeys.length === 0 || rightKeys.length === 0 || leftKeys.includes('') || rightKeys.includes('')) return true;
  return leftKeys.some((a) => rightKeys.some((b) => pathsOverlap(a, b)));
}
