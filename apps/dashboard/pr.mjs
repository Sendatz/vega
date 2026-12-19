import { fillTranslations, translateTasks } from "./translate.mjs";

const ttl = 60_000;

export function createPullRequestReader({ repo, root, command, offline }) {
  const cache = new Map();

  async function rawPullRequest(number) {
    if (!Number.isSafeInteger(number) || number <= 0)
      throw new RangeError("Invalid pull request number");
    if (offline || !/^[-\w.]+\/[-\w.]+$/.test(repo))
      throw new Error("GitHub unavailable");
    const raw = await command("gh", [
      "pr",
      "view",
      String(number),
      "--repo",
      repo,
      "--json",
      "number,title,body,url,createdAt,updatedAt,state",
    ]);
    const pr = JSON.parse(raw);
    if (
      pr?.number !== number ||
      typeof pr.title !== "string" ||
      (pr.body != null && typeof pr.body !== "string")
    )
      throw new Error("Invalid pull request");

    const { title, url, createdAt, updatedAt, state } = pr;
    const body = pr.body ?? "";
    return { number, title, body, url, createdAt, updatedAt, state };
  }

  async function load(number) {
    const original = await rawPullRequest(number);
    const { title, body } = original;
    const items = [{ id: number, title, contract: body }];
    async function read() {
      const translations = await translateTasks(items, root).catch(
        () => new Map(),
      );
      const ja = translations.get(number);
      return {
        ...original,
        titleJa: ja?.titleJa ?? "",
        bodyJa: ja?.descriptionJa ?? "",
      };
    }
    const preview = await read();
    if (
      process.platform !== "darwin" ||
      process.env.VEGA_TRANSLATE === "0" ||
      (preview.titleJa && (!body || preview.bodyJa))
    )
      return { preview, full: preview };
    const full = fillTranslations(items, root)
      .catch(() => {})
      .then(read);
    return { preview: { ...preview, translating: true }, full };
  }

  async function read(number, quick = false) {
    const now = Date.now();
    for (const [key, entry] of cache)
      if (entry.expiresAt <= now) cache.delete(key);
    let entry = cache.get(number);
    if (!entry) {
      entry = { pending: load(number), expiresAt: Infinity };
      cache.set(number, entry);
      entry.pending.then(
        async (pair) => {
          pair.preview = await pair.full;
          entry.expiresAt = Date.now() + ttl;
        },
        () => cache.delete(number),
      );
    }
    const pair = await entry.pending;
    return quick ? pair.preview : pair.full;
  }
  read.raw = rawPullRequest;
  return read;
}
