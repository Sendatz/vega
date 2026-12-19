import { streamLines } from "./stream-lines.mjs";
import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export async function generateApple({ root, ...request }, stream) {
  if (process.platform !== "darwin") throw new Error("Requires macOS");
  const cwd = join(root, "apple");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const script = fileURLToPath(new URL("./apple.swift", import.meta.url));
  const exited = Promise.withResolvers();
  const completion = new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Apple Intelligence unavailable"));
    const child = execFile(
      "/usr/bin/swift",
      [script],
      {
        cwd,
        signal: stream?.signal,
        encoding: stream ? "buffer" : "utf8",
        timeout: request.conversation ? 240000 : 120000,
        maxBuffer: 512 * 1024,
        env: {
          HOME: process.env.HOME,
          PATH: "/usr/bin:/bin",
          TMPDIR: cwd,
          CLANG_MODULE_CACHE_PATH: join(cwd, "clang"),
        },
      },
      (error, output) => {
        if (stream) return exited.resolve(error);
        if (error?.code === 2 && request.operation === "task-ask") resolve(null);
        else if (error || !output.trim()) fail();
        else resolve(output.trim());
      },
    );
    child.stdin.on("error", () => {
      if (stream) child.kill();
      else fail();
    });
    child.stdin.end(JSON.stringify(stream ? { ...request, stream: true } : request));
    if (stream) resolve(child);
  });
  if (!stream) return completion;
  const child = await completion;
  let emitted = false;
  try {
    for await (const line of streamLines(Readable.toWeb(child.stdout))) {
      await stream.delta(JSON.parse(line));
      emitted = true;
    }
    const error = await exited.promise;
    if (error?.code === 2 && !emitted) return null;
    if (error) throw new Error("Apple Intelligence unavailable");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
