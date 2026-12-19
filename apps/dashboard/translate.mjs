import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const key = (text) => createHash("sha256").update(text).digest("hex");
export const cachePath = (root) => join(root, "translations", "ja-v1.jsonl");

async function readTranslations(root) {
  const cache = new Map();
  let contents;
  try {
    contents = await readFile(cachePath(root), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return cache;
    throw error;
  }
  for (const line of contents.split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (Array.isArray(row) && typeof row[1] === "string")
        cache.set(row[0], row[1]);
    } catch {
      // A writer may have stopped partway through a record.
    }
  }
  return cache;
}

export async function translateTasks(items, cacheRoot) {
  const cache = await readTranslations(cacheRoot);
  const lookup = (text) =>
    typeof text === "string" ? (cache.get(key(text)) ?? "") : "";
  const result = new Map();
  for (const { id, title, contract, note } of items) {
    const titleJa = lookup(title);
    const descriptionJa = lookup(contract);
    const noteJa = lookup(note);
    if (titleJa || descriptionJa || noteJa)
      result.set(id, {
        titleJa,
        descriptionJa,
        ...(noteJa ? { noteJa } : {}),
      });
  }
  return result;
}

export async function fillTranslations(
  items,
  cacheRoot,
  translate = translateLocal,
) {
  const cache = await readTranslations(cacheRoot);
  const missing = new Set();
  for (const field of ["title", "contract", "note"]) {
    for (const item of items) {
      const text = item[field];
      if (typeof text === "string" && text.trim() && !cache.has(key(text)))
        missing.add(text);
    }
  }
  if (!missing.size) return;
  const folder = join(cacheRoot, "translations");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for await (const [source, japanese] of translate([...missing], folder)) {
    if (
      !missing.has(source) ||
      typeof japanese !== "string" ||
      !japanese.trim()
    )
      continue;
    const row = JSON.stringify([key(source), japanese.trim()]);
    await appendFile(cachePath(cacheRoot), "\n" + row, { mode: 0o600 });
    missing.delete(source);
  }
  if (missing.size)
    throw new Error(`${missing.size} text(s) could not be translated locally`);
}

async function* translateLocal(texts, folder) {
  const helper = fileURLToPath(
    new URL("./translate-local.swift", import.meta.url),
  );
  const child = spawn("/usr/bin/swift", [helper], {
    cwd: folder,
    env: {
      ...process.env,
      TMPDIR: folder,
      CLANG_MODULE_CACHE_PATH: join(folder, "clang"),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const done = new Promise((resolve) => {
    child.on("error", resolve);
    child.on("close", resolve);
    child.stdin.on("error", resolve);
  });
  child.stdin.end(JSON.stringify(texts));
  try {
    for await (const line of createInterface({ input: child.stdout }))
      yield JSON.parse(line);
    const status = await done;
    if (status !== 0) throw new Error(`Local translation failed (${status})`);
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const work = process.argv[2];
  if (!work || work === "--help") {
    process.stdout.write(
      "Install the Xcode Command Line Tools and download English and Japanese in macOS 26+ Language & Region > Translation Languages.\n" +
        "Run node apps/dashboard/translate.mjs <path-to-work.json> to cache new or changed text locally.\n" +
        "The dashboard reads this cache on refresh. Set SVEGA_CACHE_DIR to match the dashboard.\n",
    );
    if (!work) process.exitCode = 1;
  } else {
    const root =
      process.env.SVEGA_CACHE_DIR ||
      join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "svega");
    const { items } = JSON.parse(await readFile(work, "utf8"));
    try {
      await fillTranslations(items, root);
      process.stdout.write(
        `Cached Japanese translations for ${items.length} tasks.\n`,
      );
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
