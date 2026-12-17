import { watchMediaOverlay } from './mediaOverlay.js';
import { createHash, randomUUID } from 'node:crypto';
import { providerQueryScript } from './domQuery.js';
import { isBuiltinProvider } from '../../shared/providers.js';
import { session } from 'electron';
import { InputDispatcher } from '../security/inputDispatcher.js';
import { BaseProviderAdapter, ProviderAdapterResult } from './adapterBase.js';
import { ProviderId, TaskMode } from '../../shared/types.js';
import { CustomRecipe, normalizeSelectorList, toCombinedCssSelector, RecipeModes, RecipeAttachmentRevealStep, RecipeElementLocator, RecipeClickStep, SelectorCandidate } from '../../shared/types/recipe.js';
import { ProjectMetadata } from '../storage/projectManager.js';
import type { StagedAttachment } from '../../shared/attachments.js';
import { mediaGenerationPrompt, resolveMediaSettings, type MediaSettings, type MediaMode, type RecipeGeneration } from '../../shared/media.js';
import { applyMediaControls, inspectMediaControl } from './mediaControls.js';
import { DomObserver, providerNoticeText, type DomInspectionResult } from './domObserver.js';

function inlineAttachmentInspectionScript(selector: string, markerSelector: string, expectedCount: number): string {
  const editorScript = InputDispatcher.getInputTargetScript(selector);
  return `
      const editor = ${editorScript};
      const markers = editor ? [...editor.querySelectorAll(${JSON.stringify(markerSelector)})] : [];
      if (!editor || markers.length !== ${expectedCount}) return 'attachments-missing';
      const clone = editor.cloneNode(true);
      for (const node of clone.querySelectorAll(${JSON.stringify(markerSelector)})) node.remove();
      const text = (clone.innerText || clone.textContent || '').trim();
    `;
}

/**
 * CustomRecipeAdapter
 * Generic, dynamic webview provider adapter configured purely via CustomRecipe JSON.
 */
export class CustomRecipeAdapter extends BaseProviderAdapter {
  public readonly recipe: CustomRecipe;
  readonly providerId: ProviderId;
  readonly partition: string;
  private temporaryChatRequired = false;
  private temporaryVerifiedView: ReturnType<BaseProviderAdapter['getWebContents']> = null;
  private temporaryConversationPath: string | null = null;

  public override setWebContents(webContents: NonNullable<ReturnType<BaseProviderAdapter['getWebContents']>>): void {
    if (this.webContents !== webContents) {
      this.temporaryVerifiedView = null;
      this.temporaryConversationPath = null;
      this.personalizationVerifiedView = null;
    }
    super.setWebContents(webContents);
    watchMediaOverlay(webContents, this.recipe);
  }

  public override detach(): void {
    this.temporaryVerifiedView = null;
    this.temporaryConversationPath = null;
    this.personalizationVerifiedView = null;
    super.detach();
  }

  constructor(recipe: CustomRecipe) {
    super();
    this.recipe = recipe;
    const isBuiltin = isBuiltinProvider(recipe.id);
    this.providerId = (isBuiltin || recipe.id.startsWith('custom_') || recipe.id.startsWith('webview_') ? recipe.id : `custom_${recipe.id}`) as ProviderId;
    this.partition = recipe.partition || (isBuiltin ? `persist:transgentic_${recipe.id}` : (recipe.id.startsWith('custom_') ? `persist:transgentic_${recipe.id}` : `persist:transgentic_custom_${recipe.id}`));
  }

  get name(): string {
    return this.recipe.title || 'Webview Provider';
  }

  public createPinnedExecutionAdapter(contents: NonNullable<ReturnType<BaseProviderAdapter['getWebContents']>>, partition: string): CustomRecipeAdapter {
    const execution = new CustomRecipeAdapter(this.recipe);
    execution.setCustomPartition(partition);
    execution.setWebContents(contents);
    return execution;
  }

  public async hasEmptyComposer(partition: string): Promise<boolean> {
    const view = this.webContents;
    if (!view || view.isDestroyed() || view.session !== session.fromPartition(partition)) return false;
    const selector = toCombinedCssSelector(this.recipe.selectors.inputPrompt);
    const attachments = Object.values(this.recipe.response.modes).flatMap(({ inputAttachments }) =>
      [inputAttachments?.ready, inputAttachments?.cleanup, inputAttachments?.preserveInComposer]
        .map(toCombinedCssSelector).filter(Boolean));
    const generating = toCombinedCssSelector(this.recipe.response.generatingIndicator);
    const empty = await this.executeScript<boolean>(`(() => {
      const editor = ${InputDispatcher.getInputTargetScript(selector)};
      if (!editor || (editor.value ?? editor.innerText ?? editor.textContent ?? '').trim()) return false;
      return !${JSON.stringify([...attachments, generating].filter(Boolean))}.some(selector =>
        queryAll(document, selector).some(element => element.getClientRects().length > 0));
    })()`).catch(() => false);
    return empty && this.webContents === view && !view.isDestroyed();
  }

  public async prepareMediaPage(mode: TaskMode): Promise<void> {
    const page = this.recipe.response?.modes?.[mode as keyof RecipeModes]?.pageUrl;
    if (!page || !this.webContents || this.webContents.isDestroyed()) return;
    const target = new URL(page, this.url);
    const current = new URL(this.webContents.getURL() || 'about:blank');
    if (current.origin !== target.origin || current.pathname !== target.pathname) {
      await this.webContents.loadURL(target.toString());
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }

  get url(): string {
    return this.recipe.url || `https://${this.recipe.domainMatch}`;
  }

  private personalizationVerifiedView: import('electron').WebContents | null = null;
  private temporarySelection: import('../../shared/types.js').ChatModeSelection = 'temporary';

  public supportsChatMode(selection: import('../../shared/types.js').ChatModeSelection): boolean {
    if (selection === 'normal') return true;
    if (!this.supportsTemporaryChat()) return false;
    const variant = selection === 'temporary-personalized' ? 'personalized' : selection === 'temporary-unpersonalized' ? 'unpersonalized' : undefined;
    return !variant || Boolean(this.recipe.temporaryChat?.variants?.[variant]);
  }

  public supportsTemporaryChat(): boolean {
    const config = this.recipe.temporaryChat;
    return Boolean(config?.enabled && config.activationSteps?.length && config.activeWhen && config.inactiveWhen);
  }

  public setTemporaryChatRequired(required: boolean): void {
    this.temporaryChatRequired = required;
    this.suppressScriptDiagnostics = required;
    if (!required) {
      this.temporaryVerifiedView = null;
      this.temporaryConversationPath = null;
      this.personalizationVerifiedView = null;
    }
  }

  protected override async executeScript<T>(code: string): Promise<T> {
    if (this.temporaryChatRequired && (!this.webContents || this.webContents.isDestroyed())) {
      throw new Error('[TEMPORARY_CHAT_ENDED] Temporary Chat browser view is unavailable. Start a new Temporary Chat.');
    }
    return super.executeScript<T>(`(() => { ${providerQueryScript(this.recipe.openShadowDom === true)} return (${code}); })()`);
  }

  public async verifyTemporaryChat(): Promise<boolean> {
    const variant = this.temporarySelection === 'temporary-personalized' ? 'personalized' : this.temporarySelection === 'temporary-unpersonalized' ? 'unpersonalized' : undefined;
    if (variant) {
      const declaration = this.recipe.temporaryChat?.variants?.[variant];
      if (!declaration || !this.webContents || this.webContents.isDestroyed()) return false;
      if (await this.locatorExists(declaration.activeWhen)) {
        this.personalizationVerifiedView = this.webContents;
      } else {
        // ChatGPT freezes personalization after submission and replaces the picker
        // with Save chat. Require prior variant proof and native continuation UI;
        // the bound view and conversation path are still checked below.
        if (this.personalizationVerifiedView !== this.webContents || !declaration.continuationWhen || !await this.locatorExists(declaration.continuationWhen)) return false;
        const opposite = this.recipe.temporaryChat?.variants?.[variant === 'personalized' ? 'unpersonalized' : 'personalized'];
        if (opposite && await this.locatorExists(opposite.activeWhen)) return false;
      }
    }
    const locator = this.recipe.temporaryChat?.activeWhen;
    if (!this.webContents || this.webContents.isDestroyed()) return false;
    if (!this.temporaryConversationPath && locator && await this.locatorExists(locator)) {
      this.temporaryVerifiedView = this.webContents;
      const continuation = this.recipe.temporaryChat?.continuation;
      if (variant && continuation) {
        try {
          const current = new URL(this.webContents.getURL());
          if (current.pathname.startsWith(continuation.pathPrefix)) {
            if (current.origin !== new URL(this.url).origin || current.searchParams.getAll(continuation.queryParam).length !== 1 || current.searchParams.get(continuation.queryParam) !== continuation.queryValue) return false;
            this.temporaryConversationPath = current.pathname;
          }
        } catch { return false; }
      }
      return true;
    }
    // Some providers remove the native toggle once the first message is sent.
    // A URL alone must never activate temporary mode or authorize a different chat.
    const continuation = this.recipe.temporaryChat?.continuation;
    if (!continuation || this.temporaryVerifiedView !== this.webContents) return false;
    try {
      const current = new URL(this.webContents.getURL());
      if (current.origin !== new URL(this.url).origin || !current.pathname.startsWith(continuation.pathPrefix) || current.pathname.length <= continuation.pathPrefix.length || current.searchParams.getAll(continuation.queryParam).length !== 1 || current.searchParams.get(continuation.queryParam) !== continuation.queryValue) return false;
      if (this.temporaryConversationPath && current.pathname !== this.temporaryConversationPath) {
        // ChatGPT replaces its optimistic local ID with a server conversation ID.
        // Permit that one transition, never a second provisional or canonical chat.
        const provisional = continuation.provisionalPathPrefix;
        if (!provisional || !this.temporaryConversationPath.startsWith(provisional) || current.pathname.startsWith(provisional)) return false;
      }
      this.temporaryConversationPath = current.pathname;
      return true;
    } catch { return false; }
  }

  public async inspectTemporaryChatAvailability(): Promise<{ availability: 'available' | 'unknown' | 'unavailable'; reason?: string }> {
    if (!this.supportsTemporaryChat()) return { availability: 'unavailable', reason: 'This recipe does not support Temporary Chat.' };
    if (!await this.checkAuthStatus()) return { availability: 'unavailable', reason: 'Sign in to check Temporary Chat availability.' };
    const config = this.recipe.temporaryChat!;
    if (await this.verifyTemporaryChat()) return { availability: 'available' };
    if (config.inactiveWhen && await this.locatorExists(config.inactiveWhen)) return { availability: 'available' };
    return { availability: 'unknown', reason: 'Temporary Chat will be verified when a new conversation starts.' };
  }

  public async activateTemporaryChat(abortSignal?: AbortSignal, selection: import('../../shared/types.js').ChatModeSelection = 'temporary'): Promise<void> {
    if (!this.supportsChatMode(selection)) throw new Error('[TEMPORARY_CHAT_UNSUPPORTED] The recipe cannot verify the requested personalization.');
    this.temporarySelection = 'temporary';
    const variantName = selection === 'temporary-personalized' ? 'personalized' : selection === 'temporary-unpersonalized' ? 'unpersonalized' : undefined;
    const verifySelection = async () => {
      if (variantName) {
        const variant = this.recipe.temporaryChat!.variants![variantName]!;
        if (!await this.locatorExists(variant.activeWhen)) {
          for (const step of variant.activationSteps) await this.executeClickStep(step, abortSignal);
        }
        this.temporarySelection = selection;
        if (!await this.verifyTemporaryChat()) throw new Error('[TEMPORARY_CHAT_VERIFICATION_FAILED] Could not verify requested personalization. Open the provider and retry.');
      }
    };
    const config = this.recipe.temporaryChat;
    if (!this.supportsTemporaryChat() || !config?.activeWhen || !config.inactiveWhen || !config.activationSteps?.length) {
      throw new Error('[TEMPORARY_CHAT_UNSUPPORTED] This provider recipe does not support Temporary Chat.');
    }
    const release = await this.acquireDomLock();
    try {
      this.temporaryVerifiedView = null;
      this.temporaryConversationPath = null;
      this.personalizationVerifiedView = null;
      if (!this.webContents || this.webContents.isDestroyed()) throw new Error('[TEMPORARY_CHAT_ENDED] Temporary Chat browser view is unavailable.');
      const target = this.recipe.newChatUrl || this.url;
      await this.loadNewChatPage(target);
      await this.waitForPageReady(6_000);
      if (!await this.checkAuthStatus()) throw new Error('[TEMPORARY_CHAT_LOGIN_REQUIRED] Sign in before starting Temporary Chat.');
      if (await this.verifyTemporaryChat()) {
        await verifySelection();
        this.temporaryChatRequired = true;
        return;
      }
      let sawInactiveState = await this.locatorExists(config.inactiveWhen);
      for (const step of config.activationSteps) {
        await this.executeClickStep(step, abortSignal);
        if (!sawInactiveState) sawInactiveState = await this.locatorExists(config.inactiveWhen);
      }
      if (!sawInactiveState && !await this.verifyTemporaryChat()) {
        throw new Error('[TEMPORARY_CHAT_UNAVAILABLE] The provider did not expose Temporary Chat for this account.');
      }
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (abortSignal?.aborted) throw Object.assign(new Error('Request cancelled.'), { name: 'AbortError' });
        if (await this.verifyTemporaryChat()) {
          await verifySelection();
          this.temporaryChatRequired = true;
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 125));
      }
      throw new Error('[TEMPORARY_CHAT_VERIFICATION_FAILED] The provider did not confirm that Temporary Chat is active.');
    } finally {
      release();
    }
  }

  private async waitForPageReady(timeoutMs: number): Promise<void> {
    if (!this.webContents || this.webContents.isDestroyed() || !this.webContents.isLoading()) return;
    await new Promise<void>(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      this.webContents!.once('did-finish-load', finish);
      setTimeout(finish, timeoutMs);
    });
  }

  private async locatorExists(locator: RecipeElementLocator): Promise<boolean> {
    return await this.executeScript<boolean>(`
      (function() {
        const locator = ${JSON.stringify(locator)};
        const normalize = value => String(value || '').replace(/\\s+/g, ' ').trim().toLocaleLowerCase();
        const names = (Array.isArray(locator.name) ? locator.name : locator.name ? [locator.name] : []).map(normalize);
        const implicitRole = el => el.getAttribute('role') || (el.tagName === 'BUTTON' ? 'button' : /^H[1-6]$/.test(el.tagName) ? 'heading' : '');
        const accessibleNames = el => [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].filter(Boolean).map(normalize);
        const nameMatches = value => locator.nameMatch === 'contains' ? names.some(name => value.includes(name)) : names.includes(value);
        const visible = el => { const style = getComputedStyle(el); const rect = el.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0 && rect.width > 0 && rect.height > 0; };
        const selectors = Array.isArray(locator.selectors) ? locator.selectors : locator.selectors ? [locator.selectors] : [];
        const candidates = selectors.flatMap(selector => { try { return Array.from(queryAll(document, selector)); } catch { return []; } });
        if (!selectors.length) candidates.push(...Array.from(queryAll(document, locator.role === 'button' ? 'button,[role="button"]' : locator.role === 'heading' ? 'h1,h2,h3,h4,h5,h6,[role="heading"]' : '[role]')));
        return [...new Set(candidates)].filter(el => (!locator.role || normalize(implicitRole(el)) === normalize(locator.role)) && (!names.length || accessibleNames(el).some(nameMatches)) && visible(el)).length === 1;
      })()
    `).catch(() => false);
  }

  private async executeClickStep(step: RecipeClickStep, abortSignal?: AbortSignal): Promise<void> {
    try {
      return await this.executeAttachmentRevealStep(step, abortSignal);
    } catch (error: any) {
      const message = String(error?.message || '');
      if (message.includes('ambiguous')) throw new Error('[TEMPORARY_CHAT_ACTIVATION_AMBIGUOUS] More than one provider control matched the Temporary Chat activation step.');
      if (message.includes('not found')) {
        const names = Array.isArray(step.target.name) ? step.target.name : [step.target.name];
        const control = names.filter(Boolean).join(' / ') || 'configured control';
        throw new Error(`[TEMPORARY_CHAT_ACTIVATION_MISSING] The provider Temporary Chat activation control was not found (${control}).`);
      }
      throw error;
    }
  }

  async checkAuthStatus(): Promise<boolean> {
    try {
      const authCfg = this.recipe.auth;
      let webContents = this.getWebContents();
      if (!webContents || webContents.isDestroyed()) {
        const { globalSessionManager } = await import('./sessionManager.js');
        webContents = globalSessionManager.getWebContents(this.providerId);
      }

      // 1. Authoritative DOM inspection if WebContents is active
      if (webContents && !webContents.isDestroyed()) {
        const currentUrl = (webContents.getURL() || '').toLowerCase();
        if (authCfg?.requireLoggedInSelector) {
          try {
            if (new URL(currentUrl).origin !== new URL(this.url).origin) return false;
          } catch { return false; }
        }

        if (authCfg?.loginUrls && authCfg.loginUrls.length > 0) {
          const isExplicitLoginUrl = authCfg.loginUrls.some((u) => currentUrl.includes(u.toLowerCase()));
          if (isExplicitLoginUrl) {
            return false;
          }
        }

        const domResult = await this.executeScript<boolean | null>(`
          (function() {
            try {
              // 1. Client bootstrap verification (e.g. ChatGPT JSON state)
              const bootstrapSel = ${JSON.stringify(authCfg?.clientBootstrapSelector || null)};
              if (bootstrapSel) {
                const bEl = queryOne(document, bootstrapSel);
                if (bEl && bEl.textContent) {
                  try {
                    const data = JSON.parse(bEl.textContent);
                    if (data && (data.authStatus === 'logged_in' || (data.session && data.session.user) || data.accessToken)) {
                      return true;
                    }
                    if (data && (data.authStatus === 'logged_out' || data.authStatus === 'unauthenticated')) {
                      return false;
                    }
                  } catch (e) {}
                }
              }

              // 2. Explicit logged-out markers
              const loggedOutSel = ${JSON.stringify(toCombinedCssSelector(authCfg?.loggedOutSelector || null))};
              if (loggedOutSel) {
                const hasLoggedOutEl = Array.from(queryAll(document, loggedOutSel)).some(element => {
                  const style = getComputedStyle(element);
                  return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
                });
                if (hasLoggedOutEl) return false;
              }

              const loggedOutTexts = ${JSON.stringify(authCfg?.loggedOutTextPatterns || [])};
              if (loggedOutTexts.length > 0 && document.body) {
                const bodyText = document.body.innerText || '';
                for (const pattern of loggedOutTexts) {
                  if (bodyText.includes(pattern)) return false;
                }
              }

              // 3. Explicit logged-in markers
              const loggedInSel = ${JSON.stringify(toCombinedCssSelector(authCfg?.loggedInSelector || null))};
              if (loggedInSel && Array.from(queryAll(document, loggedInSel)).some(element => {
                const style = getComputedStyle(element);
                return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
              })) {
                return true;
              }

              // Gemini keeps the signed-in account link in its collapsed
              // sidebar even when it hides the visible avatar.
              if (${JSON.stringify(this.providerId === 'gemini')} &&
                  queryOne(document, 'a[href^="https://accounts.google.com/SignOutOptions?"][aria-label^="Google Account:" i]')) {
                return true;
              }

              if (${JSON.stringify(authCfg?.requireLoggedInSelector === true)}) return false;

              // 4. Default check: is the input prompt present?
              const inputSel = ${JSON.stringify(toCombinedCssSelector(this.recipe.selectors.inputPrompt))};
              if (inputSel && !!queryOne(document, inputSel)) {
                return true;
              }

              return null;
            } catch (e) {
              return null;
            }
          })()
        `);

        if (domResult === true) return true;
        if (domResult === false) return false;
      }

      if (authCfg?.requireLoggedInSelector) return false;

      // 2. Partition cookies check
      const sess = session.fromPartition(this.getActivePartition());
      if (sess) {
        const nowSec = Date.now() / 1000;
        const cookies = await sess.cookies.get({}).catch(() => []);
        if (cookies && cookies.length > 0) {
          if (authCfg?.authCookies && authCfg.authCookies.length > 0) {
            const validAuthCookies = cookies.filter((c: any) => {
              const isNotExpired = !c.expirationDate || c.expirationDate > nowSec;
              if (!isNotExpired) return false;

              if (authCfg.cookieDomains && authCfg.cookieDomains.length > 0) {
                const matchesDomain = authCfg.cookieDomains.some((d) => c.domain && c.domain.includes(d));
                if (!matchesDomain) return false;
              }

              if (authCfg.excludeCookieDomains && authCfg.excludeCookieDomains.length > 0) {
                const isExcluded = authCfg.excludeCookieDomains.some((d) => c.domain && c.domain.includes(d));
                if (isExcluded) return false;
              }

              const minLen = authCfg.minCookieLength ?? 15;
              const val = typeof c.value === 'string' ? c.value : '';
              return val.length >= minLen && val !== 'deleted' && val !== 'null';
            });

            if (authCfg.requireAllCookies) {
              const matchedNames = new Set(validAuthCookies.map((c: any) => c.name));
              return authCfg.authCookies.every((name) => matchedNames.has(name));
            } else {
              return validAuthCookies.some((c: any) =>
                authCfg.authCookies!.some((target) => c.name === target || c.name.startsWith(target + '.'))
              );
            }
          }

          // Fallback heuristic for custom recipes without explicit auth cookie list
          const hasAuth = cookies.some((c: any) =>
            (
              c.name.includes('session') ||
              c.name.includes('token') ||
              c.name.includes('auth') ||
              c.name.includes('id') ||
              c.name.includes('user')
            ) && typeof c.value === 'string' && c.value.length > 8
          );
          if (hasAuth || cookies.length >= 3) {
            return true;
          }
        }
      }

      return false;
    } catch {
      return false;
    }
  }

  /**
   * Waits for provider hydration when DOM-verified sign-in (`requireLoggedInSelector`)
   * is enabled. Returns immediately if already authenticated or if an explicit
   * sign-in/off-origin redirect is observed.
   */
  public async waitForAuthStatus(timeoutMs = 6_000, abortSignal?: AbortSignal): Promise<boolean> {
    if (await this.checkAuthStatus()) return true;
    if (!this.recipe.auth?.requireLoggedInSelector) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (abortSignal?.aborted) {
        throw Object.assign(new Error('Request cancelled.'), { name: 'AbortError' });
      }
      const view = this.getWebContents();
      if (!view || view.isDestroyed()) return false;
      const currentUrl = (view.getURL() || '').toLowerCase();
      try {
        if (new URL(currentUrl).origin !== new URL(this.url).origin) return false;
      } catch {
        return false;
      }
      if (this.recipe.auth.loginUrls?.some(u => currentUrl.includes(u.toLowerCase()))) return false;
      await new Promise(resolve => setTimeout(resolve, 250));
      if (await this.checkAuthStatus()) return true;
    }
    return false;
  }

  async checkRateLimit(): Promise<{ isRateLimited: boolean; reason?: string }> {
    const rateCfg = this.recipe.rateLimit;
    const defaultPatterns = [
      "Rate limit reached",
      "Too many requests",
      "Quota exceeded",
      "You've reached your limit",
      "Rate limit exceeded",
      "Please try again later",
      "Claude is at capacity right now",
      "You have run out of Grok queries",
      "run out of Grok",
      "โควต้าเต็ม",
      "กรุณารอสักครู่"
    ];
    const activePatterns = rateCfg?.textPatterns && rateCfg.textPatterns.length > 0
      ? [...rateCfg.textPatterns, ...defaultPatterns]
      : defaultPatterns;

    try {
      return await this.executeScript<{ isRateLimited: boolean; reason?: string }>(`
        (function() {
          const bodyText = (${providerNoticeText.toString()})();
          const patterns = ${JSON.stringify(activePatterns)};
          for (const p of patterns) {
            if (bodyText.includes(p)) {
              return { isRateLimited: true, reason: p };
            }
          }
          const selector = ${JSON.stringify(rateCfg?.selector || '[role="alert"], [data-testid="request-error-banner"], .alert-error, .text-red-500')};
          const errorAlert = queryOne(document, selector);
          if (errorAlert && (errorAlert.textContent || '').length > 0) {
            const text = errorAlert.textContent.trim().slice(0, 100);
            if (text.toLowerCase().includes('limit') || text.includes('429') || text.toLowerCase().includes('quota')) {
              return { isRateLimited: true, reason: text };
            }
          }
          return { isRateLimited: false };
        })()
      `);
    } catch {
      return { isRateLimited: false };
    }
  }

  async executePrompt(
    prompt: string,
    mode: TaskMode,
    project?: ProjectMetadata,
    onChunk?: (chunk: string) => void,
    abortSignal?: AbortSignal,
    attachments: readonly StagedAttachment[] = [],
    mediaSettings: MediaSettings = {},
    mediaModel?: string,
    onSubmitted?: () => void,
    selectMediaModel?: () => Promise<void>
  ): Promise<ProviderAdapterResult> {
    // 1. Ensure WebContents is active
    if (!this.webContents || this.webContents.isDestroyed()) {
      if (this.temporaryChatRequired) {
        throw new Error('[TEMPORARY_CHAT_ENDED] Temporary Chat browser view is unavailable. Start a new Temporary Chat.');
      }
      const { globalSessionManager } = await import('./sessionManager.js');
      this.webContents = await globalSessionManager.ensureWebContents(this.providerId);
    }

    const contents = this.webContents!;
    const wasThrottled = contents.getBackgroundThrottling?.();
    try {
      // Active hidden requests still need provider timers, visibility events and
      // media metadata. Restore the original idle policy on every exit path.
      if (wasThrottled) contents.setBackgroundThrottling(false);
      return await this.executePromptInView(prompt, mode, project, onChunk, abortSignal, attachments, mediaSettings, mediaModel, onSubmitted, selectMediaModel);
    } finally {
      try {
        if (wasThrottled && !contents.isDestroyed()) contents.setBackgroundThrottling(true);
      } catch { /* A closing view must not replace an already determined result. */ }
    }
  }

  private async executePromptInView(
    prompt: string,
    mode: TaskMode,
    project?: ProjectMetadata,
    onChunk?: (chunk: string) => void,
    abortSignal?: AbortSignal,
    attachments: readonly StagedAttachment[] = [],
    mediaSettings: MediaSettings = {},
    mediaModel?: string,
    onSubmitted?: () => void,
    selectMediaModel?: () => Promise<void>
  ): Promise<ProviderAdapterResult> {
    const contents = this.webContents;
    if (!contents || contents.isDestroyed()) throw new Error('Provider browser view is unavailable.');
    if (this.temporaryChatRequired && !await this.verifyTemporaryChat()) {
      throw new Error('[TEMPORARY_CHAT_ENDED] The provider no longer confirms that this conversation is temporary. Start a new Temporary Chat.');
    }

    const modeKey = (mode === 'general' || mode === 'writing' || mode === 'coding' ? 'text' : mode) as keyof RecipeModes;
    const modeConfig = this.recipe.response?.modes?.[modeKey];

    // 2. Ensure page is loaded (navigating to mode-specific pageUrl if present)
    const baseEntryUrl = this.url;
    let targetUrl = baseEntryUrl;
    if (modeConfig?.pageUrl) {
      if (modeConfig.pageUrl.startsWith('http://') || modeConfig.pageUrl.startsWith('https://')) {
        targetUrl = modeConfig.pageUrl;
      } else {
        try {
          targetUrl = new URL(modeConfig.pageUrl, baseEntryUrl).toString();
        } catch {
          targetUrl = baseEntryUrl;
        }
      }
    }

    if (targetUrl) {
      try {
        const curUrl = contents.getURL();
        if (!curUrl || curUrl === 'about:blank' || (modeConfig?.pageUrl && !curUrl.includes(modeConfig.pageUrl))) {
          await contents.loadURL(targetUrl);
          await new Promise((r) => setTimeout(r, 1500));
        }
      } catch {}
    }

    const isAuth = this.recipe.auth?.requireLoggedInSelector
      ? await this.waitForAuthStatus(6_000, abortSignal)
      : await this.checkAuthStatus();
    if (!isAuth) {
      const currentUrl = (contents.getURL() || '').toLowerCase();
      if (currentUrl.includes('/sorry/')) {
        throw new Error(`[PROVIDER_ACTION_REQUIRED] ${this.name} requested a browser verification check. Open the provider drawer to complete it.`);
      }
      throw new Error(`Custom provider "${this.name}" is not authenticated. Please open the provider drawer to log in or sync cookies.`);
    }

    const rateStatus = await this.checkRateLimit();
    if (rateStatus.isRateLimited) {
      throw new Error(`Provider "${this.name}" is rate limited: ${rateStatus.reason}`);
    }

    // 3. Recover from stranded routes if defined (e.g. /projects or /settings)
    if (this.recipe.resetUrlPatterns && this.recipe.resetUrlPatterns.length > 0) {
      try {
        const curPath = await this.executeScript<string>(`window.location.pathname`).catch(() => '');
        for (const resetRule of this.recipe.resetUrlPatterns) {
          if (curPath && curPath.startsWith(resetRule.pattern)) {
            const redirectUrl = resetRule.redirectTo.startsWith('http')
              ? resetRule.redirectTo
              : new URL(resetRule.redirectTo, this.url).toString();
            await contents.loadURL(redirectUrl);
            await new Promise((r) => setTimeout(r, 600));
            break;
          }
        }
      } catch {}
    }

    const upload = modeConfig?.inputAttachments;
    const resolvedSettings = ['image', 'video', 'music'].includes(mode)
      ? resolveMediaSettings(this.recipe, mode as MediaMode, { settings: mediaSettings }, mediaModel) : {};
    const grokEditor = '[contenteditable="true"][aria-label="Message Grok"]';
    const grokMention = '.node-mention[data-mention-flow="text"][contenteditable="false"]';
    const grokMediaMarker = { scope: grokEditor, selectors: grokMention, name: 'Image and Video' };
    const grokMedia = this.providerId === 'grok' && modeConfig?.pageUrl === '/imagine' &&
      (mode === 'image' || mode === 'video');
    let grokMediaChat = false;
    if (grokMedia) {
      const inspect = (locator: Parameters<typeof inspectMediaControl>[1]) =>
        inspectMediaControl(code => this.executeScript(code), locator, false, false, this.recipe.openShadowDom);
      const deadline = Date.now() + 5_000;
      do {
        if (abortSignal?.aborted) throw Object.assign(new Error('Media setup cancelled.'), { name: 'AbortError' });
        grokMediaChat = await inspect(grokMediaMarker);
        if (grokMediaChat || await inspect({ selectors: '[role="group"][aria-label="Generation mode"]' })) break;
        await new Promise(resolve => setTimeout(resolve, 150));
      } while (Date.now() < deadline);
    }
    const generation: RecipeGeneration | undefined = grokMediaChat ? {
      strategy: 'prompt',
      readyWhen: grokMediaMarker,
      promptInstruction: mode === 'video'
        ? `Generate a video. Requested output: ${resolvedSettings.aspect_ratio} aspect ratio, ${resolvedSettings.duration_seconds} seconds, ${resolvedSettings.resolution}, ${resolvedSettings.sound ? 'with sound' : 'without sound'}.`
        : `Generate an image with a ${resolvedSettings.aspect_ratio} aspect ratio.`,
      activationSteps: [],
      settings: [],
    } : modeConfig?.generation;
    const verifyMedia = generation
      ? await applyMediaControls(generation, grokMediaChat ? {} : resolvedSettings, code => this.executeScript(code), abortSignal, () => { this.webContents?.sendInputEvent({ type: 'keyDown', keyCode: 'ESC' }); this.webContents?.sendInputEvent({ type: 'keyUp', keyCode: 'ESC' }); }, this.recipe.openShadowDom)
        .catch(async error => {
          if (!grokMedia || error?.name === 'AbortError' || !error?.message?.startsWith('[MEDIA_SETTINGS_FAILED]')) throw error;
          const diagnostic = await this.executeScript<string>(`(() => {
            const path = location.pathname;
            const surface = path === '/' ? 'home' : path.startsWith('/imagine') ? 'Imagine' : 'other';
            const editor = document.querySelector(${JSON.stringify(grokEditor)});
            const mention = [...(editor?.querySelectorAll(${JSON.stringify(grokMention)}) || [])]
              .some(node => node.textContent.trim() === 'Image and Video');
            const radios = !!document.querySelector('[role="group"][aria-label="Generation mode"]');
            return 'Surface: ' + surface + ', chat editor: ' + !!editor + ', media mention: ' + mention + ', legacy controls: ' + radios + '.';
          })()`).catch(() => '');
          throw diagnostic ? new Error(error.message + ' ' + diagnostic, { cause: error }) : error;
        })
      : undefined;
    let attached = false;
    let submitted = false;
    const submission = modeConfig?.submission;
    const verifyTextSubmission = modeKey === 'text' && submission?.method === 'button';
    let submittedDraftProbe: string | undefined;
    let submissionUrl: string | undefined;
    let draftAfterClick: string | undefined;
    let excludedMediaUrls: string[] | undefined;
    let previousResponse: DomInspectionResult | undefined;
    const editorGuard = modeConfig?.generation?.activationMarker === 'empty-composer'
      ? 'data-transgentic-editor-' + randomUUID() : undefined;
    try {
      if (this.temporaryChatRequired && !await this.verifyTemporaryChat()) {
        throw new Error('[TEMPORARY_CHAT_VERIFICATION_FAILED] Temporary Chat verification was lost before attachments or prompt entry.');
      }
      if (selectMediaModel) {
        await selectMediaModel();
        await verifyMedia?.();
      }

      if (attachments.length) {
        if (!upload) throw new Error(`Provider "${this.name}" does not declare attachment upload support for ${mode} mode.`);
        const unsupported = attachments.find(file => {
          const mimeAccepted = !upload.acceptedMimeTypes?.length || upload.acceptedMimeTypes.some(pattern => pattern === file.mimeType || (pattern.endsWith('/*') && file.mimeType.startsWith(pattern.slice(0, -1))));
          return !upload.acceptedKinds.includes(file.kind) || !mimeAccepted;
        });
        if (unsupported) throw new Error(`Provider "${this.name}" does not accept ${unsupported.mimeType} attachments in ${mode} mode.`);
        if (!upload.multiple && attachments.length > 1) throw new Error(`Provider "${this.name}" accepts only one attachment in ${mode} mode.`);
        attached = true;
        await this.attachFiles(upload, attachments, abortSignal);
      }

      if (this.temporaryChatRequired && !await this.verifyTemporaryChat()) {
        throw new Error('[TEMPORARY_CHAT_VERIFICATION_FAILED] Temporary Chat verification was lost before prompt entry.');
      }

      // Dispatch only after every attachment is present and ready.
      await verifyMedia?.();
      const submittedPrompt = mediaGenerationPrompt(generation, prompt);
      const rawInput = grokMediaChat ? grokEditor : modeConfig?.inputSelector || this.recipe.selectors.inputPrompt;
      const inputSelector = toCombinedCssSelector(rawInput);
      if (editorGuard) {
        const marked = await this.executeScript<boolean>(`(() => {
          const editor = ${InputDispatcher.getInputTargetScript(inputSelector)};
          if (!editor) return false;
          editor.setAttribute(${JSON.stringify(editorGuard)}, '');
          return true;
        })()`);
        if (!marked) throw new Error('[MEDIA_SETTINGS_FAILED] The verified composer is unavailable.');
      }
      const imagePill = grokMediaChat ? grokMention : this.recipe.id === 'chatgpt' && mode === 'image'
        ? toCombinedCssSelector(modeConfig?.generation?.activeWhen?.selectors)
        : '';
      const inputResult = attachments.length && upload?.preserveInComposer
        ? await this.dispatchPromptPreservingAttachments(inputSelector, submittedPrompt, toCombinedCssSelector(upload.preserveInComposer), attachments.length)
        : imagePill
        ? await this.dispatchPromptAfterModeMarker(inputSelector, grokMediaChat ? ` ${submittedPrompt}` : submittedPrompt, imagePill)
        : await this.dispatchRealisticInput(inputSelector, submittedPrompt);
      if (!inputResult?.success) throw new Error(`Failed to inject prompt into "${this.name}": ${inputResult?.error || 'Target input not found'}`);
      await new Promise((r) => setTimeout(r, 250));

      if (this.temporaryChatRequired && !await this.verifyTemporaryChat()) {
        throw new Error('[TEMPORARY_CHAT_VERIFICATION_FAILED] Temporary Chat verification was lost before submission.');
      }

      await verifyMedia?.(true);
      const prior = await this.executeScript<DomInspectionResult>(DomObserver.getInspectionScript(this.providerId, mode, this.recipe, [], false));
      previousResponse = prior;
      if (verifyMedia || attachments.length) {
        const existing = await this.executeScript<string[]>(`Array.from(queryAll(document, 'img,video,audio,source')).flatMap(el => [el.src, el.currentSrc, el.getAttribute('src')]).filter(Boolean)`);
        excludedMediaUrls = [...existing, ...(prior.mediaUrl ? [prior.mediaUrl] : [])];
      }
      const rawSubmit = grokMediaChat ? this.recipe.selectors.submitButton : modeConfig?.submitSelector || this.recipe.selectors.submitButton;
      const submitSelector = toCombinedCssSelector(rawSubmit);
      if (attachments.length && upload?.preserveInComposer && !await this.verifyInlineAttachmentPrompt(
        inputSelector, submittedPrompt, toCombinedCssSelector(upload.preserveInComposer), attachments.length,
      )) throw new Error('Inline attachments or prompt changed before submission.');
      if (imagePill && !await this.verifyModeMarkerDraft(inputSelector, submittedPrompt, imagePill)) {
        throw new Error('Media composer or draft changed before submission.');
      }
      if (editorGuard && attachments.length) {
        const readySelector = upload?.ready && toCombinedCssSelector(upload.ready);
        const referencesIntact = readySelector && await this.executeScript<boolean>(`queryAll(document, ${JSON.stringify(readySelector)}).filter(el => el.getClientRects().length > 0).length === ${attachments.length}`);
        if (!referencesIntact) throw new Error('[MEDIA_SETTINGS_FAILED] The media composer lost its reference attachments before submission.');
      }
      if (editorGuard) {
        const intact = await this.executeScript<boolean>(`(() => {
          const editor = ${InputDispatcher.getInputTargetScript(inputSelector)};
          // Rich-text editors can render paragraph breaks as multiple newlines.
          const normalize = text => String(text ?? '').replace(/\\r\\n?/g, '\\n')
            .replace(/\\u00a0/g, ' ').replace(/ *\\n(?: *\\n)* */g, '\\n').trim();
          return !!editor?.hasAttribute(${JSON.stringify(editorGuard)}) &&
            normalize(editor.value ?? editor.innerText ?? editor.textContent) === normalize(${JSON.stringify(submittedPrompt)});
        })()`);
        if (!intact) throw new Error('[MEDIA_SETTINGS_FAILED] The verified composer or draft changed before submission.');
      }
      // A shadow composer can render an attachment chip before its upload
      // finishes and only expose Submit once the upload is usable.
      const waitForAttachmentSubmit = Boolean(attachments.length && this.recipe.openShadowDom);
      const requireSendButton = submission?.method === 'button';
      if (verifyTextSubmission) {
        const composer = await this.getEffectiveSelector('inputPrompt', inputSelector);
        const expectedDigest = createHash('sha256').update(submittedPrompt.trim()).digest('hex');
        submittedDraftProbe = `(async () => {
          const editor = ${InputDispatcher.getInputTargetScript(composer)};
          if (!editor) return 'unavailable';
          const draft = (editor.value ?? editor.innerText ?? editor.textContent ?? '').trim();
          if (!draft) return 'empty';
          const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(draft));
          const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
          return digest === ${JSON.stringify(expectedDigest)} ? 'unchanged' : 'changed';
        })()`;
        if (await this.executeScript<string>(submittedDraftProbe) !== 'unchanged') {
          throw new Error('[WEBVIEW_INPUT_UNAVAILABLE] The composed prompt changed before submission.');
        }
        submissionUrl = contents.getURL();
      }
      const recipeTimeout = submission?.readyTimeoutMs ?? (requireSendButton ? 8_000 : undefined);
      const submitTimeout = waitForAttachmentSubmit ? Math.max(15_000, recipeTimeout ?? 0) : recipeTimeout;
      const submitResult = await this.dispatchRealisticSubmit(
        submitSelector, inputSelector, undefined, Boolean(verifyMedia) || waitForAttachmentSubmit || requireSendButton, () => {
          if (abortSignal?.aborted) {
            throw Object.assign(new Error('Request cancelled before submission.'), { name: 'AbortError' });
          }
          onSubmitted?.();
          submitted = true;
        }, submitTimeout, abortSignal, submission?.activation,
      );
      if (!submitResult?.success) throw new Error(`Failed to submit prompt to "${this.name}": ${submitResult?.error || 'No actionable submit control'}`);
      submitted = true;
    } catch (error) {
      if (attached && !submitted) await this.clearAttachedFiles(upload).catch(() => {});
      throw error;
    } finally {
      if (editorGuard) {
        await this.executeScript(`queryOne(document, ${JSON.stringify('[' + editorGuard + ']')})?.removeAttribute(${JSON.stringify(editorGuard)})`).catch(() => {});
      }
    }

    // Short buffer for page to register submission and begin streaming
    await new Promise((r) => setTimeout(r, 600));
    if (submittedDraftProbe) {
      draftAfterClick = await this.executeScript<string>(submittedDraftProbe).catch(() => 'unavailable');
    }

    if (this.temporaryChatRequired && !await this.verifyTemporaryChat()) {
      throw new Error('[TEMPORARY_CHAT_SUBMISSION_UNCERTAIN] The prompt may have been submitted, but the provider no longer confirms Temporary Chat. It was not retried elsewhere.');
    }

    // 5. Polling with dynamic timeout budget
    try {
      const result = await this.pollGeneration({
        mode, metadata: project, onChunk, abortSignal, excludedMediaUrls, previousResponse,
        grokChatImage: grokMediaChat && mode === 'image',
        ...(grokMedia && mode === 'image' && attachments.length
          ? { referenceImageHashes: attachments.map(file => file.sha256) } : {}),
        ...(verifyTextSubmission ? { responseStartTimeoutMs: 45_000 } : {}),
      });
      if (this.temporaryChatRequired && !await this.verifyTemporaryChat()) {
        throw new Error('[TEMPORARY_CHAT_SUBMISSION_UNCERTAIN] The provider response completed after Temporary Chat verification was lost. It was not retried elsewhere.');
      }
      return result;
    } catch (error: any) {
      if (error?.name === 'AbortError') throw error;
      if (String(error?.message || '').startsWith('[PROVIDER_GENERATION_FAILED]')) throw error;
      if (this.temporaryChatRequired && !String(error?.message || '').includes('[TEMPORARY_CHAT_')) {
        throw new Error(`[TEMPORARY_CHAT_SUBMISSION_UNCERTAIN] The prompt may have been submitted, and the response could not be completed: ${error?.message || 'unknown provider error'}`);
      }
      if (!this.temporaryChatRequired) {
        const draftAtFailure = submittedDraftProbe
          ? await this.executeScript<string>(submittedDraftProbe).catch(() => 'unavailable')
          : undefined;
        const state = draftAtFailure
          ? ` Composer after click: ${draftAfterClick}; at failure: ${draftAtFailure}; navigation observed: ${!contents.isDestroyed() && contents.getURL() !== submissionUrl}.`
          : '';
        throw new Error(`[WEBVIEW_SUBMISSION_UNCERTAIN] The prompt may have been submitted, and the response could not be completed: ${error?.message || 'unknown provider error'}${state}`);
      }
      throw error;
    }
  }

  private async dispatchPromptPreservingAttachments(
    selector: string, prompt: string, markerSelector: string, expectedCount: number,
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.webContents || this.webContents.isDestroyed()) return { success: false, error: 'Composer is unavailable.' };
    const inspect = inlineAttachmentInspectionScript(selector, markerSelector, expectedCount);
    const state = await this.executeScript<string>(`(() => {
      ${inspect}
      if (text === ${JSON.stringify(prompt.trim())}) return 'already-entered';
      if (text) return 'occupied';
      editor.focus();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      const selection = editor.getRootNode().getSelection?.() || window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return editor.getRootNode().activeElement === editor ? 'ready' : 'not-focused';
    })()`);
    if (state === 'already-entered') return { success: true };
    if (state !== 'ready') return { success: false, error: `Inline attachment composer is not ready (${state}).` };
    await this.webContents.insertText(prompt);
    const verified = await this.executeScript<string>(`(() => {
      ${inspect}
      return text === ${JSON.stringify(prompt.trim())} ? 'preserved' : 'prompt-mismatch';
    })()`);
    return verified === 'preserved'
      ? { success: true }
      : { success: false, error: `Inline attachments or prompt were lost (${verified}).` };
  }

  private async verifyInlineAttachmentPrompt(selector: string, prompt: string, markerSelector: string, expectedCount: number): Promise<boolean> {
    const state = await this.executeScript<string>(`(() => {
      ${inlineAttachmentInspectionScript(selector, markerSelector, expectedCount)}
      return text === ${JSON.stringify(prompt.trim())} ? 'preserved' : 'prompt-mismatch';
    })()`);
    return state === 'preserved';
  }

  /** Rich-text paragraphs can contribute extra visual newlines to innerText. */
  private modeMarkerDraftNormalizationScript(): string {
    return `const normalize = text => String(text || '').replace(/\\r\\n?/g, '\\n')
      .replace(/\\u00a0/g, ' ').replace(/ *\\n(?: *\\n)* */g, '\\n').trim();
      const readDraft = (text, label) => {
        const full = normalize(text);
        const prefix = normalize(label);
        return prefix && full.startsWith(prefix) ? normalize(full.slice(prefix.length)) : full;
      };
      const drafts = (editor, control) => {
        const placeholderSelector = '.ProseMirror-widget[aria-hidden="true"]';
        if (editor.querySelectorAll?.(placeholderSelector).length) {
          const copy = editor.cloneNode(true);
          copy.querySelectorAll(placeholderSelector).forEach(el => el.remove());
          return [readDraft(copy.textContent, control.textContent)];
        }
        return [
          readDraft(editor.innerText, control.innerText),
          readDraft(editor.textContent, control.textContent),
        ];
      };`;
  }

  private async dispatchPromptAfterModeMarker(selector: string, prompt: string, pillSelector: string): Promise<{ success: boolean; error?: string }> {
    if (!this.webContents || this.webContents.isDestroyed()) {
      return { success: false, error: 'Media composer is unavailable.' };
    }

    const focusState = await this.executeScript<string>(`(() => {
      const editor = [...queryAll(document, ${JSON.stringify(selector)})].find(el => {
        const rect = el.getBoundingClientRect();
        return el.isContentEditable && rect.width > 0 && rect.height > 0 && el.querySelector(${JSON.stringify(pillSelector)});
      });
      const pill = editor?.querySelector(${JSON.stringify(pillSelector)});
      if (!editor || !pill) return 'missing';
      const inlineControl = pill.closest('[contenteditable="false"]') || pill;
      ${this.modeMarkerDraftNormalizationScript()}
      const [existingPrompt, plainDraft] = drafts(editor, inlineControl);
      const expected = normalize(${JSON.stringify(prompt)});
      if (existingPrompt === expected || plainDraft === expected) return 'already-entered';
      if (existingPrompt) return 'occupied:' + existingPrompt.length;
      editor.focus();
      const range = document.createRange();
      range.setStartAfter(inlineControl);
      range.collapse(true);
      const selection = editor.getRootNode().getSelection?.() || window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return editor.getRootNode().activeElement === editor ? 'ready' : 'not-focused';
    })()`);
    if (focusState === 'already-entered') return { success: true };
    if (focusState !== 'ready') return { success: false, error: `The selected media composer was not ready (${focusState}).` };

    // The media mode marker is inline and non-editable. Replacing the editor's whole
    // selection would erase it, so insert text after the pill and verify both.
    await this.webContents.insertText(prompt);
    for (let attempt = 0; attempt < 8; attempt++) {
      if (await this.verifyModeMarkerDraft(selector, prompt, pillSelector)) return { success: true };
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return { success: false, error: 'The provider did not retain the media mode and complete prompt after entry.' };
  }

  private async verifyModeMarkerDraft(selector: string, prompt: string, pillSelector: string): Promise<boolean> {
    return this.executeScript<boolean>(`(() => {
      const editors = [...queryAll(document, ${JSON.stringify(selector)})].filter(editor =>
        editor.isContentEditable && editor.getClientRects().length &&
        editor.querySelector(${JSON.stringify(pillSelector)})?.getClientRects().length);
      if (editors.length !== 1) return false;
      const editor = editors[0];
      const pill = editor.querySelector(${JSON.stringify(pillSelector)});
      const inlineControl = pill.closest('[contenteditable="false"]') || pill;
      ${this.modeMarkerDraftNormalizationScript()}
      const expected = normalize(${JSON.stringify(prompt)});
      return drafts(editor, inlineControl).includes(expected);
    })()`);
  }

  private async attachFiles(upload: NonNullable<RecipeModes[keyof RecipeModes]>['inputAttachments'], attachments: readonly StagedAttachment[], abortSignal?: AbortSignal): Promise<void> {
    if (!upload || !this.webContents) throw new Error('Attachment upload controls are unavailable.');
    // Providers can expose separate native inputs for documents and media. Wait
    // for each completed batch before adding the next one to the same composer.
    const batches = new Map<string, StagedAttachment[]>();
    for (const attachment of attachments) {
      const batch = batches.get(attachment.kind) ?? [];
      batch.push(attachment);
      batches.set(attachment.kind, batch);
    }
    // Keep a single batch when the declared native input accepts every file.
    let acceptsCombinedBatch = false;
    if (batches.size > 1 && upload.ready) {
      const debuggerApi = this.webContents.debugger;
      const attachedHere = !debuggerApi.isAttached();
      try {
        if (attachedHere) debuggerApi.attach('1.3');
        acceptsCombinedBatch = Boolean((await this.findDeclaredFileInput(debuggerApi, upload.fileInput, attachments)).nodeId);
      } finally {
        if (attachedHere && debuggerApi.isAttached()) debuggerApi.detach();
      }
    }
    if (batches.size > 1 && upload.ready && !acceptsCombinedBatch) {
      let expectedCount = 0;
      for (const batch of batches.values()) {
        expectedCount += batch.length;
        await this.attachFileBatch(upload, batch, abortSignal, expectedCount);
      }
      return;
    }
    await this.attachFileBatch(upload, attachments, abortSignal, attachments.length);
  }

  private async attachFileBatch(
    upload: NonNullable<RecipeModes[keyof RecipeModes]>['inputAttachments'],
    attachments: readonly StagedAttachment[],
    abortSignal: AbortSignal | undefined,
    expectedCount: number,
  ): Promise<void> {
    if (!upload || !this.webContents) throw new Error('Attachment upload controls are unavailable.');
    if (abortSignal?.aborted) { const error = new Error('Request cancelled.'); error.name = 'AbortError'; throw error; }
    const debuggerApi = this.webContents.debugger;
    const attachedHere = !debuggerApi.isAttached();
    let chooserBackendNodeId: number | undefined;
    const chooserListener = (_event: unknown, method: string, params: any) => {
      if (method === 'Page.fileChooserOpened' && typeof params?.backendNodeId === 'number') {
        chooserBackendNodeId = params.backendNodeId;
      }
    };
    try {
      if (attachedHere) debuggerApi.attach('1.3');
      if (typeof debuggerApi.on === 'function') debuggerApi.on('message', chooserListener);
      await debuggerApi.sendCommand('Page.enable').catch(() => {});
      await debuggerApi.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});

      let input = await this.findDeclaredFileInput(debuggerApi, upload.fileInput, attachments);
      if (!input.nodeId) {
        const revealSteps: RecipeAttachmentRevealStep[] = upload.revealSteps?.length
          ? upload.revealSteps
          : upload.trigger
            ? [{ action: 'click', target: { selectors: upload.trigger } }]
            : [];
        for (const step of revealSteps) {
          await this.executeAttachmentRevealStep(step, abortSignal);
        }
        if (revealSteps.length && !chooserBackendNodeId) input = await this.waitForDeclaredFileInput(debuggerApi, upload.fileInput, abortSignal, attachments);
      }

      let setFileParams: Record<string, unknown> | undefined;
      if (chooserBackendNodeId) {
        const chooserMatches = await this.backendNodeMatchesFileInput(debuggerApi, chooserBackendNodeId, upload.fileInput);
        if (!chooserMatches) throw new Error(`The file chooser opened by "${this.name}" did not match the declared attachment input.`);
        setFileParams = { backendNodeId: chooserBackendNodeId };
      } else if (input.nodeId) {
        setFileParams = { nodeId: input.nodeId };
      }
      if (!setFileParams) {
        const suffix = input.ambiguous ? ' matched multiple inputs' : ' was not found';
        throw new Error(`Attachment file input${suffix} for "${this.name}".`);
      }
      await debuggerApi.sendCommand('DOM.setFileInputFiles', { ...setFileParams, files: attachments.map(file => file.path) });
    } finally {
      await debuggerApi.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
      if (typeof debuggerApi.removeListener === 'function') debuggerApi.removeListener('message', chooserListener);
      if (attachedHere && debuggerApi.isAttached()) debuggerApi.detach();
    }

    const selector = toCombinedCssSelector(upload.fileInput);
    const readySelector = toCombinedCssSelector(upload.ready);
    // React/Angular uploaders may clear or unmount the input after accepting files.
    // A recipe's completed attachment chips are authoritative in that case.
    const readyScript = `(function() {
      const readySelector = ${JSON.stringify(readySelector)};
      if (readySelector) {
        const visible = [...queryAll(document, readySelector)].filter(element => {
          const style = getComputedStyle(element);
          return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
        });
        return visible.length === ${expectedCount};
      }
      return [...queryAll(document, ${JSON.stringify(selector)})]
        .some(input => input.files && input.files.length === ${attachments.length});
    })()`;
    const stableMs = upload.readyStableMs || 0;
    let readySince: number | undefined;
    const deadline = Date.now() + 15_000 + stableMs;
    while (Date.now() < deadline) {
      if (abortSignal?.aborted) { const error = new Error('Request cancelled.'); error.name = 'AbortError'; throw error; }
      const ready = await this.executeScript<boolean>(readyScript).catch(() => false);
      if (ready) {
        readySince ??= Date.now();
        if (Date.now() - readySince >= stableMs) return;
      } else {
        readySince = undefined;
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    const readyCount = readySelector ? await this.executeScript<number>(`queryAll(document, ${JSON.stringify(readySelector)}).length`).catch(() => 0) : undefined;
    throw new Error(`Provider "${this.name}" did not confirm attachment readiness before submission.${readyCount == null ? '' : ` Expected ${expectedCount} ready attachments, found ${readyCount}.`}`);
  }

  private fileInputAccepts(accept: string | undefined, attachments: readonly StagedAttachment[]): boolean {
    const types = (accept || '').toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
    if (!types.length) return true;
    return attachments.every(file => types.some(type =>
      type === '*/*' || type === file.mimeType.toLowerCase() ||
      (type.endsWith('/*') && file.mimeType.toLowerCase().startsWith(type.slice(0, -1))) ||
      (type.startsWith('.') && file.name.toLowerCase().endsWith(type))));
  }

  private async findDeclaredFileInput(debuggerApi: any, candidate: SelectorCandidate, attachments: readonly StagedAttachment[] = []): Promise<{ nodeId?: number; ambiguous?: boolean }> {
    if (this.recipe.openShadowDom) {
      for (const selector of normalizeSelectorList(candidate)) {
        const { result } = await debuggerApi.sendCommand('Runtime.evaluate', {
          expression: `(() => {
            ${providerQueryScript(true)}
            const inputs = queryAll(document, ${JSON.stringify(selector)})
              .filter(input => input instanceof HTMLInputElement && input.type === 'file' && !input.disabled);
            return inputs.length > 1 ? 'ambiguous' : inputs[0] || null;
          })()`,
        });
        if (result?.value === 'ambiguous') return { ambiguous: true };
        if (!result?.objectId) continue;
        try {
          const { node } = await debuggerApi.sendCommand('DOM.describeNode', { objectId: result.objectId });
          const attributes: string[] = node?.attributes || [];
          const acceptIndex = attributes.findIndex((value, index) => index % 2 === 0 && value === 'accept');
          if (!this.fileInputAccepts(acceptIndex < 0 ? undefined : attributes[acceptIndex + 1], attachments)) continue;
          const { nodeId } = await debuggerApi.sendCommand('DOM.requestNode', { objectId: result.objectId });
          if (nodeId) return { nodeId };
        } finally {
          await debuggerApi.sendCommand('Runtime.releaseObject', { objectId: result.objectId }).catch(() => {});
        }
      }
      return {};
    }
    const documentNode: any = await debuggerApi.sendCommand('DOM.getDocument', { depth: 0, pierce: true });
    let ambiguous = false;
    for (const selector of normalizeSelectorList(candidate)) {
      let queried: any;
      try {
        queried = await debuggerApi.sendCommand('DOM.querySelectorAll', { nodeId: documentNode.root.nodeId, selector });
      } catch {
        const single = await debuggerApi.sendCommand('DOM.querySelector', { nodeId: documentNode.root.nodeId, selector }).catch(() => ({}));
        queried = { nodeIds: single?.nodeId ? [single.nodeId] : [] };
      }
      const usable: number[] = [];
      for (const nodeId of queried?.nodeIds || []) {
        const described: any = await debuggerApi.sendCommand('DOM.describeNode', { nodeId }).catch(() => null);
        const node = described?.node;
        const attrs = Array.isArray(node?.attributes) ? node.attributes : [];
        const attrMap = new Map<string, string>();
        for (let index = 0; index < attrs.length; index += 2) attrMap.set(String(attrs[index]).toLowerCase(), String(attrs[index + 1] ?? ''));
        if (String(node?.nodeName || '').toLowerCase() === 'input' && attrMap.get('type')?.toLowerCase() === 'file' && !attrMap.has('disabled') && this.fileInputAccepts(attrMap.get('accept'), attachments)) usable.push(nodeId);
      }
      if (usable.length === 1) return { nodeId: usable[0] };
      if (usable.length > 1) ambiguous = true;
    }
    return { ambiguous };
  }

  private async waitForDeclaredFileInput(debuggerApi: any, candidate: SelectorCandidate, abortSignal?: AbortSignal, attachments: readonly StagedAttachment[] = []): Promise<{ nodeId?: number; ambiguous?: boolean }> {
    const deadline = Date.now() + 5_000;
    let last: { nodeId?: number; ambiguous?: boolean } = {};
    while (Date.now() < deadline) {
      if (abortSignal?.aborted) { const error = new Error('Request cancelled.'); error.name = 'AbortError'; throw error; }
      last = await this.findDeclaredFileInput(debuggerApi, candidate, attachments);
      if (last.nodeId || last.ambiguous) return last;
      await new Promise(resolve => setTimeout(resolve, 125));
    }
    return last;
  }

  private async backendNodeMatchesFileInput(debuggerApi: any, backendNodeId: number, candidate: SelectorCandidate): Promise<boolean> {
    try {
      const resolved: any = await debuggerApi.sendCommand('DOM.resolveNode', { backendNodeId });
      if (!resolved?.object?.objectId) return false;
      const checked: any = await debuggerApi.sendCommand('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: `function(selectors){return this instanceof HTMLInputElement&&this.type==='file'&&!this.disabled&&selectors.some(selector=>{try{return this.matches(selector)}catch{return false}})}`,
        arguments: [{ value: normalizeSelectorList(candidate) }],
        returnByValue: true,
      });
      return checked?.result?.value === true;
    } catch {
      return false;
    }
  }

  private async executeAttachmentRevealStep(step: RecipeAttachmentRevealStep, abortSignal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (abortSignal?.aborted) { const error = new Error('Request cancelled.'); error.name = 'AbortError'; throw error; }
      const result = await this.executeScript<{ success: boolean; missing?: boolean; ambiguous?: boolean }>(`
        (function() {
          const locator = ${JSON.stringify(step.target)};
          const normalize = value => String(value || '').replace(/\\s+/g, ' ').trim().toLocaleLowerCase();
          const names = (Array.isArray(locator.name) ? locator.name : locator.name ? [locator.name] : []).map(normalize);
          const nameMatches = value => locator.nameMatch === 'contains' ? names.some(name => value.includes(name)) : names.includes(value);
          const implicitRole = el => {
            const explicit = el.getAttribute('role');
            if (explicit) return explicit.toLowerCase();
            if (el.tagName === 'BUTTON') return 'button';
            if (el.tagName === 'A' && el.hasAttribute('href')) return 'link';
            if (el.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes((el.type || '').toLowerCase())) return 'button';
            return '';
          };
          const accessibleNames = el => {
            const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent || '');
            const associated = el.labels ? Array.from(el.labels).map(label => label.textContent || '') : [];
            return [el.getAttribute('aria-label'), el.getAttribute('title'), ...labelledBy, ...associated, el.textContent].filter(Boolean).map(normalize);
          };
          const visible = el => {
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0 && rect.width > 0 && rect.height > 0;
          };
          const selectorCandidates = Array.isArray(locator.selectors) ? locator.selectors : locator.selectors ? [locator.selectors] : [];
          const pools = selectorCandidates.length ? selectorCandidates.map(selector => { try { return Array.from(queryAll(document, selector)); } catch { return []; } }) : [Array.from(queryAll(document, locator.role === 'button' ? 'button,[role="button"]' : '[role="' + CSS.escape(locator.role || '') + '"]'))];
          for (const pool of pools) {
            const matches = pool.filter(el => {
              if (locator.role && implicitRole(el) !== String(locator.role).toLowerCase()) return false;
              if (names.length && !accessibleNames(el).some(nameMatches)) return false;
              return visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
            });
            if (matches.length > 1) return { success: false, ambiguous: true };
            if (matches.length === 1) {
              matches[0].scrollIntoView({ block: 'nearest', inline: 'nearest' });
              // Native menu triggers can open on pointerdown (for example Radix),
              // while ordinary controls use click. Reproduce the menu press first.
              const popup = matches[0].getAttribute('aria-haspopup');
              if (popup === 'menu' || popup === 'true') {
                matches[0].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerType: 'mouse', isPrimary: true }));
                matches[0].dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, buttons: 0, pointerType: 'mouse', isPrimary: true }));
              }
              matches[0].click();
              return { success: true };
            }
          }
          return { success: false, missing: true };
        })()
      `).catch(() => ({ success: false, missing: true } as { success: boolean; missing?: boolean; ambiguous?: boolean }));
      if (result.success) return;
      if (result.ambiguous) throw new Error(`Attachment reveal control was ambiguous for "${this.name}".`);
      await new Promise(resolve => setTimeout(resolve, 125));
    }
    throw new Error(`Attachment reveal control was not found for "${this.name}".`);
  }

  private async clearAttachedFiles(upload?: NonNullable<RecipeModes[keyof RecipeModes]>['inputAttachments']): Promise<void> {
    if (!upload) return;
    const cleanup = toCombinedCssSelector(upload.cleanup);
    const input = toCombinedCssSelector(upload.fileInput);
    await this.executeScript(`(function(){const cleanup=${JSON.stringify(cleanup)};if(cleanup){for(const el of queryAll(document, cleanup))el.click()}const input=queryOne(document, ${JSON.stringify(input)});if(input){try{input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}))}catch{}}try{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true}));document.dispatchEvent(new KeyboardEvent('keyup',{key:'Escape',code:'Escape',bubbles:true}))}catch{}})()`);
  }
}
