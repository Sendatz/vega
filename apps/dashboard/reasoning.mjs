const models = {
  openai: {
    "gpt-5.4": ["none", "low", "medium", "high", "xhigh"],
    "gpt-5.4-mini": ["none", "low", "medium", "high", "xhigh"],
    "gpt-5.4-nano": ["none", "low", "medium", "high", "xhigh"],
  },
  claude: Object.fromEntries(
    ["claude-haiku-5-5", "claude-sonnet-5-5"].map((model) => [
      model,
      ["low", "medium", "high", "xhigh", "max"],
    ]),
  ),
  gemini: {
    "gemini-3.1-flash-lite": ["minimal", "low", "medium", "high"],
    "gemini-3.8-flash": ["low", "medium", "high"],
    "gemini-4-carbon": ["low", "medium", "high"],
    "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
    "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  },
  ollama: { "gpt-oss": ["low", "medium", "high"] },
};

export function reasoningOptions(provider, model) {
  if (!Object.hasOwn(models, provider) || typeof model !== "string") return [];
  const known = models[provider];
  if (Object.hasOwn(known, model)) return known[model];
  if (provider === "openai" && /^gpt-5\.4(?:-mini|-nano)?-\d{4}-\d{2}-\d{2}$/.test(model))
    return models.openai[model.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  if (provider === "ollama" && /^gpt-oss(?::(?:20b|120b))?$/.test(model))
    return models.ollama["gpt-oss"];
  return [];
}

export function validEffort(provider, model, effort) {
  return effort === "default" || reasoningOptions(provider, model).includes(effort);
}

export function effortPayload(provider, model, effort) {
  if (effort === "default" || !reasoningOptions(provider, model).includes(effort))
    return {};
  if (provider === "openai") return { reasoning: { effort } };
  if (provider === "claude")
    return { output_config: { effort }, thinking: { type: "adaptive" } };
  if (provider === "gemini")
    return { generationConfig: { thinkingConfig: { thinkingLevel: effort.toUpperCase() } } };
  if (provider === "ollama") return { reasoning_effort: effort };
  return {};
}
