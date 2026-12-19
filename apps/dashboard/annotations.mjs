import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readJsonFile, serialized, writeJsonFile } from "./json-store.mjs";

export const MAX_ANNOTATIONS = 500;
const MAX_LABEL = 120;
const MAX_NOTE = 1000;
const TIME_LIMIT = 8_640_000_000_000_000;

const time = (value) => Number.isSafeInteger(value) && Math.abs(value) <= TIME_LIMIT;

export class AnnotationLimitError extends Error {}

export function parseAnnotation(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new RangeError("Invalid annotation");
  for (const key of Object.keys(input))
    if (!["from", "to", "label", "note"].includes(key)) throw new RangeError("Unknown field " + key);
  const { from, to, label, note = "" } = input;
  if (!time(from) || !time(to) || from > to) throw new RangeError("Invalid annotation range");
  if (typeof label !== "string" || !label.trim() || label.trim().length > MAX_LABEL)
    throw new RangeError("Invalid label");
  if (typeof note !== "string" || note.length > MAX_NOTE) throw new RangeError("Invalid note");
  return { from, to, label: label.trim(), note };
}

const valid = (value) =>
  value !== null &&
  typeof value === "object" &&
  typeof value.id === "string" &&
  time(value.from) &&
  time(value.to) &&
  typeof value.label === "string" &&
  typeof value.note === "string" &&
  time(value.createdAt);

export function createAnnotations({ root, now = Date.now }) {
  const file = join(root, "annotations.json");
  const exclusive = serialized();
  const load = async () => {
    const raw = await readJsonFile(file);
    return Array.isArray(raw) ? raw.filter(valid).slice(0, MAX_ANNOTATIONS) : [];
  };
  return {
    list: async ({ from = -Infinity, to = Infinity } = {}) =>
      (await load())
        .filter((entry) => entry.from <= to && entry.to >= from)
        .sort((a, b) => a.from - b.from || a.createdAt - b.createdAt),
    create: (input) =>
      exclusive(async () => {
        const fields = parseAnnotation(input);
        const entries = await load();
        if (entries.length >= MAX_ANNOTATIONS) throw new AnnotationLimitError("Annotation limit reached");
        const entry = { id: randomUUID(), ...fields, createdAt: now() };
        await writeJsonFile(file, [...entries, entry]);
        return entry;
      }),
    remove: (id) =>
      exclusive(async () => {
        const entries = await load();
        const rest = entries.filter((entry) => entry.id !== id);
        if (rest.length === entries.length) return false;
        await writeJsonFile(file, rest);
        return true;
      }),
  };
}
