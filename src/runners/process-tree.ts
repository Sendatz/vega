export interface OwnedProcess {
  readonly pid?: number | undefined;
  kill(signal: NodeJS.Signals): boolean;
}
