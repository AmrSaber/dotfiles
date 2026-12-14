export interface ModelRef {
  providerID: string;
  id: string;
}

const DEFAULT_MODEL: ModelRef = { providerID: "amazon-bedrock", id: "global.anthropic.claude-haiku-5-5" };

// OC_FAST_MODEL accepts "providerID/modelID" or a bare model ID, which means Amazon Bedrock.
// Only the first slash splits, because some model IDs contain slashes themselves.
export function resolveFastModel(value = process.env.OC_FAST_MODEL): ModelRef {
  const text = value?.trim();
  if (!text) return DEFAULT_MODEL;
  const slash = text.indexOf("/");
  if (slash <= 0 || slash === text.length - 1) return { providerID: DEFAULT_MODEL.providerID, id: text };
  return { providerID: text.slice(0, slash), id: text.slice(slash + 1) };
}
