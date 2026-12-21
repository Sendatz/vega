export const short = 'batch (12ms)\nlast';

export const multiline = `${short} (7ms)\n✔ ${short}`;

export const script = 'check.cjs';

export const nodeSpecFiles = [multiline, script];

export const filePoint = `✔ ${multiline} (9ms)\n`;

export const titlePoint = '✔ arithmetic (0.1ms)\n';

export const counts = 'ℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n';

export const duration = 'ℹ duration_ms 13.5\n';

export const stdout = filePoint + titlePoint + counts + duration;

export const report = { stdout, stderr: '', exitCode: 0 };

export const input = { ...report, nodeSpecFiles };

export const known = (name: string) => nodeSpecFiles.includes(name);

export const pass = { status: 'success', format: 'node-spec', total: 2, passed: 2, failed: 0, skipped: 0, cancelled: 0 };
