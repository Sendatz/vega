import assert from "node:assert/strict";
import test from "node:test";
import { streamProvider } from "./provider-stream.mjs";

const fixtures = {
  openai: [
    { type: "response.reasoning_text.delta", delta: "hidden" },
    { type: "response.output_text.delta", delta: "日本語" },
    { type: "response.completed", response: { status: "completed" } },
  ],
  claude: [
    { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hidden" } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "日本語" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
    { type: "message_stop" },
  ],
  gemini: [
    { candidates: [{ content: { parts: [{ thought: true, text: "hidden" }, { text: "日本語" }] } }] },
    { candidates: [{ finishReason: "STOP" }] },
  ],
  ollama: [
    { choices: [{ delta: { reasoning: "hidden", content: "日本語" }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    "[DONE]",
  ],
};

function response(events) {
  const bytes = new TextEncoder().encode(events.map((event) => "data: " +
    (typeof event === "string" ? event : JSON.stringify(event, null, 2).replaceAll("\n", "\r\ndata: ")) + "\r\n\r\n").join(""));
  return new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

for (const [provider, events] of Object.entries(fixtures)) {
  test(provider + " streams text from fragmented SSE and requires completion", async () => {
    const output = [];
    await streamProvider(provider, response(events), (text) => output.push(text));
    assert.deepEqual(output, ["日本語"]);
    await assert.rejects(streamProvider(provider, response(events.slice(0, -1)), () => {}));
    await assert.rejects(streamProvider(provider, response([events[0], { type: "error" }]), () => {}));
  });
}
