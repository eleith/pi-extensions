// Keep the transcript identifier stable so existing context-window branch choices still replay.
export const CONTEXT_ENTRY = "eleith-context";
export const CONTEXT_EXPANSION_ENTRY = "eleith-context-expansion";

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
    const preference = readPreferenceEntry(entry);
    if (preference) preferences.set(`${preference.provider}/${preference.modelId}`, preference);
  }
  return preferences;
}

/** Evidence for restoring the baseline, never a preference to replay from another branch. */
export function hasRecordedExpansion(
  entries: readonly Entry[],
  model: { provider: string; id: string; contextWindow: number },
): boolean {
  return entries.some((entry) => {
    if (entry.type !== "custom" || entry.customType !== CONTEXT_EXPANSION_ENTRY) return false;
    if (typeof entry.data !== "object" || entry.data === null) return false;
    const { provider, modelId, contextWindow } = entry.data as Record<string, unknown>;
    return (
      provider === model.provider && modelId === model.id && contextWindow === model.contextWindow
    );
  });
}

function readPreferenceEntry(entry: Entry): ContextPreference | undefined {
  return entry.type === "custom" && entry.customType === CONTEXT_ENTRY
    ? parsePreference(entry.data)
    : undefined;
}
