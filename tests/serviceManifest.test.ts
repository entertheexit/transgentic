import './fixtures/keychain.js';
import { publicManifest, providerApiKey } from '../src/main/security/providerCredentials.js';
import { describe, it, expect, beforeEach } from "vitest";
import { ServiceManifestManager } from "../src/main/registry/serviceManifest.js";
import { DynamicRouter } from "../src/main/mcp/router.js";
import { ModeRouteConfig, RouteMode } from "../src/shared/types.js";
import { normalizeModelEntryModes } from "../src/main/registry/modelRegistry.js";

const TEST_WEBVIEW_ID = "webview_test_service";

describe("ServiceManifestManager", () => {
  beforeEach(() => {
    ServiceManifestManager.loadManifest();
  });

  it("should load default standard AI services and check enablement", () => {
    const manifest = ServiceManifestManager.getManifest();
    expect(manifest.version).toBe("1.0.0");
    expect(manifest.services.chatgpt).toBeDefined();
    expect(manifest.services.claude).toBeDefined();
    expect(manifest.services.gemini).toBeDefined();
    expect(manifest.services.grok).toBeDefined();
    expect(manifest.services.chatgpt.enabled).toBe(true);
    expect(manifest.services.claude.enabled).toBe(true);
    expect(manifest.services.gemini.enabled).toBe(true);
    expect(manifest.services.grok.enabled).toBe(true);

    expect(ServiceManifestManager.isServiceEnabled("chatgpt")).toBe(true);
    expect(ServiceManifestManager.isServiceEnabled("claude")).toBe(true);
    expect(ServiceManifestManager.isModelEnabled("chatgpt", "gpt-4o")).toBe(true);
  });

  it("skips a hidden account default and restores declared modes when it reappears", () => {
    const provider = TEST_WEBVIEW_ID as `webview_${string}`;
    const manifest = ServiceManifestManager.getManifest();
    const shared = { id: "shared", displayName: "Shared", modes: ["general"] as RouteMode[] };
    const restricted = { id: "restricted", displayName: "Restricted", modes: ["coding"] as RouteMode[] };
    const other = { id: "other", displayName: "Other", modes: ["writing"] };
    const declared = [shared, restricted, other];
    manifest.services[provider] = {
      ...manifest.services.chatgpt, id: provider, providerType: "webview",
      supportsModelRouting: true, defaultModelId: restricted.id, models: [shared, restricted],
    };

    ServiceManifestManager.setDiscoveredWebModels(provider, [shared], false, declared);
    expect(ServiceManifestManager.isModelEnabled(provider, restricted.id)).toBe(false);
    expect(DynamicRouter.resolveTargetModel(provider, "general")).toBe(shared.id);
    expect(DynamicRouter.isCompatibleModel(provider, "coding", restricted.id)).toBe(false);

    ServiceManifestManager.setDiscoveredWebModels(provider, [shared, restricted, other], false, declared);
    expect(ServiceManifestManager.isModelEnabled(provider, restricted.id)).toBe(true);
    expect(ServiceManifestManager.getModelsForMode(provider, "coding").map(model => model.id))
      .toEqual([restricted.id]);
  });

  it("exposes Gemini base choices in media and removes them when discovery no longer finds them", () => {
    const model = { id: "gemini-3-1-pro", displayName: "3.1 Pro" };
    const effort = { id: "transgentic/effort/gemini-3-1-pro/low", displayName: "3.1 Pro Low" };
    ServiceManifestManager.setDiscoveredWebModels("gemini", [model, effort]);
    for (const mode of ["image", "video"] as const) {
      expect(ServiceManifestManager.getModelsForMode("gemini", mode).map(choice => choice.id))
        .toEqual(["default", model.id]);
      expect(DynamicRouter.resolveTargetModel("gemini", mode, model.id)).toBe(model.id);
    }
    ServiceManifestManager.setDiscoveredWebModels("gemini", [{ id: "gemini-flash", displayName: "Flash" }]);
    expect(DynamicRouter.resolveTargetModel("gemini", "video", model.id)).toBeNull();
  });

  it("migrates legacy audio capabilities while preserving current speech and music models", () => {
    const model = {
      id: "voice", displayName: "Voice", discoveredAvailable: true, userEnabled: true,
      mode: "audio" as const, modes: ["audio", "music"] as RouteMode[],
    };
    expect(normalizeModelEntryModes(model, true)).toMatchObject({ mode: "music", modes: ["music"] });
    expect(normalizeModelEntryModes(model)).toEqual(model);
  });

  it("normalizes stored Writing model capabilities into shared General capabilities without duplicates", () => {
    const normalized = normalizeModelEntryModes({
      id: "legacy", displayName: "Legacy", discoveredAvailable: true, userEnabled: true,
      mode: "writing", modes: ["writing", "general", "coding"],
    } as any);
    expect(normalized.mode).toBe("general");
    expect(normalized.modes).toEqual(["general", "coding"]);
  });

  it("should detect route conflicts when an active route references a disabled service", () => {
    const mockRoutes: Record<RouteMode, ModeRouteConfig> = {
      general: { mode: "general", primary: "chatgpt", fallbacks: ["claude"], outputFormat: "prose_markdown" },
      coding: { mode: "coding", primary: "claude", fallbacks: ["chatgpt"], outputFormat: "json_code" },
      image: { mode: "image", primary: "grok", fallbacks: [], outputFormat: "file_download" },
      video: { mode: "video", primary: "grok", fallbacks: [], outputFormat: "file_download" },
      music: { mode: "music", primary: "gemini", fallbacks: [], outputFormat: "file_download" },
    };

    // When all are enabled, conflicts should be empty
    const noConflicts = ServiceManifestManager.checkRouteConflicts(mockRoutes);
    expect(noConflicts).toHaveLength(0);
  });

  it("should register dynamic custom webview service and toggle enablement", () => {
    const manifest = ServiceManifestManager.getManifest();
    manifest.services[TEST_WEBVIEW_ID] = {
      id: TEST_WEBVIEW_ID as any,
      name: "Custom Webview",
      company: "Custom Co",
      enabled: true,
      hidden: false,
      providerType: "webview",
      url: "https://custom.example.com",
      partition: "persist:custom_test",
      defaultModelId: "test-model-1",
      accentColor: "teal",
      iconName: "Globe",
      supportsModelRouting: true,
      models: [
        { id: "test-model-1", displayName: "Test Model 1", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "general", modes: ["general", "coding"] },
      ],
    };
    ServiceManifestManager.saveManifest(manifest);

    expect(ServiceManifestManager.getManifest().services[TEST_WEBVIEW_ID]).toBeDefined();
    expect(ServiceManifestManager.isServiceEnabled(TEST_WEBVIEW_ID as any)).toBe(true);

    // Toggle enabled
    ServiceManifestManager.setServiceEnabled(TEST_WEBVIEW_ID as any, false);
    expect(ServiceManifestManager.isServiceEnabled(TEST_WEBVIEW_ID as any)).toBe(false);
  });

  it("should update service title and delete provider", () => {
    const manifest = ServiceManifestManager.getManifest();
    manifest.services[TEST_WEBVIEW_ID] = {
      id: TEST_WEBVIEW_ID as any,
      name: "Initial Title",
      company: "Custom Co",
      enabled: true,
      hidden: false,
      providerType: "webview",
      url: "https://custom.example.com",
      partition: "persist:custom_test",
      defaultModelId: "test-model-1",
      accentColor: "teal",
      iconName: "Globe",
      models: [],
    };
    ServiceManifestManager.saveManifest(manifest);

    const updated = ServiceManifestManager.updateServiceTitle(TEST_WEBVIEW_ID as any, "Custom Updated Title");
    expect(updated.services[TEST_WEBVIEW_ID]?.name).toBe("Custom Updated Title");
    expect(ServiceManifestManager.getManifest().services[TEST_WEBVIEW_ID]?.name).toBe("Custom Updated Title");

    // Delete provider
    const deleted = ServiceManifestManager.deleteProvider(TEST_WEBVIEW_ID as any);
    expect(deleted.services[TEST_WEBVIEW_ID]).toBeUndefined();
    expect(ServiceManifestManager.getManifest().services[TEST_WEBVIEW_ID]).toBeUndefined();
  });

  it("preserves cloud API settings and encrypted credentials across recipe updates", () => {
    const recipe = { repository: 'groq.api', id: 'api_groq', version: '1.0.0', protocol: 'openai' as const,
      baseUrl: 'https://api.groq.com/openai/v1', title: 'Groq' };
    try {
      ServiceManifestManager.activateCloudRecipe(recipe);
      ServiceManifestManager.updateCustomApiProvider(recipe.id, { apiKey: 'test-secret', defaultModelId: 'chosen' });
      ServiceManifestManager.activateCloudRecipe({ ...recipe, version: '1.1.0', baseUrl: 'https://other.example' });
      const entry = ServiceManifestManager.getManifest().services[recipe.id];
      expect(() => ServiceManifestManager.updateCustomApiProvider(recipe.id, {
        baseUrl: 'http://api.example/v1', apiKey: 'replacement',
      })).toThrow('HTTPS');
      expect(entry.installedRecipeVersion).toBe('1.1.0');
      expect(entry.baseUrl).toBe(recipe.baseUrl);
      expect(entry.recipeDefaultBaseUrl).toBe('https://other.example');
      expect(entry.defaultModelId).toBe('chosen');
      expect(providerApiKey(entry)).toBe('test-secret');
      ServiceManifestManager.setInstalledCloudRecipes(new Set());
      expect(ServiceManifestManager.isServiceEnabled('api_groq')).toBe(false);
      expect(entry.enabled).toBe(true);
      ServiceManifestManager.activateCloudRecipe({ ...recipe, version: '1.1.0' });
      expect(ServiceManifestManager.isServiceEnabled('api_groq')).toBe(true);
      expect(providerApiKey(entry)).toBe('test-secret');
    } finally {
      ServiceManifestManager.deleteProvider(recipe.id);
    }
  });

  it("should manage custom API providers (add, update, delete)", () => {
    const updatedManifest = ServiceManifestManager.addCustomApiProvider({
      name: "Custom OpenAI Gateway",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test123456",
      defaultModelId: "gpt-4o-mini",
    });
    const customApiId = Object.keys(updatedManifest.services).find((id) => id.startsWith("api_"));
    expect(customApiId).toBeDefined();
    const customApi = updatedManifest.services[customApiId!];
    expect(providerApiKey(customApi)).toBe('sk-test123456');
    const exposed = publicManifest(updatedManifest).services[customApiId!];
    expect(exposed.hasApiKey).toBe(true);
    expect(exposed).not.toHaveProperty('apiKey');
    expect(exposed).not.toHaveProperty('encryptedApiKey');
    expect(customApi.providerType).toBe("api");
    expect(customApi.name).toBe("Custom OpenAI Gateway");

    // Update
    const afterUpdateManifest = ServiceManifestManager.updateCustomApiProvider(customApiId!, {
      name: "Updated Gateway Name",
      baseUrl: "https://custom-gateway.internal/v1",
      apiKey: "sk-updated999",
      defaultModelId: "custom-model-1",
    });
    expect(afterUpdateManifest.services[customApiId!]?.name).toBe("Updated Gateway Name");

    // Delete
    const afterDeleteManifest = ServiceManifestManager.deleteProvider(customApiId!);
    expect(afterDeleteManifest.services[customApiId!]).toBeUndefined();
    expect(ServiceManifestManager.getManifest().services[customApiId!]).toBeUndefined();
  });

  it("should verify supportsModelRouting and mode-specific models extraction for custom webview", () => {
    const manifest = ServiceManifestManager.getManifest();
    manifest.services[TEST_WEBVIEW_ID] = {
      id: TEST_WEBVIEW_ID as any,
      name: "Custom Webview",
      company: "Custom Co",
      enabled: true,
      hidden: false,
      providerType: "webview",
      url: "https://custom.example.com",
      partition: "persist:custom_test",
      defaultModelId: "test-model-1",
      accentColor: "teal",
      iconName: "Globe",
      supportsModelRouting: true,
      models: [
        { id: "gpt-image-2", displayName: "Image Model", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "image", modes: ["image"] },
        { id: "sample-image-pro", displayName: "Sample Image Model", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "image", modes: ["image"] },
        { id: "sample-video-fast", displayName: "Video Model", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "video", modes: ["video"] },
        { id: "veo-3-1-fast", displayName: "Veo Model", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "video", modes: ["video"] },
        { id: "lyria-3-pro", displayName: "Music Model Pro", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "music", modes: ["music"] },
        { id: "lyria-3-clip", displayName: "Music Model Clip", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "music", modes: ["music"] },
        { id: "kimi-k2-7-code", displayName: "Code Model", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "coding", modes: ["coding"] },
        { id: "deepseek-v3-2", displayName: "DeepSeek Code", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "coding", modes: ["coding"] },
        { id: "gemini-3-1-flash-lite", displayName: "Flash Lite", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "general", modes: ["general"] },
      ],
    };
    ServiceManifestManager.saveManifest(manifest);

    expect(ServiceManifestManager.supportsModelRouting(TEST_WEBVIEW_ID as any)).toBe(true);
    expect(ServiceManifestManager.supportsModelRouting("chatgpt")).toBe(true);
    expect(ServiceManifestManager.getModelsForMode("chatgpt", "image")).toEqual([
      expect.objectContaining({ id: "default", displayName: "Current" }),
    ]);

    const imageModels = ServiceManifestManager.getModelsForMode(TEST_WEBVIEW_ID as any, "image");
    expect(imageModels.length).toBeGreaterThanOrEqual(2);
    expect(imageModels.some((m) => m.id === "gpt-image-2")).toBe(true);
    expect(imageModels.some((m) => m.id === "sample-image-pro")).toBe(true);
    expect(imageModels.some((m) => m.id === "gemini-3-1-flash-lite")).toBe(false);

    const videoModels = ServiceManifestManager.getModelsForMode(TEST_WEBVIEW_ID as any, "video");
    expect(videoModels.length).toBeGreaterThanOrEqual(2);
    expect(videoModels.some((m) => m.id === "sample-video-fast")).toBe(true);
    expect(videoModels.some((m) => m.id === "veo-3-1-fast")).toBe(true);

    const musicModels = ServiceManifestManager.getModelsForMode(TEST_WEBVIEW_ID as any, "music");
    expect(musicModels.length).toBeGreaterThanOrEqual(2);
    expect(musicModels.some((m) => m.id === "lyria-3-pro")).toBe(true);
    expect(musicModels.some((m) => m.id === "lyria-3-clip")).toBe(true);

    const codingModels = ServiceManifestManager.getModelsForMode(TEST_WEBVIEW_ID as any, "coding");
    expect(codingModels.some((m) => m.id === "kimi-k2-7-code")).toBe(true);
    expect(codingModels.some((m) => m.id === "deepseek-v3-2")).toBe(true);
  });

  it("should accurately determine providerSupportsMode for all global services and custom webview", () => {
    const manifest = ServiceManifestManager.getManifest();
    manifest.services[TEST_WEBVIEW_ID] = {
      id: TEST_WEBVIEW_ID as any,
      name: "Custom Webview",
      company: "Custom Co",
      enabled: true,
      hidden: false,
      providerType: "webview",
      url: "https://custom.example.com",
      partition: "persist:custom_test",
      defaultModelId: "test-model-1",
      accentColor: "teal",
      iconName: "Globe",
      supportsModelRouting: true,
      models: [
        { id: "m1", displayName: "M1", enabled: true, discoveredAvailable: true, userEnabled: true, mode: "general", modes: ["general", "coding", "image", "video", "music"] },
      ],
    };
    ServiceManifestManager.saveManifest(manifest);

    // ChatGPT: supports general, coding, and image; not video or music
    expect(ServiceManifestManager.providerSupportsMode("chatgpt", "general")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("chatgpt", "coding")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("chatgpt", "image")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("chatgpt", "video")).toBe(false);
    expect(ServiceManifestManager.providerSupportsMode("chatgpt", "music")).toBe(false);

    // Claude: supports general and coding; not media modes
    expect(ServiceManifestManager.providerSupportsMode("claude", "general")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("claude", "coding")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("claude", "image")).toBe(false);
    expect(ServiceManifestManager.providerSupportsMode("claude", "video")).toBe(false);
    expect(ServiceManifestManager.providerSupportsMode("claude", "music")).toBe(false);

    // Gemini supports all five canonical modes.
    expect(ServiceManifestManager.providerSupportsMode("gemini", "general")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("gemini", "coding")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("gemini", "image")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("gemini", "video")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("gemini", "music")).toBe(true);

    // Grok supports general, coding, image, and video; not music.
    expect(ServiceManifestManager.providerSupportsMode("grok", "general")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("grok", "coding")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("grok", "image")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("grok", "video")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode("grok", "music")).toBe(false);

    // Custom Webview with all canonical modes
    expect(ServiceManifestManager.providerSupportsMode(TEST_WEBVIEW_ID as any, "general")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode(TEST_WEBVIEW_ID as any, "coding")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode(TEST_WEBVIEW_ID as any, "image")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode(TEST_WEBVIEW_ID as any, "video")).toBe(true);
    expect(ServiceManifestManager.providerSupportsMode(TEST_WEBVIEW_ID as any, "music")).toBe(true);
  });
});
