import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { codexContextCeiling } from "./capabilities.ts";
import { CodexAccountError, fetchCodexModelCatalog, type CodexAccountRegistry } from "./client.ts";
import { contextProfile, modelKey } from "./profiles.ts";
import { isDirectCodexSelection } from "./request-scope.ts";
import {
  CONTEXT_ENTRY,
  CONTEXT_EXPANSION_ENTRY,
  hasRecordedExpansion,
  readPreferences,
  type ContextPreference,
} from "./state.ts";
import type { ContextStatus } from "./status.ts";

export type ContextAPI = Pick<
  ExtensionAPI,
  "setModel" | "getThinkingLevel" | "setThinkingLevel" | "appendEntry"
>;
export type ContextHost = Pick<
  ExtensionContext,
  "model" | "hasUI" | "isIdle" | "getContextUsage"
> & {
  readonly modelRegistry: CodexAccountRegistry &
    Pick<
      ExtensionContext["modelRegistry"],
      "find" | "getRegisteredProviderConfig" | "getRegisteredNativeProvider"
    >;
  readonly ui: Pick<ExtensionContext["ui"], "notify" | "confirm">;
  readonly sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getBranch" | "getEntries" | "getSessionId" | "getLeafId"
  >;
};

interface ContextOperation {
  readonly abortController: AbortController;
  readonly phase: "lookup" | "change";
}

interface Ceiling {
  readonly value: number;
  readonly source: "bundled" | "saved" | "discovered";
}

interface WindowChange {
  readonly mode: "extended" | "standard";
  readonly origin: "command" | "replay";
  readonly ceiling?: Ceiling;
}

interface LookupSnapshot {
  readonly model: Model<Api>;
  readonly standardWindow: number;
  readonly sessionId: string;
  readonly leafId: string | null;
}

function matches(current: Model<Api> | undefined, expected: Model<Api>): boolean {
  return (
    !!current &&
    current.provider === expected.provider &&
    current.id === expected.id &&
    current.api === expected.api &&
    current.baseUrl === expected.baseUrl &&
    current.contextWindow === expected.contextWindow &&
    current.maxTokens === expected.maxTokens
  );
}

function baseline(ctx: ContextHost, model: Model<Api>): number | undefined {
  const catalog = ctx.modelRegistry.find(model.provider, model.id);
  return catalog &&
    catalog.provider === model.provider &&
    catalog.id === model.id &&
    catalog.api === model.api &&
    catalog.baseUrl === model.baseUrl &&
    Number.isFinite(catalog.contextWindow) &&
    catalog.contextWindow > 0
    ? catalog.contextWindow
    : undefined;
}

function canRestoreFromHistory(
  ctx: ContextHost,
  model: Model<Api>,
  standardWindow: number,
): boolean {
  // Pi can retain an enlarged selection across tree navigation and reload. Only
  // a recorded expansion permits cleanup; a cached ceiling is not enough.
  return (
    model.contextWindow > standardWindow &&
    hasRecordedExpansion(ctx.sessionManager.getEntries(), model)
  );
}

function canUseLookupResult(ctx: ContextHost, snapshot: LookupSnapshot): boolean {
  return (
    matches(ctx.model, snapshot.model) &&
    ctx.isIdle() &&
    ctx.sessionManager.getSessionId() === snapshot.sessionId &&
    ctx.sessionManager.getLeafId() === snapshot.leafId &&
    baseline(ctx, snapshot.model) === snapshot.standardWindow &&
    isDirectCodexSelection(ctx)
  );
}

function tokens(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString("en-US")
    : "unknown";
}

export class ContextController {
  private preferences = new Map<string, ContextPreference>();
  private activeOperation: ContextOperation | undefined;
  private selecting = false;
  private replayPaused = false;
  private declinedReduction?: { model: Model<Api>; target: number };
  private revision = 0;
  private disposed = false;

  constructor(
    private readonly pi: ContextAPI,
    private readonly commandName: string,
    private readonly fetchCatalog: typeof fetchCodexModelCatalog = fetchCodexModelCatalog,
  ) {}

  async restore(ctx: ContextHost): Promise<void> {
    if (this.disposed) return;
    this.invalidate(ctx);
    this.preferences = readPreferences(ctx.sessionManager.getBranch());
    // session_tree can still hold Pi's branch-summary lock. Replay at the next idle prompt.
    await this.reconcile(ctx);
  }

  async modelSelected(ctx: ContextHost): Promise<void> {
    if (this.disposed) return;
    // Our same-ID metadata selection emits no model_select in Pi. Any observed
    // event during work is interference, even if its effective values match.
    this.invalidate(ctx);
    await this.reconcile(ctx);
  }

  async reconcile(ctx: ContextHost): Promise<void> {
    if (
      this.disposed ||
      this.replayPaused ||
      this.selecting ||
      this.activeOperation ||
      !ctx.isIdle()
    ) {
      return;
    }
    const model = ctx.model;
    if (!model) return;
    const ceiling = this.knownCeiling(ctx, model);
    const extended =
      ceiling !== undefined && this.preferences.get(modelKey(model))?.extended === true;
    await this.change(ctx, model, {
      mode: extended ? "extended" : "standard",
      origin: "replay",
      ceiling,
    });
  }

  async handle(args: string, ctx: ContextHost): Promise<void> {
    if (this.disposed) return;
    const action = args.trim().toLowerCase();
    if (action !== "on" && action !== "off" && action !== "toggle") {
      ctx.ui.notify(`Usage: /${this.commandName} context [on|off|toggle]`, "warning");
      return;
    }
    if (this.activeOperation || this.selecting || !ctx.isIdle()) {
      ctx.ui.notify("Wait for the current run or context change to finish.", "warning");
      return;
    }
    const model = ctx.model;
    const previous = model && this.preferences.get(modelKey(model));
    const extended = action === "on" || (action === "toggle" && previous?.extended !== true);
    const ceiling = model && this.knownCeiling(ctx, model);
    this.replayPaused = false;
    this.declinedReduction = undefined;
    if (model && extended && ceiling === undefined && isDirectCodexSelection(ctx)) {
      await this.discoverAndEnable(ctx, model);
    } else {
      await this.change(ctx, model, {
        mode: extended ? "extended" : "standard",
        origin: "command",
        ceiling,
      });
    }
  }

  shutdown(ctx?: ContextHost): void {
    if (this.disposed) return;
    this.invalidate(ctx);
    this.disposed = true;
    this.preferences.clear();
  }

  getStatus(ctx: ContextHost): ContextStatus | undefined {
    if (this.disposed) return undefined;
    const model = ctx.model;
    if (!model) return undefined;
    const ceiling = this.knownCeiling(ctx, model);
    const standardWindow = baseline(ctx, model);
    const extendedWindow =
      ceiling !== undefined && standardWindow !== undefined
        ? Math.max(standardWindow, ceiling.value)
        : undefined;
    const desiredExtended = this.preferences.get(modelKey(model))?.extended;
    return {
      model,
      usage: ctx.getContextUsage(),
      standardWindow,
      extendedWindow,
      desiredExtended,
      replayPaused:
        this.replayPaused ||
        this.wasReductionDeclined(model, desiredExtended ? extendedWindow : standardWindow),
      branch: ctx.sessionManager.getBranch(),
    };
  }

  private knownCeiling(ctx: ContextHost, model: Model<Api>): Ceiling | undefined {
    const bundled = contextProfile(model);
    if (bundled) return { value: bundled.extendedWindow, source: "bundled" };
    const saved = this.preferences.get(modelKey(model))?.catalogCeiling;
    return saved !== undefined && isDirectCodexSelection(ctx)
      ? { value: saved, source: "saved" }
      : undefined;
  }

  private async discoverAndEnable(ctx: ContextHost, current: Model<Api>): Promise<void> {
    const standardWindow = this.requireBaseline(ctx, current);
    if (standardWindow === undefined) return;
    const snapshot: LookupSnapshot = {
      model: { ...current },
      standardWindow,
      sessionId: ctx.sessionManager.getSessionId(),
      leafId: ctx.sessionManager.getLeafId(),
    };
    const revision = this.revision;
    const lookup: ContextOperation = { abortController: new AbortController(), phase: "lookup" };
    this.activeOperation = lookup;
    try {
      const result = await this.lookupCeiling(
        ctx.modelRegistry,
        snapshot.model.id,
        lookup.abortController.signal,
      );
      // A branch switch or shutdown can expire the command context while waiting.
      if (!this.live(revision) || lookup.abortController.signal.aborted) return;
      if (!canUseLookupResult(ctx, snapshot)) {
        ctx.ui.notify(
          `Context request discarded. Retry /${this.commandName} context on when idle on an official Codex model.`,
          "warning",
        );
        return;
      }
      if ("error" in result) {
        ctx.ui.notify(
          `Could not enable extended context: ${result.error} Preference unchanged.`,
          "warning",
        );
        return;
      }
      await this.change(ctx, snapshot.model, {
        mode: "extended",
        origin: "command",
        ceiling: { value: result.ceiling, source: "discovered" },
      });
    } finally {
      if (this.activeOperation === lookup) this.activeOperation = undefined;
    }
  }

  private async change(
    ctx: ContextHost,
    current: Model<Api> | undefined,
    { mode, origin, ceiling }: WindowChange,
  ): Promise<void> {
    const command = origin === "command";
    const extended = mode === "extended";
    const dynamic = ceiling?.source !== "bundled";
    if (!current || (!ceiling && (extended || !isDirectCodexSelection(ctx)))) {
      if (command) {
        const selected = current ? modelKey(current) : "the selected model";
        ctx.ui.notify(
          `No verified extended context limit for ${selected}. Only supported Codex models can be changed.`,
          "warning",
        );
      }
      return;
    }
    const standardWindow =
      command || ceiling ? this.requireBaseline(ctx, current) : baseline(ctx, current);
    if (standardWindow === undefined) return;
    const extendedWindow = Math.max(standardWindow, ceiling?.value ?? standardWindow);
    const target = extended ? extendedWindow : standardWindow;
    if (!command) {
      if (current.contextWindow === target) return;
      if (this.wasReductionDeclined(current, target)) return;
      if (!ceiling && !canRestoreFromHistory(ctx, current, standardWindow)) return;
    } else if (!ceiling && current.contextWindow === standardWindow) {
      const prefersExtendedContext = this.preferences.get(modelKey(current))?.extended === true;
      if (prefersExtendedContext) {
        try {
          this.remember(current, false);
        } catch {
          ctx.ui.notify(
            "Could not save the context preference. The selected window is unchanged.",
            "warning",
          );
          return;
        }
      }
      const baselineMessage = `Already using catalog context: ${tokens(standardWindow)} tokens.`;
      const message = prefersExtendedContext
        ? `Extended context turned off. ${baselineMessage}`
        : baselineMessage;
      ctx.ui.notify(message, "info");
      return;
    }

    const model = { ...current };
    const compatible = () =>
      !dynamic || (isDirectCodexSelection(ctx) && baseline(ctx, model) === standardWindow);
    const revision = this.revision;
    const operation: ContextOperation = { abortController: new AbortController(), phase: "change" };
    this.activeOperation = operation;
    try {
      if (target < model.contextWindow) {
        const answer = await this.confirmReduction(
          ctx,
          model,
          target,
          operation.abortController.signal,
        );
        if (!this.live(revision) || !compatible()) return;
        if (answer !== "confirmed") {
          if (answer === "declined") {
            if (extended) {
              this.declinedReduction = { model, target };
              ctx.ui.notify("Keeping the current context window.", "info");
            } else if (!command && !dynamic && model.contextWindow === extendedWindow) {
              this.remember(model, true);
              ctx.ui.notify("Keeping extended context on this branch.", "info");
            } else if (!command && dynamic) {
              this.declinedReduction = { model, target };
              ctx.ui.notify(
                `Keeping the current window. Use /${this.commandName} context on to save extended context on this branch.`,
                "info",
              );
            }
          }
          return;
        }
      }
      if (!this.live(revision) || !compatible()) return;
      if (!(await this.apply(ctx, model, target, compatible)) || !this.live(revision)) return;
      if (!compatible()) {
        this.uncertain(ctx);
        return;
      }
      if (dynamic && target > standardWindow && target !== model.contextWindow) {
        this.pi.appendEntry(CONTEXT_EXPANSION_ENTRY, {
          provider: model.provider,
          modelId: model.id,
          contextWindow: target,
        });
      }
      if (command) {
        this.remember(
          model,
          extended,
          ceiling?.source === "discovered" ? ceiling.value : undefined,
        );
        let message = `Context ${extended ? "extended" : "restored"}: ${tokens(target)} tokens.`;
        if (ceiling && standardWindow >= ceiling.value) {
          if (extended) {
            message = `Using catalog context: ${tokens(target)} tokens. No extension is needed.`;
          } else {
            message += " Already at the catalog baseline; no smaller default is known.";
          }
        } else if (extended) {
          message += " Larger requests can use more allowance; the server's limit still applies.";
        }
        ctx.ui.notify(message, "info");
      }
    } catch {
      if (this.live(revision)) this.uncertain(ctx);
    } finally {
      if (this.activeOperation === operation) this.activeOperation = undefined;
    }
  }

  private requireBaseline(ctx: ContextHost, model: Model<Api>): number | undefined {
    const standardWindow = baseline(ctx, model);
    if (standardWindow === undefined) {
      ctx.ui.notify(
        `Catalog baseline is unknown or incompatible. Reselect a catalog model and inspect /${this.commandName} before changing the window.`,
        "warning",
      );
    }
    return standardWindow;
  }

  private async lookupCeiling(
    registry: CodexAccountRegistry,
    modelId: string,
    signal: AbortSignal,
  ): Promise<{ ceiling: number } | { error: string }> {
    try {
      const catalog = await this.fetchCatalog(registry, signal);
      const ceiling = codexContextCeiling(catalog, modelId);
      return ceiling === undefined
        ? { error: "The Codex catalog did not advertise a valid ceiling for this model." }
        : { ceiling };
    } catch (error) {
      return {
        error:
          error instanceof CodexAccountError ? error.message : "The Codex catalog lookup failed.",
      };
    }
  }

  private wasReductionDeclined(model: Model<Api>, target: number | undefined): boolean {
    const decline = this.declinedReduction;
    return decline !== undefined && decline.target === target && matches(model, decline.model);
  }

  private remember(model: Model<Api>, extended: boolean, catalogCeiling?: number): void {
    const key = modelKey(model);
    const previous = this.preferences.get(key);
    if (
      previous?.extended === extended &&
      (catalogCeiling === undefined || previous.catalogCeiling === catalogCeiling)
    ) {
      return;
    }
    const preference: ContextPreference = {
      ...previous,
      ...(catalogCeiling === undefined ? {} : { catalogCeiling }),
      provider: model.provider,
      modelId: model.id,
      extended,
    };
    this.pi.appendEntry(CONTEXT_ENTRY, preference);
    this.preferences.set(key, preference);
  }

  private usageAllowsReduction(ctx: ContextHost, target: number): boolean {
    const usage = ctx.getContextUsage()?.tokens;
    if (typeof usage === "number" && Number.isFinite(usage) && usage > target) {
      ctx.ui.notify(
        `Current context (${tokens(usage)}) exceeds ${tokens(target)} tokens. Run /compact while the context is extended, then try again.`,
        "warning",
      );
      return false;
    }
    return true;
  }

  private async confirmReduction(
    ctx: ContextHost,
    model: Model<Api>,
    target: number,
    signal: AbortSignal,
  ): Promise<"confirmed" | "declined" | "blocked"> {
    if (!this.usageAllowsReduction(ctx, target)) return "blocked";
    if (!ctx.hasUI) {
      ctx.ui.notify("Reducing the context window requires interactive confirmation.", "warning");
      return "blocked";
    }
    const revision = this.revision;
    const sessionId = ctx.sessionManager.getSessionId();
    const leafId = ctx.sessionManager.getLeafId();
    const confirmed = await ctx.ui.confirm(
      "Reduce context window?",
      `Window: ${tokens(model.contextWindow)} → ${tokens(target)} tokens. Current usage: ${tokens(ctx.getContextUsage()?.tokens)}. ` +
        "Pi may compact older history on the next request, depending on your compaction settings.",
      { signal },
    );
    // Invalidation/shutdown can expire every getter, including ui. Check first.
    if (!this.live(revision) || signal.aborted) return "blocked";
    if (
      !matches(ctx.model, model) ||
      !ctx.isIdle() ||
      ctx.sessionManager.getSessionId() !== sessionId ||
      ctx.sessionManager.getLeafId() !== leafId
    ) {
      this.uncertain(ctx);
      return "blocked";
    }
    if (!this.usageAllowsReduction(ctx, target)) return "blocked";
    return confirmed ? "confirmed" : "declined";
  }

  private async apply(
    ctx: ContextHost,
    model: Model<Api>,
    target: number,
    compatible: () => boolean,
  ): Promise<boolean> {
    if (!matches(ctx.model, model) || !ctx.isIdle()) {
      this.uncertain(ctx);
      return false;
    }
    if (model.contextWindow === target) return true;
    const copy: Model<Api> = { ...model, contextWindow: target };
    const revision = this.revision;
    const sessionId = ctx.sessionManager.getSessionId();
    const leafId = ctx.sessionManager.getLeafId();
    const thinking = this.pi.getThinkingLevel();
    this.selecting = true;
    try {
      const accepted = await this.pi.setModel(copy);
      if (!this.live(revision)) return false;
      if (
        ctx.sessionManager.getSessionId() !== sessionId ||
        !this.branchCompatible(ctx, leafId, model) ||
        !ctx.isIdle() ||
        !matches(ctx.model, accepted ? { ...model, contextWindow: target } : model) ||
        !compatible()
      ) {
        this.uncertain(ctx);
        return false;
      }
      if (!accepted) {
        this.replayPaused = true;
        ctx.ui.notify(
          `Could not change context: provider authentication is unavailable. Automatic replay is paused; explicitly use /${this.commandName} context on or /${this.commandName} context off after checking authentication.`,
          "warning",
        );
        return false;
      }
      // setModel reapplies thinking defaults. Preserve only verified, uncontested success.
      this.pi.setThinkingLevel(thinking);
      return true;
    } finally {
      this.selecting = false;
    }
  }

  private branchCompatible(
    ctx: ContextHost,
    previousLeaf: string | null,
    model: Model<Api>,
  ): boolean {
    if (ctx.sessionManager.getLeafId() === previousLeaf) return true;
    const branch = ctx.sessionManager.getBranch();
    const index =
      previousLeaf === null ? -1 : branch.findIndex((entry) => entry.id === previousLeaf);
    if (previousLeaf !== null && index === -1) return false;
    const additions = branch.slice(index + 1);
    // Conservative interference evidence, NOT a receipt: matching SDK descendants
    // are expected, but don't identify the writer. Equivalent races are invisible.
    return (
      additions.length > 0 &&
      additions.every(
        (entry) =>
          entry.type === "thinking_level_change" ||
          (entry.type === "model_change" &&
            entry.provider === model.provider &&
            entry.modelId === model.id),
      )
    );
  }

  private live(revision: number): boolean {
    return !this.disposed && revision === this.revision;
  }

  private uncertain(ctx: ContextHost): void {
    this.replayPaused = true;
    ctx.ui.notify(
      `Context change interrupted or uncertain. In-flight selection cannot be cancelled and may replace your intended model. Inspect /${this.commandName}, reselect the intended model if needed, then explicitly use /${this.commandName} context on or /${this.commandName} context off. Automatic replay is paused.`,
      "warning",
    );
  }

  private invalidate(ctx?: ContextHost): void {
    // A lookup can be cancelled without leaving model selection uncertain.
    if (this.activeOperation?.phase === "change" || this.selecting) {
      if (ctx) this.uncertain(ctx);
      else this.replayPaused = true;
    }
    this.revision++;
    this.declinedReduction = undefined;
    this.activeOperation?.abortController.abort();
    this.activeOperation = undefined;
  }
}
