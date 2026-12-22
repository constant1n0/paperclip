/** Deployment policy for this fork only. */
export function isPiFallbackAllowed(
  primaryProvider: string | null,
  primaryModelId: string | null,
  fallbackModel: string,
): boolean {
  if (primaryProvider !== "qwen-token-plan-individual" || !primaryModelId) return false;
  return fallbackModel === "nan/glm5.3-flash"
    || (fallbackModel === "nan/deepseek-v4-flash" && !primaryModelId.toLowerCase().includes("deepseek"));
}
