import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { validateAskArtifacts } from "./ask-tools.mjs";
import { conversationBodyLimit, validPrompt } from "./conversation.mjs";
import { serialized, writeJsonFile } from "./json-store.mjs";

const route = "/api/v2/conversations";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validId = (id) => typeof id === "string" && uuid.test(id);
const text = (value, max) => typeof value === "string" && value.length <= max && Boolean(value.trim());
const scope = (id) => id === null || (text(id, 128) && !/[\u0000-\u001f\u007f]/u.test(id));
const engine = (value) => text(value, 512) &&
  /^[^\s\u0000-\u001f\u007f]+$/u.test(value);
const revision = (value) => Number.isSafeInteger(value) && value >= 1;
const fields = (value, required, optional = []) =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));

const validArtifacts = (artifacts) => artifacts !== null && typeof artifacts === "object" &&
  JSON.stringify(validateAskArtifacts({
    chartId: artifacts.chart?.id, chartSummaryJa: artifacts.chart?.summaryJa,
    savedViewLabelJa: artifacts.savedView?.labelJa, savedViewHref: artifacts.savedView?.href,
    cliCommand: artifacts.cliEquivalent,
  })) === JSON.stringify(artifacts);

function validTurn(turn) {
  return fields(turn, ["question", "answer", "sources"], ["prUnavailable", "truncated", "artifacts"]) &&
    (!Object.hasOwn(turn, "artifacts") || validArtifacts(turn.artifacts)) &&
    validPrompt(turn.question) && text(turn.answer, 64000) &&
    Array.isArray(turn.sources) && turn.sources.length <= 256 &&
    turn.sources.every((source) => text(source, 512)) &&
    ["prUnavailable", "truncated"].every((key) =>
      !Object.hasOwn(turn, key) || typeof turn[key] === "boolean");
}

function validThread(thread) {
  return fields(thread, ["id", "title", "updatedAt", "version", "taskId", "engine", "turns"]) &&
    validId(thread.id) && text(thread.title, 120) &&
    typeof thread.updatedAt === "string" && Number.isFinite(Date.parse(thread.updatedAt)) &&
    new Date(thread.updatedAt).toISOString() === thread.updatedAt &&
    revision(thread.version) && scope(thread.taskId) && engine(thread.engine) &&
    Array.isArray(thread.turns) && thread.turns.length === thread.version &&
    thread.turns.every(validTurn);
}

const summary = ({ turns, ...rest }) => rest;

export function createConversations({ root }) {
  const file = join(root, "conversations", "threads.json");
  const run = serialized();
  async function load() {
    const contents = await readFile(file, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "[]";
    });
    const threads = JSON.parse(contents);
    if (!Array.isArray(threads) || !threads.every(validThread) ||
        new Set(threads.map(({ id }) => id)).size !== threads.length)
      throw new Error("Invalid conversation store");
    return threads;
  }

  return ({ method, id, taskId, version, input }) => run(async () => {
    const threads = await load();
    if (method === "GET" && id === null)
      return [200, { items: threads.filter((thread) => thread.taskId === taskId).reverse()
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(summary) }];

    if (method === "POST" && id === null) {
      const thread = {
        id: randomUUID(),
        title: Array.from(input.turn.question.trim().replace(/\s+/gu, " ")).slice(0, 60).join(""),
        updatedAt: new Date().toISOString(),
        version: 1,
        taskId,
        engine: input.engine,
        turns: [input.turn],
      };
      await writeJsonFile(file, [...threads, thread]);
      return [201, summary(thread)];
    }

    const index = threads.findIndex((thread) => thread.id === id && thread.taskId === taskId);
    if (index === -1) return [404];
    const thread = threads[index];
    if (method === "GET") return [200, thread];
    if (thread.version !== version || (input && thread.engine !== input.engine)) return [409];
    threads.splice(index, 1);
    if (method === "DELETE") {
      await writeJsonFile(file, threads);
      return [200, { deleted: true }];
    }
    const updated = {
      ...thread,
      updatedAt: new Date().toISOString(),
      version: version + 1,
      turns: [...thread.turns, input.turn],
    };
    await writeJsonFile(file, [...threads, updated]);
    return [200, summary(updated)];
  });
}

export const isConversationRoute = (path) => path === route || path.startsWith(route + "/");

export async function serveConversations({ req, res, url, service, origin, readJson }) {
  const fail = (status) => res.writeHead(status).end();
  const { method } = req;
  if ((req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin") ||
      (["POST", "DELETE"].includes(method) && req.headers.origin !== origin)) return fail(403);
  if (!service) return fail(404);

  let id = url.pathname === route ? null : url.pathname.slice(route.length + 1);
  if (id !== null && !validId(id)) return fail(400);
  if (method !== "GET" && !(method === "POST" && id === null) &&
      !(method === "DELETE" && id !== null)) return fail(405);

  try {
    decodeURIComponent(url.search);
  } catch {
    return fail(400);
  }
  const params = url.searchParams;
  let taskId = params.get("taskId");
  const rawVersion = params.get("version");
  let version = Number(rawVersion);
  const allowed = method === "DELETE" ? ["taskId", "version"] : method === "GET" ? ["taskId"] : [];
  if ([...params.keys()].some((key) => !allowed.includes(key) || params.getAll(key).length !== 1) ||
      (params.has("taskId") && !scope(taskId)) ||
      (method === "DELETE" && (!/^[1-9][0-9]*$/.test(rawVersion ?? "") || !revision(version))))
    return fail(400);

  let input;
  if (method === "POST") {
    if (req.headers["content-type"] !== "application/json") return fail(400);
    try {
      input = await readJson(req, conversationBodyLimit, { strict: true });
    } catch {
      req.resume();
      return fail(400);
    }
    if (!fields(input, ["id", "taskId", "version", "engine", "turn"]) ||
        !scope(input.taskId) || !engine(input.engine) || !validTurn(input.turn) ||
        !(input.id === null ? input.version === 0 : validId(input.id) && revision(input.version)))
      return fail(400);
    ({ id, taskId, version } = input);
  }

  const [status, data] = await service({ method, id, taskId, version, input });
  if (data === undefined) return fail(status);
  return res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
    .end(JSON.stringify(data));
}
