/** Optional fields for the direct Pi CLI adapter, not the native ACPX runner. */
export const piLocalFallbackConfigFields = {
  fallbackModel: { type: "string", label: "Fallback model", placeholder: "provider/model" },
  fallbackThinking: {
    type: "enum",
    label: "Fallback thinking",
    values: ["off", "minimal", "low", "medium", "high", "xhigh"],
  },
} as const;
