export interface WaveTaskInput {
  readonly id: string;
  readonly paths?: readonly string[];
}

export interface TaskWave<T extends WaveTaskInput> {
  readonly waveIndex: number;
  readonly tasks: readonly T[];
}

interface OpenWave<T> {
  readonly tasks: T[];
  readonly paths: string[];
  readonly exclusive: boolean;
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/\/{2,}/g, '/').replace(/^(\.\/)+/, '');
}

function isRepositoryRoot(path: string): boolean {
  return path === '' || path === '.';
}

function covers(directory: string, path: string): boolean {
  return directory.endsWith('/') && (path.startsWith(directory) || `${path}/` === directory);
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || covers(a, b) || covers(b, a);
}

export function partitionTaskWaves<T extends WaveTaskInput>(tasks: readonly T[]): TaskWave<T>[] {
  const waves: OpenWave<T>[] = [];
  for (const task of tasks) {
    const paths = (task.paths ?? []).map(normalizePath);
    const exclusive = paths.length === 0 || paths.some(isRepositoryRoot);
    const open = exclusive
      ? undefined
      : waves.find((wave) => !wave.exclusive && !wave.paths.some((taken) => paths.some((path) => pathsOverlap(taken, path))));
    if (open) {
      open.tasks.push(task);
      open.paths.push(...paths);
    } else {
      waves.push({ tasks: [task], paths, exclusive });
    }
  }
  return waves.map((wave, waveIndex) => ({ waveIndex, tasks: wave.tasks }));
}
