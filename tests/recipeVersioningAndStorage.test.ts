import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { AssetManager } from '../src/main/storage/assetManager.js';
import { RecipeManager } from '../src/main/registry/recipeManager.js';
import { bumpSemanticVersion } from '../src/shared/types/recipe.js';
import { globalSessionManager } from '../src/main/webviews/sessionManager.js';
import { AccountRegistryManager } from '../src/main/registry/accountRegistry.js';
import { ServiceManifestManager } from '../src/main/registry/serviceManifest.js';

describe('Recipe Versioning, Storage & Self-Healing Tests', () => {
  let tempBaseDir: string;
  let assetManager: AssetManager;
  let recipeManager: RecipeManager;

  beforeEach(() => {
    tempBaseDir = fs.mkdtempSync(path.join(process.cwd(), 'test_storage_'));
    assetManager = new AssetManager(tempBaseDir);
    recipeManager = RecipeManager.getInstance();
    recipeManager.setStorageDirectory(tempBaseDir);
    AccountRegistryManager.initialize();
    ServiceManifestManager.loadManifest();
  });

  afterEach(() => {
    try {
      if (fs.existsSync(tempBaseDir)) {
        fs.rmSync(tempBaseDir, { recursive: true, force: true });
      }
    } catch {}
  });

  describe('Storage Hierarchy Structure', () => {
    it('should create capitalized Library/ and Recipes/ directory trees', () => {
      // Check Library subdirectories
      expect(fs.existsSync(path.join(tempBaseDir, 'Library', 'Images'))).toBe(true);
      expect(fs.existsSync(path.join(tempBaseDir, 'Library', 'Videos'))).toBe(true);
      expect(fs.existsSync(path.join(tempBaseDir, 'Library', 'Music'))).toBe(true);
      expect(fs.existsSync(path.join(tempBaseDir, 'Library', 'Audios'))).toBe(false);

      // Check Recipes subdirectories
      expect(fs.existsSync(path.join(tempBaseDir, 'Recipes', 'Custom'))).toBe(true);
      expect(fs.existsSync(path.join(tempBaseDir, 'Recipes', 'Healed'))).toBe(true);
      expect(fs.existsSync(path.join(tempBaseDir, 'Recipes', 'History'))).toBe(true);
    });

    it('should save media assets into Library/ subfolders with relative paths', async () => {
      const dummyBuffer = Buffer.from('fake image content');
      const saved = await assetManager.saveMediaAsset(dummyBuffer, 'Images', 'test_diagram.png');

      expect(saved.relativePath.startsWith('./Library/Images/')).toBe(true);
      expect(fs.existsSync(saved.filePath)).toBe(true);
      expect(fs.readFileSync(saved.filePath).toString()).toBe('fake image content');

      const music = await assetManager.saveMediaAsset(Buffer.from('fake mp3'), 'audio', 'theme', undefined, 'music');
      expect(music.relativePath.startsWith('./Library/Music/')).toBe(true);
      expect(fs.existsSync(music.filePath)).toBe(true);
    });

    it('should migrate legacy music files from Library/Audios without overwriting collisions', () => {
      const legacyDir = path.join(tempBaseDir, 'Library', 'Audios');
      const musicDir = path.join(tempBaseDir, 'Library', 'Music');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'legacy.mp3'), 'legacy');
      fs.writeFileSync(path.join(legacyDir, 'collision.mp3'), 'legacy collision');
      fs.writeFileSync(path.join(musicDir, 'collision.mp3'), 'current music');

      assetManager = new AssetManager(tempBaseDir);

      expect(fs.readFileSync(path.join(musicDir, 'legacy.mp3'), 'utf8')).toBe('legacy');
      expect(fs.readFileSync(path.join(musicDir, 'collision.mp3'), 'utf8')).toBe('current music');
      expect(fs.readFileSync(path.join(legacyDir, 'collision.mp3'), 'utf8')).toBe('legacy collision');
    });
  });

  describe('Semantic Versioning Helper', () => {
    it('should correctly increment semantic patch versions', () => {
      expect(bumpSemanticVersion('1.0.0')).toBe('1.0.1');
      expect(bumpSemanticVersion('1.0.9')).toBe('1.0.10');
      expect(bumpSemanticVersion('2.1.3')).toBe('2.1.4');
    });

    it('should normalize legacy versions to semantic format', () => {
      expect(bumpSemanticVersion('1.0')).toBe('1.0.1');
      expect(bumpSemanticVersion('2')).toBe('2.0.1');
      expect(bumpSemanticVersion(undefined)).toBe('1.0.1');
    });
  });

  describe('Custom Recipe File-Per-Recipe Storage & Migration', () => {
    const sampleRecipe = {
      version: '1.0.0',
      id: 'mock_custom_provider',
      title: 'Mock Custom Provider',
      domainMatch: 'mock-ai.local',
      url: 'https://mock-ai.local/chat',
      partition: 'persist:transgentic_mock_custom',
      authStrategy: 'cookie_sync' as const,
      selectors: {
        inputPrompt: '#input',
        submitButton: '#submit',
      },
    };

    it('migrates old filenames once and preserves a conflicting legacy original', () => {
      const directory = recipeManager.getCustomDirectory();
      const oldFile = path.join(directory, sampleRecipe.id + '.recipe.json');
      const typed = path.join(directory, sampleRecipe.id + '.webview/recipe.json');
      const original = JSON.stringify(sampleRecipe);
      fs.writeFileSync(oldFile, original);
      recipeManager.loadPersistedRecipes();
      expect(JSON.parse(fs.readFileSync(typed, 'utf8')).providerType).toBe('webview');
      expect(fs.readFileSync(path.join(directory, 'Legacy', path.basename(oldFile)), 'utf8')).toBe(original);

      const conflicting = JSON.stringify({ ...sampleRecipe, title: 'Conflicting copy' });
      fs.writeFileSync(oldFile, conflicting);
      recipeManager.loadPersistedRecipes();
      recipeManager.loadPersistedRecipes();
      expect(JSON.parse(fs.readFileSync(typed, 'utf8')).title).toBe(sampleRecipe.title);
      expect(fs.readFileSync(path.join(directory, 'Legacy', path.basename(oldFile) + '.1'), 'utf8')).toBe(conflicting);
      expect(fs.readdirSync(path.join(directory, 'Legacy'))).toHaveLength(2);
    });

    it('should save custom recipes as individual json files in Recipes/Custom/', async () => {
      await recipeManager.installRecipe(sampleRecipe);

      const customFile = path.join(tempBaseDir, 'Recipes', 'Custom', `${sampleRecipe.id}.webview/recipe.json`);
      expect(fs.existsSync(customFile)).toBe(true);

      const loadedJson = JSON.parse(fs.readFileSync(customFile, 'utf-8'));
      expect(loadedJson.id).toBe(sampleRecipe.id);
      expect(loadedJson.version).toBe('1.0.0');

      // Cleanup
      recipeManager.deleteRecipe(sampleRecipe.id);
      expect(fs.existsSync(customFile)).toBe(false);
    });

    it('should store custom recipe synced from chrome extension locally as first version 1.0.0 with history snapshot', async () => {
      // Simulate payload from Chrome extension where version might be missing or 1.0
      const extensionRecipePayload = {
        id: 'extension_synced_portal',
        title: 'Extension Synced Portal',
        domainMatch: 'synced-ai.local',
        url: 'https://synced-ai.local',
        authStrategy: 'cookie_sync' as const,
        selectors: {
          inputPrompt: '#chat-input',
          submitButton: '#send-btn',
        },
      };

      const result = await recipeManager.installRecipe(extensionRecipePayload);
      expect(result.success).toBe(true);
      expect(result.recipe.version).toBe('1.0.0');

      // Verify stored locally in Recipes/Custom/<id>.json
      const localCustomFile = path.join(tempBaseDir, 'Recipes', 'Custom', 'extension_synced_portal.webview/recipe.json');
      expect(fs.existsSync(localCustomFile)).toBe(true);
      const onDisk = JSON.parse(fs.readFileSync(localCustomFile, 'utf-8'));
      expect(onDisk.version).toBe('1.0.0');
      expect(onDisk.title).toBe('Extension Synced Portal');

      // Verify initial snapshot archived in Recipes/History/
      const history = recipeManager.getRecipeHistory('extension_synced_portal');
      expect(history.length).toBe(1);
      expect(history[0].version).toBe('1.0.0');
      expect(fs.existsSync(history[0].path)).toBe(true);

      // Cleanup
      recipeManager.deleteRecipe('extension_synced_portal');
    });

    it('should automatically migrate legacy recipes from single index file to Recipes/Custom/', () => {
      // Simulate old legacy index file in userData
      const legacyStorageFile = recipeManager.getStoragePath();
      const legacyRecipe = {
        ...sampleRecipe,
        id: 'legacy_migrated_provider',
      };
      fs.mkdirSync(path.dirname(legacyStorageFile), { recursive: true });
      fs.writeFileSync(legacyStorageFile, JSON.stringify([legacyRecipe]), 'utf-8');

      // Reload custom recipes into memory
      recipeManager.initializeAllCustomRecipes();

      const individualFile = path.join(tempBaseDir, 'Recipes', 'Custom', 'legacy_migrated_provider.webview/recipe.json');
      expect(fs.existsSync(individualFile)).toBe(true);
      const migrated = JSON.parse(fs.readFileSync(individualFile, 'utf-8'));
      expect(migrated.id).toBe('legacy_migrated_provider');

      // Cleanup
      recipeManager.deleteRecipe('legacy_migrated_provider');
    });
  });

  describe('Self-Healing Recipe Versioning, History & Rollback', () => {
    it('restores the bundled Grok model picker for healed recipes that lack it', () => {
      const bundled = recipeManager.getRecipe('grok')!;
      const override = { ...bundled, selectors: { ...bundled.selectors, inputPrompt: '#healed-input' } };
      delete override.modelSelection;
      const healedDir = path.join(tempBaseDir, 'Recipes', 'Healed');
      fs.mkdirSync(healedDir, { recursive: true });
      fs.writeFileSync(path.join(healedDir, 'grok.json'), JSON.stringify(override), 'utf8');
      recipeManager.initializeAllCustomRecipes();
      expect(bundled.modelSelection).toBeDefined();
      expect(recipeManager.getRecipe('grok')?.modelSelection).toEqual(bundled.modelSelection);
      expect(recipeManager.getRecipe('grok')?.selectors.inputPrompt).toBe('#healed-input');
    });

    it('keeps viewport width flexible by default for Gemini overrides and honors an explicit width', () => {
      const bundled = recipeManager.getRecipe('gemini')!;
      const override = { ...bundled, selectors: { ...bundled.selectors, inputPrompt: '#healed-input' } };
      delete override.viewportWidth;
      const healedFile = path.join(tempBaseDir, 'Recipes', 'Healed', 'gemini.webview/recipe.json');
      fs.mkdirSync(path.dirname(healedFile), { recursive: true });
      fs.writeFileSync(healedFile, JSON.stringify(override), 'utf8');
      recipeManager.loadPersistedRecipes();

      expect(recipeManager.getRecipe('gemini')).toMatchObject({
        selectors: { inputPrompt: '#healed-input' },
      });
      expect(recipeManager.getRecipe('gemini')?.viewportWidth).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(healedFile, 'utf8')).viewportWidth).toBeUndefined();

      fs.writeFileSync(healedFile, JSON.stringify({ ...override, viewportWidth: 640 }), 'utf8');
      recipeManager.loadPersistedRecipes();
      expect(recipeManager.getRecipe('gemini')?.viewportWidth).toBe(640);
    });

    it('inherits a bundled Temporary Chat contract for an older built-in override without changing its file', () => {
      const bundled = recipeManager.getRecipe('chatgpt')!;
      const olderOverride = { ...bundled, selectors: { ...bundled.selectors, inputPrompt: '#personalized-input' } };
      delete olderOverride.temporaryChat;
      const healedFile = path.join(tempBaseDir, 'Recipes', 'Healed', 'chatgpt.webview/recipe.json');
      fs.mkdirSync(path.dirname(healedFile), { recursive: true });
      fs.writeFileSync(healedFile, JSON.stringify(olderOverride), 'utf8');
      recipeManager.loadPersistedRecipes();

      expect(recipeManager.getRecipe('chatgpt')?.temporaryChat).toEqual(bundled.temporaryChat);
      expect(recipeManager.getRecipe('chatgpt')?.selectors.inputPrompt).toBe('#personalized-input');
      expect(JSON.parse(fs.readFileSync(healedFile, 'utf8')).temporaryChat).toBeUndefined();

      const olderTemporary = structuredClone(bundled.temporaryChat!);
      delete olderTemporary.personalization;
      fs.writeFileSync(healedFile, JSON.stringify({ ...olderOverride, temporaryChat: olderTemporary }), 'utf8');
      recipeManager.loadPersistedRecipes();
      expect(recipeManager.getRecipe('chatgpt')?.temporaryChat?.personalization).toBe('selectable');
      expect(JSON.parse(fs.readFileSync(healedFile, 'utf8')).temporaryChat.personalization).toBeUndefined();

      fs.writeFileSync(healedFile, JSON.stringify({ ...olderOverride, temporaryChat: { enabled: false } }), 'utf8');
      recipeManager.loadPersistedRecipes();
      expect(recipeManager.getRecipe('chatgpt')?.temporaryChat).toEqual({ enabled: false });
    });

    it('should heal selectors, bump version, create history snapshot, and persist to Recipes/Healed/', async () => {
      // 1. Use the current built-in recipe version as the healing baseline.
      const initialRecipe = recipeManager.getRecipe('chatgpt');
      expect(initialRecipe).toBeDefined();
      const originalInputSelector = initialRecipe!.selectors.inputPrompt;
      const originalVersion = initialRecipe!.version || '1.0.0';

      // 2. Perform DOM healing on chatgpt
      const newSelectors = {
        inputPrompt: 'div[contenteditable="true"].repaired-chat-input',
        submitButton: 'button[data-testid="repaired-send-button"]',
        'attachment.text.fileInput': 'input[data-testid="repaired-file-input"]',
      };

      const healResult = await recipeManager.healRecipeSelectors('chatgpt', newSelectors, 'localllm');

      // Check version increment and audit metadata
      expect(healResult.success).toBe(true);
      expect(healResult.version).toBe(bumpSemanticVersion(originalVersion));
      expect(healResult.recipe.healedAt).toBeDefined();
      expect(healResult.recipe.healer).toBe('localllm');
      expect(healResult.recipe.changelog).toBeDefined();
      expect(healResult.recipe.changelog!.length).toBeGreaterThan(0);
      
      const inputSelector = healResult.recipe.selectors.inputPrompt;
      const primaryInput = Array.isArray(inputSelector) ? inputSelector[0] : inputSelector;
      expect(primaryInput).toBe(newSelectors.inputPrompt);
      const fileInput = healResult.recipe.response.modes.text.inputAttachments?.fileInput;
      expect(Array.isArray(fileInput) ? fileInput[0] : fileInput).toBe(newSelectors['attachment.text.fileInput']);

      // Verify file saved in Recipes/Healed/chatgpt.json
      const healedFilePath = path.join(tempBaseDir, 'Recipes', 'Healed', 'chatgpt.webview/recipe.json');
      expect(fs.existsSync(healedFilePath)).toBe(true);

      // Verify history snapshot was saved in Recipes/History/
      const history = recipeManager.getRecipeHistory('chatgpt');
      expect(history.length).toBe(1);
      expect(history[0].version).toBe(originalVersion);
      expect(fs.existsSync(history[0].path)).toBe(true);

      // Verify active adapter selectors updated in session manager
      const adapter = globalSessionManager.getAdapter('chatgpt');
      expect(adapter).toBeDefined();
      const adapterInput = (adapter as any).recipe?.selectors?.inputPrompt;
      const primaryAdapterInput = Array.isArray(adapterInput) ? adapterInput[0] : adapterInput;
      expect(primaryAdapterInput).toBe(newSelectors.inputPrompt);

      // 3. Rollback back to original version
      const rolledBack = recipeManager.rollbackRecipe('chatgpt', originalVersion);
      expect(rolledBack.success).toBe(true);
      expect(rolledBack.recipe.version).toBe(originalVersion);
      expect(rolledBack.recipe.selectors.inputPrompt).toEqual(originalInputSelector);

      // Check active adapter after rollback
      expect((adapter as any).recipe?.selectors?.inputPrompt).toEqual(originalInputSelector);
    });

    it('should support Reset to Default for built-in recipes, deleting healed override', async () => {
      // 1. Heal claude
      const newSelectors = {
        inputPrompt: '#claude-repaired-input',
        submitButton: '#claude-repaired-submit',
      };
      await recipeManager.healRecipeSelectors('claude', newSelectors, 'localllm');

      const healedFile = path.join(tempBaseDir, 'Recipes', 'Healed', 'claude.webview/recipe.json');
      expect(fs.existsSync(healedFile)).toBe(true);

      // 2. Reset to Default
      const resetResult = recipeManager.resetToDefault('claude');
      expect(resetResult.success).toBe(true);

      // Healed override file should be deleted
      expect(fs.existsSync(healedFile)).toBe(false);

      // Pristine default built-in recipe should be active
      const activeRecipe = recipeManager.getRecipe('claude');
      expect(activeRecipe?.healedAt).toBeUndefined();
      expect(activeRecipe?.selectors?.inputPrompt).not.toBe('#claude-repaired-input');

      // History should still retain the healed version for audit/recovery
      const history = recipeManager.getRecipeHistory('claude');
      expect(history.length).toBeGreaterThanOrEqual(1);
    });
  });
});

vi.mock('../src/main/registry/recipeConsent.js', () => ({ confirmRecipeInstallation: vi.fn(async () => {}) }));
