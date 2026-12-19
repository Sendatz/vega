import { streamLines } from "./stream-lines.mjs";

async function* events(body, signal) {
  let data = [];
  let event = "";
  for await (const line of streamLines(body, undefined, signal)) {
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line !== "") continue;
    if (event === "error") throw new Error("Provider stream failed");
    if (data.length) {
      const value = data.join("\n");
      yield value === "[DONE]" ? value : JSON.parse(value);
    }
    data = [];
    event = "";
  }
  if (data.length) throw new Error("Incomplete provider event");
}

export async function streamProvider(provider, response, delta, signal) {
  if (!response.ok || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw new Error("Provider stream unavailable");
  }
  let stopped = false;
  for await (const event of events(response.body, signal)) {
    if (event === "[DONE]") {
      if (provider === "ollama" && stopped) return;
      throw new Error("Unexpected end marker");
    }
    if (event.error || ["error", "response.failed", "response.incomplete"].includes(event.type))
      throw new Error("Provider stream failed");
    if (provider === "openai") {
      if (event.type === "response.completed" && event.response?.status === "completed") return;
      if (event.type === "response.output_text.delta") await delta(event.delta);
    } else if (provider === "claude") {
      if (event.type === "message_stop" && stopped) return;
      if (event.type === "message_delta" && event.delta?.stop_reason != null) {
        if (event.delta.stop_reason !== "end_turn") throw new Error("Claude did not finish");
        stopped = true;
      }
      if (event.type === "content_block_start" && event.content_block?.type === "text" && event.content_block.text)
        await delta(event.content_block.text);
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta") await delta(event.delta.text);
    } else if (provider === "gemini") {
      if (event.promptFeedback?.blockReason) throw new Error("Gemini blocked the prompt");
      const candidate = event.candidates?.[0];
      if (candidate?.finishReason && candidate.finishReason !== "STOP") throw new Error("Gemini did not finish");
      for (const part of candidate?.content?.parts ?? []) {
        if (!part.thought && typeof part.text === "string") await delta(part.text);
      }
      if (candidate?.finishReason === "STOP") return;
    } else {
      const choice = event.choices?.[0];
      if (choice?.finish_reason != null) {
        if (choice.finish_reason !== "stop") throw new Error("Ollama did not finish");
        stopped = true;
      }
      if (typeof choice?.delta?.content === "string") await delta(choice.delta.content);
    }
  }
  throw new Error("Provider stream ended before completion");
}

export async function verifiedAnswer(run, key, delta) {
  let suffix = "";
  let size = 0;
  let hasText = false;
  const result = await run(async (text) => {
    if (typeof text !== "string") throw new Error("Invalid text delta");
    size += text.length;
    if (size > 64000) throw new Error("Task answer too large");
    const combined = suffix + text;
    if (key && combined.includes(key)) throw new Error("Invalid task answer");
    let held = Math.min(combined.length, Math.max(0, key.length - 1));
    while (held && !key.startsWith(combined.slice(-held))) held--;
    suffix = held ? combined.slice(-held) : "";
    const safe = combined.slice(0, combined.length - held);
    if (safe) {
      hasText ||= Boolean(safe.trim());
      await delta(safe);
    }
  });
  if (result === null) return null;
  if (!hasText && !suffix.trim()) throw new Error("Empty task answer");
  if (suffix) await delta(suffix);
}
