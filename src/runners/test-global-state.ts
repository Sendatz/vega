export interface GlobalStateHost {
  platform: string;
  env: NodeJS.ProcessEnv;
}

// Embedded into the test worker preload through Function#toString, so it must not reference module scope.
export function createGlobalStateGuard(host: GlobalStateHost) {
  const platform = Object.getOwnPropertyDescriptor(host, 'platform') ?? {};
  const { env, platform: initialPlatform } = host;
  const fold = (name: string): string => initialPlatform === 'win32' ? name.toUpperCase() : name;
  const snapshot = (): Map<string, readonly [string, string | undefined]> =>
    new Map(Object.keys(env).map((name) => [fold(name), [name, env[name]]]));
  const baseline = snapshot();
  const leaks: { readonly unit: string; readonly detail: string }[] = [];
  let current: string | undefined;
  let writer: { readonly unit?: string | undefined; readonly caller?: string | undefined } = {};

  const restoreEnv = (): readonly string[] => {
    const changes = host.env === env ? [] : ['process.env replaced'];
    if (host.env !== env) host.env = env;
    const now = snapshot();
    for (const [key, [name]] of now) {
      if (baseline.has(key)) continue;
      delete env[name];
      changes.push(`process.env.${name} added`);
    }
    for (const [key, [name, value]] of baseline) {
      const seen = now.get(key);
      if (seen?.[1] === value) continue;
      env[name] = value;
      changes.push(`process.env.${name} ${seen === undefined ? 'deleted' : 'changed'}`);
    }
    return changes;
  };

  const settle = (): void => {
    if (host.platform !== initialPlatform) {
      const at = writer.caller === undefined ? '' : ` at ${writer.caller}`;
      leaks.push({ unit: writer.unit ?? current ?? 'unknown', detail: `process.platform left as ${JSON.stringify(host.platform)}${at}` });
      Object.defineProperty(host, 'platform', platform);
    }
    writer = {};
    for (const detail of restoreEnv()) leaks.push({ unit: current ?? 'unknown', detail });
  };

  return {
    leaks,
    settle,
    notePlatformWrite: (unit?: string, caller?: string): void => { writer = { unit, caller }; },
    enter: (unit: string): void => {
      if (unit !== current) settle();
      current = unit;
    },
  };
}
