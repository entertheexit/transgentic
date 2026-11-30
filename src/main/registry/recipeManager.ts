import { BUILTIN_PROVIDER_IDS, isBuiltinProvider } from '../../shared/providers.js';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import {
  CustomRecipe,
  validateCustomRecipe,
  BUILTIN_RECIPES,
  bumpSemanticVersion,
  normalizeSelectorList,
  normalizeSelectorCandidate,
} from '../../shared/types/recipe.js';
import { ProviderId, LocalLLMConfig } from '../../shared/types.js';
import { ServiceManifestManager } from './serviceManifest.js';
import { ModelRegistryManager } from './modelRegistry.js';
import { DynamicRouter } from '../mcp/router.js';
import { globalSessionManager } from '../webviews/sessionManager.js';
import { CustomRecipeAdapter } from '../webviews/customRecipeAdapter.js';
import { PartitionLifecycleManager } from '../auth/partitionLifecycle.js';
import { AccountRegistryManager } from './accountRegistry.js';
import { LocalLlmClient } from '../localllm/localLlmClient.js';
import { getDefaultAssetsDirectory } from '../storage/assetManager.js';
import { confirmRecipeInstallation } from './recipeConsent.js';

import { manifestPath, migrateRecipeLayout, migrateTypedWebviews, providerDirectory, webviewFolder, writeRecipeFile } from './recipeStorage.js';

/** Keep the original bytes for recovery, including when a newer typed file already exists. */
function migrateWebviewFiles(directory: string): void {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.webview.recipe.json')) continue;
    const source = path.join(directory, entry.name);
    try {
      const raw = JSON.parse(fs.readFileSync(source, 'utf8'));
      const result = validateCustomRecipe(structuredClone(raw));
      if (!result.recipe) continue;
      const target = manifestPath(directory, webviewFolder(result.recipe.id), true);
      if (fs.existsSync(target)) {
        console.warn('[Recipes] Keeping existing recipe and archiving legacy file:', entry.name);
      } else {
        writeRecipeFile(target, { ...raw, providerType: 'webview' });
      }
      const backups = path.join(directory, 'Legacy');
      fs.mkdirSync(backups, { recursive: true });
      let backup = path.join(backups, entry.name);
      for (let suffix = 1; fs.existsSync(backup); suffix++) backup = path.join(backups, entry.name + '.' + suffix);
      fs.renameSync(source, backup);
    } catch (error) {
      console.warn('[RecipeManager] Could not migrate', entry.name, error instanceof Error ? error.message : error);
    }
  }
}

export class RecipeManager {
  private static instance: RecipeManager | null = null;

  public static getInstance(): RecipeManager {
    if (!this.instance) {
      this.instance = new RecipeManager();
    }
    return this.instance;
  }

  private recipesMap: Map<string, CustomRecipe> = new Map();
  private healedMap: Map<string, CustomRecipe> = new Map();
  private storageDirectory: string = '';
  private isLoaded: boolean = false;

  public setStorageDirectory(newDir: string): void {
    if (newDir && typeof newDir === 'string') {
      this.storageDirectory = newDir;
      this.ensureDirectoriesExist();
      this.loadPersistedRecipes();
    }
  }

  public getStorageDirectory(): string {
    if (this.storageDirectory) return this.storageDirectory;
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
      const workerId = process.env.VITEST_WORKER_ID || process.pid;
      return path.join(process.cwd(), `.test_transgentic_data_${workerId}`);
    }
    return getDefaultAssetsDirectory();
  }

  public getDevelopmentRecipeSnapshot(): string | undefined {
    if (app?.isPackaged === false && process.env.VITE_DEV_SERVER_URL &&
        process.env.TRANSGENTIC_DEV_RECIPES && app.getPath('userData') === path.join(app.getAppPath(), '.transgentic-dev')) {
      return process.env.TRANSGENTIC_DEV_RECIPES;
    }
  }

  public getRecipesDirectory(): string {
    return this.getDevelopmentRecipeSnapshot() || path.join(this.getStorageDirectory(), 'Recipes');
  }

  public getCustomDirectory(): string {
    return path.join(this.getRecipesDirectory(), 'Custom');
  }

  public getHealedDirectory(): string {
    return path.join(this.getRecipesDirectory(), 'Healed');
  }

  public getHistoryDirectory(): string {
    return path.join(this.getRecipesDirectory(), 'History');
  }

  private ensureDirectoriesExist(): void {
    try {
      const dirs = [
        this.getRecipesDirectory(),
        this.getCustomDirectory(),
        this.getHealedDirectory(),
        this.getHistoryDirectory(),
      ];
      for (const d of dirs) {
        if (!fs.existsSync(d)) {
          fs.mkdirSync(d, { recursive: true });
        }
      }
    } catch {}
  }

  public getStoragePath(): string {
    try {
      if (app && typeof app.getPath === 'function') {
        return path.join(app.getPath('userData'), 'recipes', 'custom_recipes.json');
      }
    } catch {}
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
      const workerId = process.env.VITEST_WORKER_ID || process.pid;
      return path.join(process.cwd(), `.test_custom_recipes_${workerId}.json`);
    }
    return path.join(process.cwd(), 'custom_recipes.json');
  }

  public loadPersistedRecipes(): CustomRecipe[] {
    this.isLoaded = true;
    this.recipesMap.clear();
    this.healedMap.clear();
    this.ensureDirectoriesExist();

    migrateRecipeLayout(this.getRecipesDirectory());
    const customDir = this.getCustomDirectory();
    const healedDir = this.getHealedDirectory();

    // 1. Load standalone recipe JSON files from Recipes/Custom/
    if (fs.existsSync(customDir)) {
      try {
        migrateTypedWebviews(customDir);
        migrateWebviewFiles(customDir);
        const files = fs.readdirSync(customDir).sort();
        for (const file of files) {
          if (file.endsWith('.webview')) {
            try {
              const raw = fs.readFileSync(manifestPath(customDir, file), 'utf-8');
              const parsed = JSON.parse(raw);
              const val = validateCustomRecipe(parsed);
              if (val.valid && val.recipe) {
                this.recipesMap.set(val.recipe.id, val.recipe);
              }
            } catch {}
          }
        }
      } catch {}
    }

    // 2. Load healed overrides from Recipes/Healed/
    if (fs.existsSync(healedDir)) {
      try {
        migrateTypedWebviews(healedDir);
        migrateWebviewFiles(healedDir);
        const files = fs.readdirSync(healedDir).sort();
        for (const file of files) {
          if (file.endsWith('.webview')) {
            try {
              const raw = fs.readFileSync(manifestPath(healedDir, file), 'utf-8');
              const parsed = JSON.parse(raw);
              const val = validateCustomRecipe(parsed);
              if (val.valid && val.recipe) {
                this.healedMap.set(val.recipe.id, val.recipe);
                const clean = val.recipe.id.replace(/^custom_|^recipe_/, '');
                this.healedMap.set(clean, val.recipe);
              }
            } catch {}
          }
        }
      } catch {}
    }

    // 3. Legacy file check & migration from userData/recipes/custom_recipes.json
    const legacyPath = this.getStoragePath();
    try {
      if (!this.getDevelopmentRecipeSnapshot() && fs.existsSync(legacyPath)) {
        const raw = fs.readFileSync(legacyPath, 'utf-8');
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : parsed.recipes;
        if (!Array.isArray(list)) throw new Error('Expected a recipe list');
        for (const item of list) {
          const { recipe } = validateCustomRecipe(item);
          if (!recipe || this.recipesMap.has(recipe.id)) continue;
          const file = manifestPath(customDir, webviewFolder(recipe.id), true);
          if (fs.existsSync(file)) {
            console.warn('[Recipes] Preserved existing recipe at', file);
            continue;
          }
          writeRecipeFile(file, recipe);
          this.recipesMap.set(recipe.id, recipe);
        }
        let backup = legacyPath + '.migrated';
        for (let i = 1; fs.existsSync(backup); i++) backup = legacyPath + '.migrated.' + i;
        fs.renameSync(legacyPath, backup);
      }
    } catch (err: any) {
      console.warn('[RecipeManager] Notice reading legacy custom recipes:', err?.message || err);
    }

    return Array.from(this.recipesMap.values());
  }

  public getCustomRecipes(): CustomRecipe[] {
    if (!this.isLoaded) {
      this.loadPersistedRecipes();
    }
    return Array.from(this.recipesMap.values());
  }

  public getRecipe(id: string): CustomRecipe | undefined {
    if (!this.isLoaded) {
      this.loadPersistedRecipes();
    }
    const cleanId = id.replace(/^custom_|^recipe_/, '');

    const withBundledCapabilities = (recipe: CustomRecipe): CustomRecipe => {
      const bundled = (BUILTIN_RECIPES as Record<string, CustomRecipe>)[cleanId];
      if (recipe.id === cleanId && recipe.viewportWidth === undefined && bundled?.viewportWidth !== undefined) {
        recipe = { ...recipe, viewportWidth: bundled.viewportWidth };
      }
      if (recipe.id === cleanId && bundled?.modelSelection && !recipe.modelSelection) {
        recipe = { ...recipe, modelSelection: bundled.modelSelection };
      } else if (recipe.id === cleanId && bundled?.modelSelection?.effort && !recipe.modelSelection?.effort) {
        recipe = { ...recipe, modelSelection: {
          ...bundled.modelSelection,
          ...recipe.modelSelection,
          effort: bundled.modelSelection.effort,
        } };
      }
      if (cleanId === 'gemini' && recipe.id === cleanId && recipe.auth?.loggedInSelector &&
          bundled?.auth?.requireLoggedInSelector &&
          normalizeSelectorList(recipe.auth.loggedInSelector).join(',') === normalizeSelectorList(bundled.auth.loggedInSelector).join(',')) {
        recipe = { ...recipe, auth: { ...recipe.auth, requireLoggedInSelector: true } };
      }
      if (cleanId === 'gemini' && recipe.id === cleanId && bundled) {
        const video = recipe.response.modes.video;
        const generation = video?.generation;
        const bundledVideo = bundled.response.modes.video?.generation;
        const legacySteps = generation?.activationSteps;
        const legacyControls = ['button[jslog^="300142;"]', '[role="menuitemcheckbox"][jslog^="255043;"]'];
        const usesLegacyActivation = legacySteps?.length === legacyControls.length &&
          legacySteps.every((step, i) => step.action === 'click' &&
            Object.keys(step.target).length === 1 && step.target.selectors === legacyControls[i]);
        const aspectRatio = bundledVideo?.settings?.find(setting => setting.key === 'aspect_ratio');
        const settings = generation?.settings?.map(setting =>
          aspectRatio && setting.key === 'aspect_ratio' &&
          setting.options.some(option => option.closeSteps?.length) ? aspectRatio : setting);
        recipe = { ...recipe, response: {
          ...recipe.response,
          failureMessages: [...new Set([...recipe.response.failureMessages ?? [], ...bundled.response.failureMessages ?? []])],
          modes: {
            ...recipe.response.modes,
            ...(video && generation && generation.strategy !== 'prompt' && bundledVideo?.activeWhen ? { video: { ...video, generation: {
              ...generation,
              ...(usesLegacyActivation ? { activationSteps: bundledVideo.activationSteps } : {}),
              ...(generation.activeWhen.selectors === 'input-companion-chip button[jslog^="316870;"]' &&
                Object.keys(generation.activeWhen).length === 1 ? { activeWhen: bundledVideo.activeWhen } : {}),
              unavailableWhen: generation.unavailableWhen ?? bundledVideo.unavailableWhen,
              unavailableMessage: generation.unavailableMessage ?? bundledVideo.unavailableMessage,
              settings: settings ?? generation.settings,
            } } } : {}),
          },
        } };
      }
      if (cleanId === 'chatgpt' && recipe.id === cleanId) {
        const image = recipe.response.modes.image;
        const generation = image?.generation;
        const bundledGeneration = bundled?.response.modes.image?.generation;
        const bundledSteps = bundledGeneration?.activationSteps;
        const imageAction = bundledSteps?.find(step => step.action === 'click' &&
          Array.isArray(step.target.name) && step.target.name.includes('Create image'));
        const legacySelector = 'button[data-list-navigation-item]:has(svg path[d^="M7 21.005c-2.211"])';
        const steps = generation?.activationSteps;
        if (image && generation && imageAction && steps?.some(step => step.action === 'click' && step.target.selectors === legacySelector)) {
          recipe = { ...recipe, response: { ...recipe.response, modes: { ...recipe.response.modes, image: {
            ...image,
            generation: {
              ...generation,
              unavailableWhen: generation.unavailableWhen || bundledGeneration?.unavailableWhen,
              unavailableMessage: generation.unavailableMessage || bundledGeneration?.unavailableMessage,
              activationSteps: steps.map(step =>
                step.action === 'click' && step.target.selectors === legacySelector ? imageAction : step),
            },
          } } } };
        }
      }
      if (recipe.id === cleanId && recipe.temporaryChat?.enabled && bundled?.temporaryChat?.enabled) {
        return { ...recipe, temporaryChat: {
          ...recipe.temporaryChat,
          ...(!recipe.temporaryChat.personalization && bundled.temporaryChat.personalization ? { personalization: bundled.temporaryChat.personalization } : {}),
          ...(cleanId === 'chatgpt' && !recipe.temporaryChat.variants && bundled.temporaryChat.variants ? { variants: bundled.temporaryChat.variants } : {}),
        } };
      }
      if (recipe.id !== cleanId || !bundled?.temporaryChat || recipe.temporaryChat !== undefined) return recipe;
      // Older personalized built-in overrides may predate the native privacy contract.
      // Inherit the current bundled declaration without changing the saved override.
      return { ...recipe, temporaryChat: bundled.temporaryChat };
    };

    // 1. Local healed override takes top priority
    if (this.healedMap.has(id)) return withBundledCapabilities(this.healedMap.get(id)!);
    if (this.healedMap.has(cleanId)) return withBundledCapabilities(this.healedMap.get(cleanId)!);

    // 2. Custom recipe
    if (this.recipesMap.has(id)) return withBundledCapabilities(this.recipesMap.get(id)!);
    if (this.recipesMap.has(cleanId)) return withBundledCapabilities(this.recipesMap.get(cleanId)!);

    // 3. Bundled built-in default
    if ((BUILTIN_RECIPES as any)[cleanId]) {
      return (BUILTIN_RECIPES as any)[cleanId];
    }
    return undefined;
  }

  /** Enabling an existing custom recipe asks again and saves the accepted notice locally. */
  public async confirmEnable(providerId: ProviderId): Promise<void> {
    if (!/^(custom_|webview_|recipe_)/.test(providerId)) return;
    const recipe = this.getRecipe(providerId);
    if (!recipe) throw new Error('Custom recipe is unavailable. Install it before enabling.');
    await confirmRecipeInstallation(recipe);
    const cleanId = recipe.id.replace(/^custom_|^recipe_/, '');
    const original = this.recipesMap.get(recipe.id) || this.recipesMap.get(cleanId);
    if (original) {
      original.disclaimerAcceptance = recipe.disclaimerAcceptance;
      writeRecipeFile(manifestPath(this.getCustomDirectory(), webviewFolder(cleanId), true), original);
    }
    if (this.healedMap.has(recipe.id) || this.healedMap.has(cleanId)) {
      this.ensureDirectoriesExist();
      writeRecipeFile(manifestPath(this.getHealedDirectory(), webviewFolder(cleanId), true), recipe);
    }
  }

  /**
   * Installs and registers a custom recipe dynamically into Transgentic's Manifest,
   * Model Registry, Route Matrix, and Session Manager.
   */
  public async installRecipe(
    rawRecipe: any,
    cookies?: any[]
  ): Promise<{ success: boolean; recipe: CustomRecipe; providerId: ProviderId; cookiesCount?: number }> {
    const validation = validateCustomRecipe(rawRecipe);
    if (!validation.valid || !validation.recipe) {
      throw new Error(`Invalid Recipe JSON: ${validation.errors.join(', ')}`);
    }

    const recipe = validation.recipe;
    // Imported acceptance records never replace a confirmation on this device.
    delete recipe.disclaimerAcceptance;
    await confirmRecipeInstallation(recipe);
    const providerId = (recipe.id.startsWith('custom_') || recipe.id.startsWith('webview_') ? recipe.id : `custom_${recipe.id}`) as ProviderId;
    const cleanId = recipe.id.replace(/^custom_|^recipe_/, '');
    const partitionKey = recipe.partition || PartitionLifecycleManager.getPartitionKey(providerId);
    recipe.partition = partitionKey;

    // Ensure it has a semantic version (e.g. 1.0.0) as initial first version
    if (!recipe.version || recipe.version === '1.0') {
      recipe.version = '1.0.0';
    }

    writeRecipeFile(manifestPath(this.getCustomDirectory(), webviewFolder(cleanId), true), recipe);
    this.recipesMap.set(recipe.id, recipe);
    this.recipesMap.set(cleanId, recipe);

    // 2. Archive initial first version in Recipes/History/ if no historical snapshot exists yet
    this.ensureDirectoriesExist();
    const historyDir = providerDirectory(this.getHistoryDirectory(), webviewFolder(cleanId), true);
    try {
      const existingHistory = fs.existsSync(historyDir)
        ? fs.readdirSync(historyDir).filter((f) => f.startsWith(`${cleanId}.v`) && f.endsWith('.json'))
        : [];
      if (existingHistory.length === 0) {
        const historyFile = path.join(
          historyDir,
          `${cleanId}.v${recipe.version}_${Date.now()}.json`
        );
        fs.writeFileSync(historyFile, JSON.stringify(recipe, null, 2), 'utf-8');
      }
    } catch (hErr: any) {
      console.warn('[RecipeManager] Notice archiving initial recipe snapshot:', hErr?.message || hErr);
    }

    // 2. Register or update Service Manifest entry
    this.syncRecipeToManifest(recipe, providerId, partitionKey);

    // 3. Register provider config in Model Registry
    const modelsDef = (recipe.models && recipe.models.length > 0)
      ? recipe.models.map(m => ({
          id: m.id,
          displayName: m.displayName || m.id,
          enabled: true,
          discoveredAvailable: true,
          userEnabled: true,
          requiresTier: m.requiresTier || 'Free',
          mode: (m.mode || 'general') as any,
          modes: (m.modes && m.modes.length > 0 ? m.modes : ['general', 'coding']) as any,
        }))
      : [
          {
            id: 'default',
            displayName: `${recipe.title} Default Model`,
            enabled: true,
            discoveredAvailable: true,
            userEnabled: true,
            requiresTier: 'Free',
            mode: 'general' as any,
            modes: ['general', 'coding'] as any,
          },
        ];

    try {
      ModelRegistryManager.updateProviderConfig(providerId, {
        serviceEnabled: true,
        defaultModelId: modelsDef[0]?.id || 'default',
        models: modelsDef,
      });
    } catch {}

    // 4. Update Account Registry partition mapping
    try {
      AccountRegistryManager.setProviderPartition(providerId, partitionKey);
    } catch {}

    // 5. Pre-configure session anti-detection & headers
    try {
      globalSessionManager.configureSession(partitionKey);
    } catch {}

    // 6. Instantiate and register CustomRecipeAdapter into globalSessionManager
    const adapter = new CustomRecipeAdapter(recipe);
    globalSessionManager.registerAdapter(adapter);

    // 7. Ingest and bind cookies into partition if provided
    let injectedCount = 0;
    if (cookies && Array.isArray(cookies) && cookies.length > 0) {
      try {
        const domain = recipe.domainMatch.startsWith('.') ? recipe.domainMatch : `.${recipe.domainMatch}`;
        const entryUrl = recipe.url || `https://${recipe.domainMatch}`;
        injectedCount = await PartitionLifecycleManager.syncCookiesToPartition(
          partitionKey,
          cookies,
          domain,
          entryUrl
        );
      } catch (cErr) {
        console.warn('[RecipeManager] Cookie sync warning for recipe:', cErr);
      }
    }

    return {
      success: true,
      recipe,
      providerId,
      cookiesCount: injectedCount,
    };
  }

  /**
   * Synchronizes a recipe definition into ServiceManifestManager.
   */
  public syncRecipeToManifest(recipe: CustomRecipe, providerId: ProviderId, partitionKey: string): void {
    const entryUrl = recipe.url || `https://${recipe.domainMatch}`;
    const modelsDef = (recipe.models && recipe.models.length > 0)
      ? recipe.models.map(m => ({
          id: m.id,
          displayName: m.displayName || m.id,
          enabled: true,
          discoveredAvailable: true,
          userEnabled: true,
          requiresTier: m.requiresTier || 'Free',
          mode: (m.mode || 'general') as any,
          modes: (m.modes && m.modes.length > 0 ? m.modes : ['general', 'coding']) as any,
        }))
      : [
          {
            id: 'default',
            displayName: `${recipe.title} Default Model`,
            enabled: true,
            discoveredAvailable: true,
            userEnabled: true,
            requiresTier: 'Free',
            mode: 'general' as any,
            modes: ['general', 'coding'] as any,
          },
        ];

    const manifest = ServiceManifestManager.getManifest();
    const existing = manifest.services[providerId];
    const cleanTitle = (recipe.title && !recipe.title.toLowerCase().includes('experimental') ? recipe.title : '') || recipe.domainMatch || 'Custom Webview';

    manifest.services[providerId] = {
      id: providerId,
      name: cleanTitle,
      company: cleanTitle,
      enabled: existing ? existing.enabled : true,
      hidden: existing ? existing.hidden : false,
      providerType: 'webview',
      disclaimer: recipe.disclaimer,
      supportsModelRouting: true,
      url: entryUrl,
      partition: partitionKey,
      defaultModelId: modelsDef.some(model => model.id === existing?.defaultModelId)
        ? existing!.defaultModelId : modelsDef[0]?.id || 'default',
      accentColor: existing?.accentColor || 'teal',
      iconName: recipe.iconName || 'Globe',
      theme: existing?.theme || {
        iconName: 'Globe',
        accentColor: 'teal',
        textClass: 'text-teal-400',
        bgClass: 'bg-teal-500/10',
        borderClass: 'border-teal-500/30',
        badgeClass: 'bg-teal-500/15 text-teal-300 border-teal-500/30',
        glowClass: 'shadow-[0_0_15px_rgba(20,184,166,0.15)]',
      },
      mediaModelAllowlist: Object.fromEntries((['image', 'video', 'music'] as const).flatMap(mode => {
        const config = recipe.response.modes[mode];
        const models = config?.enabled ? config.generation?.models : [];
        return models ? [[mode, models]] : [];
      })),
      models: modelsDef,
    };
    ServiceManifestManager.saveManifest(manifest);
  }

  /**
   * Unregisters and deletes a custom recipe.
   */
  public deleteRecipe(recipeId: string): boolean {
    const cleanId = recipeId.replace(/^custom_|^recipe_/, '');
    const providerId = (recipeId.startsWith('custom_') || recipeId.startsWith('webview_') ? recipeId : `custom_${cleanId}`) as ProviderId;

    if (!this.recipesMap.has(cleanId) && !this.recipesMap.has(recipeId)) {
      return false;
    }

    const targetFile = manifestPath(this.getCustomDirectory(), webviewFolder(cleanId), true);
    if (fs.existsSync(targetFile)) {
      fs.unlinkSync(targetFile);
      const folder = path.dirname(targetFile);
      if (!fs.readdirSync(folder).length) fs.rmdirSync(folder);
    }

    this.recipesMap.delete(cleanId);
    this.recipesMap.delete(recipeId);

    // Remove from Manifest
    const manifest = ServiceManifestManager.getManifest();
    if (manifest.services[providerId]) {
      delete manifest.services[providerId];
      ServiceManifestManager.saveManifest(manifest);
    }

    // Unregister from Session Manager
    globalSessionManager.unregisterAdapter(providerId);

    return true;
  }

  /**
   * Initializes all saved recipes at app startup.
   */
  public loadOfficialWebviews(): void {
    const directory = path.join(this.getRecipesDirectory(), 'Support');
    const next: Record<string, CustomRecipe> = Object.create(null);
    for (const file of fs.existsSync(directory) ? fs.readdirSync(directory) : []) {
      if (!file.endsWith('.webview')) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath(directory, file), 'utf8'));
        if (raw.providerType !== 'webview' || raw.repository !== raw.id + '.webview' || file !== raw.repository) {
          throw new Error('Invalid installed recipe identity');
        }
        const validated = validateCustomRecipe(raw);
        if (!validated.recipe) throw new Error(validated.errors.join(', '));
        next[raw.id] = validated.recipe;
      } catch (error) {
        console.warn('[Recipes] Cannot load', file, error instanceof Error ? error.message : error);
      }
    }
    for (const id of Object.keys(BUILTIN_RECIPES)) {
      if (!next[id]) globalSessionManager.unregisterAdapter(id);
      delete BUILTIN_RECIPES[id];
    }
    Object.assign(BUILTIN_RECIPES, next);
    const services = ServiceManifestManager.getManifest().services;
    for (const recipe of Object.values(next)) {
      const service = services[recipe.id];
      if (service) service.iconName = recipe.iconName || (recipe.id === 'meta' ? 'Infinity' : service.theme?.iconName);
    }
    ServiceManifestManager.setRecipeAvailability(BUILTIN_PROVIDER_IDS, Object.keys(next));
  }

  public initializeAllCustomRecipes(): void {
    const recipes = this.loadPersistedRecipes();
    if (this.getDevelopmentRecipeSnapshot()) {
      const customIds = Object.keys(ServiceManifestManager.getManifest().services)
        .filter(id => /^(webview_|custom_|recipe_)/.test(id));
      const available = recipes.map(recipe => /^(webview_|custom_)/.test(recipe.id) ? recipe.id : 'custom_' + recipe.id);
      ServiceManifestManager.setRecipeAvailability(customIds, available);
    }
    for (const providerId of Object.keys(BUILTIN_RECIPES)) {
      const effectiveRecipe = this.getRecipe(providerId);
      if (effectiveRecipe) globalSessionManager.registerAdapter(new CustomRecipeAdapter(effectiveRecipe));
    }
    for (const r of recipes) {
      if (isBuiltinProvider(r.id.replace(/^custom_|^recipe_/, ''))) continue;
      try {
        const providerId = (r.id.startsWith('custom_') || r.id.startsWith('webview_') ? r.id : `custom_${r.id}`) as ProviderId;
        const partitionKey = r.partition || PartitionLifecycleManager.getPartitionKey(providerId);
        r.partition = partitionKey;

        // Ensure Manifest registration
        this.syncRecipeToManifest(r, providerId, partitionKey);

        // Ensure Account Registry partition mapping
        try {
          AccountRegistryManager.setProviderPartition(providerId, partitionKey);
        } catch {}

        // Pre-configure Chromium session anti-detection & headers
        try {
          globalSessionManager.configureSession(partitionKey);
        } catch {}

        // Instantiate and register CustomRecipeAdapter into globalSessionManager
        const adapter = new CustomRecipeAdapter(r);
        globalSessionManager.registerAdapter(adapter);
      } catch (err: any) {
        console.warn(`[RecipeManager] Failed to init adapter for recipe ${r.id}:`, err?.message || err);
      }
    }
  }

  /**
   * Patches an existing recipe with repaired selectors, increments semantic version,
   * archives a snapshot into Recipes/History/, and updates the active runtime adapter.
   */
  public healRecipeSelectors(
    providerId: ProviderId,
    verifiedSelectors: Record<string, string>,
    healer: 'localllm' | 'visual_inspector' | 'user' = 'localllm'
  ): { success: boolean; recipe: CustomRecipe; version: string; changelog: string[] } {
    const current = this.getRecipe(providerId);
    if (!current) {
      throw new Error(`Cannot heal unknown provider ${providerId}`);
    }

    const cleanId = providerId.replace(/^custom_|^recipe_/, '');
    const isBuiltin = isBuiltinProvider(cleanId);

    // 1. Archive current version to History
    this.ensureDirectoriesExist();
    const historyFile = path.join(
      providerDirectory(this.getHistoryDirectory(), webviewFolder(cleanId), true),
      `${cleanId}.v${current.version || '1.0.0'}_${Date.now()}.json`
    );
    try {
      fs.writeFileSync(historyFile, JSON.stringify(current, null, 2), 'utf-8');
    } catch (e: any) {
      console.warn('[RecipeManager] Failed to archive recipe history snapshot:', e?.message || e);
    }

    // 2. Compute new version and changelog
    const nextVersion = bumpSemanticVersion(current.version);
    const changelog: string[] = [];
    const updatedSelectors = { ...current.selectors };
    const updatedResponse = structuredClone(current.response);

    for (const [key, val] of Object.entries(verifiedSelectors)) {
      if (typeof val === 'string' && val.trim().length > 0) {
        if (key.startsWith('attachment.')) {
          const parts = key.split('.');
          const mode = parts[1] as keyof typeof updatedResponse.modes;
          const upload = updatedResponse.modes[mode]?.inputAttachments;
          if (!upload) continue;
          if (parts[2] === 'revealSteps' && /^\d+$/.test(parts[3] || '') && parts[4] === 'selectors') {
            const index = Number(parts[3]);
            const step = upload.revealSteps?.[index];
            if (!step) continue;
            const oldVal = step.target.selectors;
            const oldList = normalizeSelectorList(oldVal);
            step.target.selectors = normalizeSelectorCandidate([val.trim(), ...oldList.filter(selector => selector !== val.trim())]);
            changelog.push(`${key}: "${oldList.join(', ') || 'none'}" -> "${val.trim()}"`);
            continue;
          }
          if (['fileInput', 'ready', 'cleanup'].includes(parts[2])) {
            const field = parts[2] as 'fileInput' | 'ready' | 'cleanup';
            const oldVal = upload[field];
            const oldList = normalizeSelectorList(oldVal);
            (upload as any)[field] = normalizeSelectorCandidate([val.trim(), ...oldList.filter(selector => selector !== val.trim())]);
            changelog.push(`${key}: "${oldList.join(', ') || 'none'}" -> "${val.trim()}"`);
          }
          continue;
        }
        const oldVal = (current.selectors as any)[key];
        const oldList = normalizeSelectorList(oldVal);
        const updatedList = [val.trim(), ...oldList.filter((s) => s !== val.trim())];
        (updatedSelectors as any)[key] = normalizeSelectorCandidate(updatedList);
        changelog.push(`${key}: "${oldVal ? (Array.isArray(oldVal) ? oldVal.join(', ') : oldVal) : 'none'}" -> "${val.trim()}"`);
      }
    }

    const updatedRecipe: CustomRecipe = {
      ...current,
      version: nextVersion,
      selectors: updatedSelectors,
      response: updatedResponse,
      healedAt: new Date().toISOString(),
      healer,
      changelog,
      previousVersions: [...(current.previousVersions || []), current.version || '1.0.0'],
      updatedAt: new Date().toISOString(),
    };

    // 3. Save to disk
    if (isBuiltin) {
      const healedFile = manifestPath(this.getHealedDirectory(), webviewFolder(cleanId), true);
      writeRecipeFile(healedFile, updatedRecipe);
      this.healedMap.set(cleanId, updatedRecipe);
      this.healedMap.set(providerId, updatedRecipe);
    } else {
      const customFile = manifestPath(this.getCustomDirectory(), webviewFolder(cleanId), true);
      writeRecipeFile(customFile, updatedRecipe);
      this.recipesMap.set(current.id, updatedRecipe);
      this.recipesMap.set(cleanId, updatedRecipe);
    }

    // 4. Update manifest and session adapter
    this.syncRecipeToManifest(updatedRecipe, providerId, updatedRecipe.partition || PartitionLifecycleManager.getPartitionKey(providerId));
    const existing = globalSessionManager.getAdapter(providerId);
    if (existing && (existing as any).recipe) {
      (existing as any).recipe = updatedRecipe;
    }
    const adapter = new CustomRecipeAdapter(updatedRecipe);
    globalSessionManager.registerAdapter(adapter);

    return {
      success: true,
      recipe: updatedRecipe,
      version: nextVersion,
      changelog,
    };
  }

  /**
   * Reverts a built-in provider to its bundled default recipe, removing the local healed override.
   */
  public resetToDefault(providerId: ProviderId): { success: boolean; recipe: CustomRecipe; message: string } {
    const cleanId = providerId.replace(/^custom_|^recipe_/, '');
    if (!isBuiltinProvider(cleanId)) {
      throw new Error(`Reset to default is only applicable to built-in providers (${cleanId} is custom).`);
    }

    const defaultRecipe = BUILTIN_RECIPES[cleanId];
    if (!defaultRecipe) throw new Error('Download this provider recipe before resetting it.');

    const healedFile = manifestPath(this.getHealedDirectory(), webviewFolder(cleanId), true);
    if (fs.existsSync(healedFile)) {
      // Archive before deleting
      try {
        const currentHealed = JSON.parse(fs.readFileSync(healedFile, 'utf-8'));
        const historyFile = path.join(
          providerDirectory(this.getHistoryDirectory(), webviewFolder(cleanId), true),
          `${cleanId}.v${currentHealed.version || 'healed'}_before_reset_${Date.now()}.json`
        );
        fs.writeFileSync(historyFile, JSON.stringify(currentHealed, null, 2), 'utf-8');
        fs.unlinkSync(healedFile);
      } catch (e: any) {
        console.warn('[RecipeManager] Notice removing healed override:', e?.message || e);
      }
    }

    this.healedMap.delete(cleanId);
    this.healedMap.delete(providerId);

    this.syncRecipeToManifest(defaultRecipe, cleanId as ProviderId, defaultRecipe.partition || `persist:transgentic_${cleanId}`);
    const existingReset = globalSessionManager.getAdapter(cleanId as ProviderId) || globalSessionManager.getAdapter(providerId);
    if (existingReset && (existingReset as any).recipe) {
      (existingReset as any).recipe = defaultRecipe;
    }
    const adapter = new CustomRecipeAdapter(defaultRecipe);
    globalSessionManager.registerAdapter(adapter);

    return {
      success: true,
      recipe: defaultRecipe,
      message: `Successfully reset ${cleanId} to bundled default recipe.`,
    };
  }

  /**
   * Rolls back a provider to a historical version snapshot from Recipes/History/.
   */
  public rollbackRecipe(
    providerId: ProviderId,
    targetVersion?: string
  ): { success: boolean; recipe: CustomRecipe; message: string } {
    const cleanId = providerId.replace(/^custom_|^recipe_/, '');
    const historyDir = providerDirectory(this.getHistoryDirectory(), webviewFolder(cleanId), true);
    if (!fs.existsSync(historyDir)) {
      throw new Error(`No history directory found for ${providerId}`);
    }

    const files = fs.readdirSync(historyDir).filter((f) => f.startsWith(`${cleanId}.v`) && f.endsWith('.json'));
    if (files.length === 0) {
      throw new Error(`No historical snapshots found for ${providerId}`);
    }

    // Sort newest first
    files.sort((a, b) => b.localeCompare(a));

    let chosenFile = files[0];
    if (targetVersion) {
      const match = files.find((f) => f.includes(`.v${targetVersion}_`));
      if (match) chosenFile = match;
    }

    const raw = fs.readFileSync(path.join(historyDir, chosenFile), 'utf-8');
    const validated = validateCustomRecipe(JSON.parse(raw));
    if (!validated.valid || !validated.recipe) {
      throw new Error(`Invalid snapshot file ${chosenFile}: ${validated.errors.join(', ')}`);
    }

    const restoredRecipe = validated.recipe;
    const isBuiltin = isBuiltinProvider(cleanId);

    if (isBuiltin) {
      const healedFile = manifestPath(this.getHealedDirectory(), webviewFolder(cleanId), true);
      writeRecipeFile(healedFile, restoredRecipe);
      this.healedMap.set(cleanId, restoredRecipe);
      this.healedMap.set(providerId, restoredRecipe);
    } else {
      const customFile = manifestPath(this.getCustomDirectory(), webviewFolder(cleanId), true);
      writeRecipeFile(customFile, restoredRecipe);
      this.recipesMap.set(restoredRecipe.id, restoredRecipe);
      this.recipesMap.set(cleanId, restoredRecipe);
    }

    this.syncRecipeToManifest(restoredRecipe, providerId, restoredRecipe.partition || PartitionLifecycleManager.getPartitionKey(providerId));
    const existingRollback = globalSessionManager.getAdapter(providerId) || globalSessionManager.getAdapter(cleanId as ProviderId);
    if (existingRollback && (existingRollback as any).recipe) {
      (existingRollback as any).recipe = restoredRecipe;
    }
    const adapter = new CustomRecipeAdapter(restoredRecipe);
    globalSessionManager.registerAdapter(adapter);

    return {
      success: true,
      recipe: restoredRecipe,
      message: `Successfully rolled back ${cleanId} to version ${restoredRecipe.version}.`,
    };
  }

  /**
   * Retrieves available historical snapshots for a provider.
   */
  public getRecipeHistory(
    providerId: ProviderId
  ): Array<{ version: string; healedAt?: string; healer?: string; changelog?: string[]; timestamp: number; filename: string; path: string }> {
    const cleanId = providerId.replace(/^custom_|^recipe_/, '');
    const historyDir = providerDirectory(this.getHistoryDirectory(), webviewFolder(cleanId), true);
    if (!fs.existsSync(historyDir)) {
      return [];
    }

    const files = fs.readdirSync(historyDir).filter((f) => f.startsWith(`${cleanId}.v`) && f.endsWith('.json'));
    const results: Array<{ version: string; healedAt?: string; healer?: string; changelog?: string[]; timestamp: number; filename: string; path: string }> = [];

    for (const f of files) {
      try {
        const fullPath = path.join(historyDir, f);
        const raw = fs.readFileSync(fullPath, 'utf-8');
        const parsed = JSON.parse(raw);
        const matchTime = f.match(/_(\d+)\.json$/);
        const timestamp = matchTime ? parseInt(matchTime[1], 10) : 0;
        results.push({
          version: parsed.version || '1.0',
          healedAt: parsed.healedAt,
          healer: parsed.healer,
          changelog: parsed.changelog,
          timestamp,
          filename: f,
          path: fullPath,
        });
      } catch {}
    }

    results.sort((a, b) => b.timestamp - a.timestamp);
    return results;
  }

  /**
   * Deduces a CustomRecipe from a pruned DOM payload using the Local LLM.
   */
  public async detectSelectorsWithLocalLlm(
    domSnippet: string,
    url: string,
    title?: string,
    config?: LocalLLMConfig
  ): Promise<CustomRecipe> {
    const activeConfig = config || {
      enabled: true,
      preset: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      selectedModel: '',
      temperature: 0.1,
      contextLength: 8192,
      localMicroTask: false,
      localZeroLeak: false,
      localCompact: false,
      compactThresholdChars: 4000,
    };

    let domain = '';
    try {
      domain = new URL(url).hostname;
    } catch {
      domain = url;
    }

    const recipeId = domain.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
    const recipeTitle = title || `${domain} AI Service`;

    const prompt = `
[SYSTEM DIRECTIVE: WEB RECIPE SELECTOR GENERATOR]
You are an expert browser automation engineer.
Analyze the interactive HTML DOM snippet below for the AI service at "${url}" and deduce CSS selectors to automate prompt submission and response extraction.

Produce a valid JSON object strictly matching the following schema:
{
  "modeSchemaVersion": 2,
  "version": "1.0",
  "id": "${recipeId}",
  "title": "${recipeTitle}",
  "domainMatch": "${domain}",
  "url": "${url}",
  "authStrategy": "cookie_sync",
  "selectors": {
    "inputPrompt": "CSS selector for the main prompt textarea, contenteditable, or input",
    "submitButton": "CSS selector for send or submit button",
    "stopButton": "Optional selector for stop/abort button",
    "modelDropdownTrigger": "Optional selector for model dropdown switcher"
  },
  "response": {
    "container": "CSS selector for assistant or bot response turn elements",
    "textSelector": "CSS selector for markdown or prose text inside response container",
    "actionButtons": "Optional selector for action buttons (e.g. copy button)",
    "generatingIndicator": "Optional selector for spinner or shimmer loading placeholder",
    "modes": {
      "text": {
        "enabled": true,
        "contentSelector": "CSS selector for text markdown response",
        "mediaKind": "text",
        "inputAttachments": {
          "fileInput": "Optional observed native input[type=file] selector",
          "revealSteps": [{ "action": "click", "target": { "selectors": "Stable CSS fallback", "role": "button", "name": ["Exact accessible label"] } }],
          "acceptedKinds": ["image", "document"],
          "multiple": true
        }
      },
      "image": {
        "enabled": true,
        "contentSelector": "CSS selector for generated img element if supported",
        "mediaKind": "image"
      },
      "video": {
        "enabled": false,
        "mediaKind": "video"
      },
      "music": {
        "enabled": false,
        "mediaKind": "audio"
      }
    }
  }
}

HTML DOM SNIPPET:
\`\`\`html
${domSnippet.slice(0, 4000)}
\`\`\`

REQUIREMENTS:
- Return ONLY the JSON object. Do not include markdown formatting or commentary.
- Include inputAttachments only when a native file input or attachment controls are present in the supplied DOM. Never invent upload support.
- Use revealSteps only for the minimum UI clicks required to make the native file input available; prefer roles and exact accessible names over generated IDs.
`.trim();

    const completion = await LocalLlmClient.generateCompletion(prompt, activeConfig, {
      temperature: 0.1,
      maxTokens: 1000,
    });

    const raw = completion.text;
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('Local LLM did not return a valid JSON object.');
    }

    const parsed = JSON.parse(jsonMatch[0]);
    if (!parsed.id) parsed.id = recipeId;
    if (!parsed.title) parsed.title = recipeTitle;
    if (!parsed.domainMatch) parsed.domainMatch = domain;
    if (!parsed.version) parsed.version = '1.0';
    if (!parsed.authStrategy) parsed.authStrategy = 'cookie_sync';

    const val = validateCustomRecipe(parsed);
    if (!val.valid || !val.recipe) {
      throw new Error(`Local LLM generated invalid recipe: ${val.errors.join(', ')}`);
    }

    return val.recipe;
  }
}

export const globalRecipeManager = RecipeManager.getInstance();
