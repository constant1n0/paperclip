/** Deployment policy for this fork only. */
export function isPiFallbackAllowed(
  primaryProvider: string | null,
  primaryModelId: string | null,
  fallbackModel: string,
): boolean {
  if (!primaryProvider || !primaryModelId) return false;
  if (primaryProvider === "qwen-token-plan-individual") {
    return fallbackModel === "nan/glm5.3-flash"
      || (fallbackModel === "nan/deepseek-v4-flash" && !primaryModelId.toLowerCase().includes("deepseek"));
  }
  // NAN primaries may fall back only to DeepSeek V4.1 Flash on the direct DeepSeek API key.
  if (primaryProvider === "nan") return fallbackModel === "deepseek/deepseek-flash";
  return false;
}
