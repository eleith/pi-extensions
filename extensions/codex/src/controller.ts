import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { contextProfile, modelKey } from "./profiles.ts";
import { CONTEXT_ENTRY, readPreferences, type ContextPreference } from "./state.ts";
import type { ContextStatus } from "./status.ts";

// Small public ports: no provider calls, catalog refresh, or settings-file reads.
export type ContextAPI = Pick<
  ExtensionAPI,
  "setModel" | "getThinkingLevel" | "setThinkingLevel" | "appendEntry"
>;
export type ContextHost = Pick<
  ExtensionContext,
  "model" | "hasUI" | "isIdle" | "getContextUsage"
> & {
  readonly modelRegistry: Pick<ExtensionContext["modelRegistry"], "find">;
  readonly ui: Pick<ExtensionContext["ui"], "notify" | "confirm">;
  readonly sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getBranch" | "getSessionId" | "getLeafId"
  >;
};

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

function tokens(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString("en-US")
    : "unknown";
}

export class ContextController {
  private preferences = new Map<string, ContextPreference>();
  private changing: AbortController | undefined;
  private selecting = false;
  private replayPaused = false;
  private declinedExtendedReduction?: { model: Model<Api>; target: number };
  private revision = 0;
  private disposed = false;

  constructor(
    private readonly pi: ContextAPI,
    private readonly commandName: string,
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
    if (this.disposed || this.replayPaused || this.selecting || this.changing || !ctx.isIdle())
      return;
    const model = ctx.model;
    if (!model || !contextProfile(model)) return;
    await this.change(ctx, this.preferences.get(modelKey(model))?.extended === true, false);
  }

  async handle(args: string, ctx: ContextHost): Promise<void> {
    if (this.disposed) return;
    const action = args.trim().toLowerCase();
    if (action !== "on" && action !== "off" && action !== "toggle") {
      ctx.ui.notify(`Usage: /${this.commandName} context [on|off|toggle]`, "warning");
      return;
    }
    if (this.changing || this.selecting || !ctx.isIdle()) {
      ctx.ui.notify("Wait for the current run or context change to finish.", "warning");
      return;
    }
    const model = ctx.model;
    const previous = model && this.preferences.get(modelKey(model));
    const extended = action === "on" || (action === "toggle" && previous?.extended !== true);
    this.replayPaused = false;
    this.declinedExtendedReduction = undefined;
    await this.change(ctx, extended, true);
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
    const profile = contextProfile(model);
    const standardWindow = baseline(ctx, model);
    let extendedWindow: number | undefined;
    if (profile && standardWindow !== undefined) {
      extendedWindow = Math.max(standardWindow, profile.extendedWindow);
    }
    const desiredExtended = this.preferences.get(modelKey(model))?.extended;
    return {
      model,
      usage: ctx.getContextUsage(),
      standardWindow,
      extendedWindow,
      desiredExtended,
      replayPaused:
        this.replayPaused ||
        (desiredExtended === true && this.wasExtendedReductionDeclined(model, extendedWindow)),
      branch: ctx.sessionManager.getBranch(),
    };
  }

  private async change(ctx: ContextHost, extended: boolean, command: boolean): Promise<void> {
    const current = ctx.model;
    const profile = contextProfile(current);
    if (!current || !profile) {
      if (command) {
        const selected = current ? modelKey(current) : "the selected model";
        ctx.ui.notify(
          `No verified extended context limit for ${selected}. Only supported Codex models can be changed.`,
          "warning",
        );
      }
      return;
    }
    const standardWindow = baseline(ctx, current);
    if (standardWindow === undefined) {
      ctx.ui.notify(
        `Catalog baseline is unknown or incompatible. Reselect a catalog model and inspect /${this.commandName} before changing the window.`,
        "warning",
      );
      return;
    }
    const target = extended ? Math.max(standardWindow, profile.extendedWindow) : standardWindow;
    if (!command) {
      if (current.contextWindow === target) return;
      if (extended && this.wasExtendedReductionDeclined(current, target)) return;
    }
    const model = { ...current };
    const revision = this.revision;
    const operation = new AbortController();
    this.changing = operation;
    try {
      if (target < model.contextWindow) {
        const answer = await this.confirmReduction(ctx, model, target, operation.signal);
        if (!this.live(revision)) return;
        if (answer !== "confirmed") {
          if (answer === "declined") {
            if (extended) {
              this.declinedExtendedReduction = { model, target };
              ctx.ui.notify("Keeping the current context window.", "info");
            } else if (
              !command &&
              model.contextWindow === Math.max(standardWindow, profile.extendedWindow)
            ) {
              this.remember(model, true);
              ctx.ui.notify("Keeping extended context on this branch.", "info");
            }
          }
          return;
        }
      }
      if (!this.live(revision) || !(await this.apply(ctx, model, target))) return;
      if (!this.live(revision)) return;
      if (command) {
        this.remember(model, extended);
        let message = `Context ${extended ? "extended" : "restored"}: ${tokens(target)} tokens.`;
        if (standardWindow >= profile.extendedWindow) {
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
      if (this.changing === operation) this.changing = undefined;
    }
  }

  private wasExtendedReductionDeclined(model: Model<Api>, target: number | undefined): boolean {
    const decline = this.declinedExtendedReduction;
    return decline !== undefined && decline.target === target && matches(model, decline.model);
  }

  private remember(model: Model<Api>, extended: boolean): void {
    const key = modelKey(model);
    const previous = this.preferences.get(key);
    if (previous?.extended === extended) return;
    const preference: ContextPreference = {
      ...previous,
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

  private async apply(ctx: ContextHost, model: Model<Api>, target: number): Promise<boolean> {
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
        !matches(ctx.model, accepted ? { ...model, contextWindow: target } : model)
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
    if (this.changing || this.selecting) {
      if (ctx) this.uncertain(ctx);
      else this.replayPaused = true;
    }
    this.revision++;
    this.declinedExtendedReduction = undefined;
    this.changing?.abort();
    this.changing = undefined;
  }
}
