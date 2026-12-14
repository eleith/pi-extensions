import { rmSync } from "node:fs";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import {
  InMemoryModelsStore,
  type CredentialStore,
  type OAuthCredential,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import codex from "./index.ts";
import { CONTEXT_ENTRY } from "./state.ts";

const directory = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = mkdtempSync(join(tmpdir(), "codex-context-discovery-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  vi.stubEnv("PI_OFFLINE", "1");
  return directory;
});

afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("discovers a context ceiling once and reuses it offline after reload and off/on", async () => {
  const modelId = "future-codex-sdk-model";
  const baseline = 272_000;
  const catalogDefault = 500_000;
  const ceiling = 640_000;
  const accountId = "context-discovery-sdk";
  const payload = { "https://api.openai.com/auth": { chatgpt_account_id: accountId } };
  const credential: OAuthCredential = {
    type: "oauth",
    access: `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fake-signature`,
    refresh: "must-not-refresh",
    expires: Date.now() + 3_600_000,
  };
  const request = vi.fn<typeof fetch>(async () => {
    throw new Error("Unexpected network request");
  });
  vi.stubGlobal("fetch", request);
  const credentials: CredentialStore = {
    read: async (id) => (id === "openai-codex" ? credential : undefined),
    list: async () => [{ providerId: "openai-codex", type: "oauth" }],
    modify: async () => {
      throw new Error("Credential writes forbidden");
    },
    delete: async () => {
      throw new Error("Credential deletion forbidden");
    },
  };
  const modelsStore = new InMemoryModelsStore();
  const runtime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    modelsStore,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const template = runtime.getModel("openai-codex", "gpt-6-sol");
  if (!template) throw new Error("Built-in Codex model missing");
  // An unfamiliar ID discovered by Pi's registry, not an extension provider override.
  await modelsStore.write("openai-codex", {
    models: [{ ...template, id: modelId, name: modelId, contextWindow: baseline }],
    lastModified: Number.MAX_SAFE_INTEGER,
  });
  const refresh = await runtime.refresh({ providers: ["openai-codex"], allowNetwork: false });
  expect(refresh.errors.size).toBe(0);
  const model = runtime.getModel("openai-codex", modelId);
  if (!model) throw new Error("Catalog overlay model missing");
  const resolveAuth = vi.spyOn(runtime, "getAuth");
  const modelTurns = vi.spyOn(runtime, "streamSimple").mockImplementation(() => {
    throw new Error("Provider turns forbidden in context discovery tests");
  });
  const settingsManager = SettingsManager.inMemory({
    packages: [],
    enableInstallTelemetry: false,
    enableAnalytics: false,
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: "off",
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [codex],
  });
  await resourceLoader.reload();
  const manager = SessionManager.inMemory(directory);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    resourceLoader,
    settingsManager,
    modelRuntime: runtime,
    model,
    thinkingLevel: "high",
    sessionManager: manager,
    noTools: "all",
  });
  const confirm = vi.fn(async () => true);
  const errors: unknown[] = [];
  try {
    await session.bindExtensions({
      mode: "rpc",
      uiContext: { notify: vi.fn(), confirm } as unknown as ExtensionUIContext,
      onError: (error) => errors.push(error),
    });
    await session.prompt("/eleith:codex context");
    expect(request).not.toHaveBeenCalled();

    request.mockResolvedValueOnce(
      Response.json({
        models: [{ slug: modelId, context_window: catalogDefault, max_context_window: ceiling }],
      }),
    );
    await session.prompt("/eleith:codex context on");
    expect(request).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[0];
    const endpoint = new URL(String(url));
    expect(endpoint.origin + endpoint.pathname).toBe(
      "https://chatgpt.com/backend-api/codex/models",
    );
    expect(endpoint.searchParams.has("client_version")).toBe(true);
    const headers = new Headers(options?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${credential.access}`);
    expect(headers.get("chatgpt-account-id")).toBe(accountId);
    expect(session.model?.contextWindow).toBe(ceiling);
    expect(resolveAuth).toHaveBeenCalledExactlyOnceWith("openai-codex");

    // Reload from Pi's baseline so the new extension controller must replay the saved value.
    await session.setModel(model);
    expect(session.model?.contextWindow).toBe(baseline);
    resolveAuth.mockClear();
    await session.reload();
    expect(session.model?.contextWindow).toBe(ceiling);
    await session.prompt("/eleith:codex context off");
    expect(session.model?.contextWindow).toBe(baseline);
    await session.prompt("/eleith:codex context on");
    expect(session.model?.contextWindow).toBe(ceiling);
    expect(session.model?.maxTokens).toBe(model.maxTokens);
    expect(runtime.getModel("openai-codex", modelId)?.contextWindow).toBe(baseline);
    expect(confirm).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(resolveAuth).not.toHaveBeenCalled();
    expect(modelTurns).not.toHaveBeenCalled();
    const entries = manager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "custom" && entry.customType === CONTEXT_ENTRY ? [entry.data] : [],
      );
    const saved = { provider: "openai-codex", modelId, catalogCeiling: ceiling };
    expect(entries).toEqual([true, false, true].map((extended) => ({ ...saved, extended })));
    expect(errors).toEqual([]);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});
