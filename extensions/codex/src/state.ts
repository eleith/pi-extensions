// Keep the transcript identifier stable so existing context-window branch choices still replay.
export const CONTEXT_ENTRY = "eleith-context";

export interface ContextPreference {
  readonly provider: string;
  readonly modelId: string;
  readonly extended: boolean;
  /** Last maximum verified in the Codex catalog, not Pi's active context window. */
  readonly catalogCeiling?: number;
}

interface Entry {
  readonly type: string;
  readonly customType?: string;
  readonly data?: unknown;
}

function parsePreference(value: unknown): ContextPreference | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  const { provider, modelId, extended, catalogCeiling } = fields;
  if (
    typeof provider !== "string" ||
    typeof modelId !== "string" ||
    typeof extended !== "boolean"
  ) {
    return undefined;
  }

  const preference = { provider, modelId, extended };
  return isPositiveSafeInteger(catalogCeiling) ? { ...preference, catalogCeiling } : preference;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// Read only the active branch: a choice on an abandoned branch is not this one's setting.
export function readPreferences(branch: readonly Entry[]): Map<string, ContextPreference> {
  const preferences = new Map<string, ContextPreference>();
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== CONTEXT_ENTRY) continue;
    const preference = parsePreference(entry.data);
    if (preference) preferences.set(`${preference.provider}/${preference.modelId}`, preference);
  }
  return preferences;
}
