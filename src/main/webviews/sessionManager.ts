import { watchMediaOverlay } from './mediaOverlay.js';
import { effortModelId } from '../../shared/modelEffort.js';
import { boundedTemporaryChatProbe, inspectTemporaryChatInBackground } from './temporaryChatProbe.js';
import { isCliProvider } from '../../shared/cli.js';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { app, session, Session, WebContents, BrowserWindow } from 'electron';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { BaseProviderAdapter } from './adapterBase.js';
import { CustomRecipeAdapter } from './customRecipeAdapter.js';
import { BUILTIN_RECIPES } from '../../shared/types/recipe.js';
import { ProviderId, ProviderStatus, ProviderStatusState, TemporaryChatSessionInfo } from '../../shared/types.js';
import { SessionProfileManager } from '../security/antiDetection.js';
import { globalRateLimiter } from '../mcp/rateLimiter.js';
import { ModelRegistryManager } from '../registry/modelRegistry.js';
import { ModelScraperEngine } from '../registry/modelScrapers.js';
import { AccountRegistryManager } from '../registry/accountRegistry.js';
import { ServiceManifestManager } from '../registry/serviceManifest.js';
import { globalThreadManager } from '../registry/threadManager.js';
import { PartitionLifecycleManager } from '../auth/partitionLifecycle.js';

function getStealthPreloadPath(): string | undefined {
  try {
    const candidates = [
      path.join(__dirname, '../preload/stealthPreload.cjs'),
      path.join(app.getAppPath(), 'dist-electron/main/preload/stealthPreload.cjs'),
      path.join(process.cwd(), 'dist-electron/main/preload/stealthPreload.cjs'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
  } catch {}
  return undefined;
}

interface TemporaryConversationEntry extends TemporaryChatSessionInfo {
  window: BrowserWindow;
  adapter: CustomRecipeAdapter;
}
interface NormalConversationEntry extends TemporaryConversationEntry { mode: 'normal'; }

export interface TemporaryConversationHandle {
  info: TemporaryChatSessionInfo;
  adapter: CustomRecipeAdapter;
  webContents: WebContents;
}

interface AvailabilityContext {
  adapter: BaseProviderAdapter;
  accountId: string | undefined;
  partition: string;
  recipe?: CustomRecipeAdapter['recipe'];
  recipeVersion?: string;
}

export class SessionManager {
  private adapters: Map<ProviderId, BaseProviderAdapter> = new Map();
  private availabilityContexts = new Map<ProviderId, AvailabilityContext>();
  private availabilityRechecks = new Map<ProviderId, { context: AvailabilityContext; promise: Promise<ProviderStatus> }>();
  private modelRefreshes = new Map<ProviderId, {
    context: AvailabilityContext;
    nextCheck: number;
    pending?: Promise<void>;
  }>();
  private verifiedModelEfforts = new Map<ProviderId, {
    context: AvailabilityContext;
    options: Map<string, { model: string; label: string; verifiedAt: number }>;
  }>();
  private statusProbeGenerations = new Map<ProviderId, number>();
  public sessions: Map<ProviderId, Session> = new Map();
  private partitionSessions: Map<string, Session> = new Map();
  private statuses: Map<ProviderId, ProviderStatus> = new Map();
  private openWindows: Map<string, BrowserWindow> = new Map();
  private backgroundWindows: Map<string, BrowserWindow> = new Map();
  private isolatedProviderViews = new WeakSet<WebContents>();
  private temporaryConversations = new Map<string, TemporaryConversationEntry>();
  private normalConversations = new Map<string, NormalConversationEntry>();
  private temporaryGeneration = 0;
  private static readonly MAX_TEMPORARY_CONVERSATIONS = 8;
  private static readonly TEMPORARY_TTL_MS = 24 * 60 * 60 * 1000;
  private statusListeners: Array<(statuses: Record<ProviderId, ProviderStatus>) => void> = [];
  private temporaryConversationListeners: Array<(sessions: TemporaryChatSessionInfo[]) => void> = [];
  private temporaryConversationEndedListeners: Array<(session: TemporaryChatSessionInfo) => void> = [];
  private healthCheckInterval: NodeJS.Timeout | null = null;

  constructor() {
    for (const recipe of Object.values(BUILTIN_RECIPES)) {
      this.registerAdapter(new CustomRecipeAdapter(recipe));
    }
  }

  public registerAdapter(adapter: BaseProviderAdapter): void {
    const id = adapter.providerId;
    const previous = this.adapters.get(id);
    const previousWidth = previous instanceof CustomRecipeAdapter ? previous.recipe.viewportWidth : undefined;
    const viewportWidth = adapter instanceof CustomRecipeAdapter ? adapter.recipe.viewportWidth : undefined;
    if (previousWidth !== viewportWidth) {
      for (const [key, window] of this.backgroundWindows) {
        if (!key.startsWith(`${id}:`) || window.isDestroyed()) continue;
        const [, height] = window.getContentSize();
        window.setContentSize(viewportWidth ?? 1024, height);
      }
    }
    if (
      previous instanceof CustomRecipeAdapter &&
      adapter instanceof CustomRecipeAdapter &&
      previous.recipe.version !== adapter.recipe.version
    ) {
    this.endTemporaryConversations(id);
    this.endNormalConversations(id);
    }
    this.adapters.set(id, adapter);
    this.statuses.set(id, {
      id,
      name: adapter.name,
      url: adapter.url,
      partition: adapter.partition,
      viewportWidth,
      state: 'disconnected',
      rateLimitCount: 0,
      isAuthenticated: false,
    });
  }

  public unregisterAdapter(providerId: ProviderId): void {
    this.endTemporaryConversations(providerId);
    this.endNormalConversations(providerId);
    this.adapters.delete(providerId);
    this.statuses.delete(providerId);
    this.availabilityContexts.delete(providerId);
    this.availabilityRechecks.delete(providerId);
    this.sessions.delete(providerId);
  }

  /**
   * Configures a Chromium session with normalized UA and standard header handling.
   */
  public configureSession(partitionKey: string): Session {
    if (this.partitionSessions.has(partitionKey)) {
      return this.partitionSessions.get(partitionKey)!;
    }

    if (!session || typeof session.fromPartition !== 'function') {
      return null as any;
    }

    const normalizedUA = SessionProfileManager.getNormalizedUserAgent();
    const sess = session.fromPartition(partitionKey, { cache: true });
    sess.setUserAgent(normalizedUA);

    // Normalize request headers to match standard top-level browser navigation
    sess.webRequest.onBeforeSendHeaders((details, callback) => {
      const activeUA = sess.getUserAgent() || normalizedUA;
      let requestHeaders = SessionProfileManager.sanitizeHeaders({ ...details.requestHeaders }, activeUA) as Record<string, string>;
      requestHeaders['User-Agent'] = activeUA;
      // Only supply top-level navigation Fetch Metadata defaults on mainFrame
      // navigations. Injecting Sec-Fetch-User on XHR/fetch/iframe requests is
      // non-standard and breaks Google's RotateCookiesPage / streaming RPCs.
      if (details.resourceType === 'mainFrame') {
        requestHeaders['Sec-Fetch-Dest'] = details.requestHeaders['Sec-Fetch-Dest'] || 'document';
        requestHeaders['Sec-Fetch-Mode'] = details.requestHeaders['Sec-Fetch-Mode'] || 'navigate';
        requestHeaders['Sec-Fetch-Site'] = details.requestHeaders['Sec-Fetch-Site'] || 'none';
        requestHeaders['Sec-Fetch-User'] = details.requestHeaders['Sec-Fetch-User'] || '?1';
      }

      callback({ cancel: false, requestHeaders });
    });

    // Strip framing headers only when needed; preserve CSP/framing headers on
    // Google origins where webviews render as top-level frames and Trusted Types
    // / BotGuard checks expect unmodified security headers.
    sess.webRequest.onHeadersReceived((details, callback) => {
      const url = details.url || '';
      if (/^https:\/\/(?:[^/]+\.)?(?:google|googleusercontent|gstatic)\.com(?:\/|$)/i.test(url)) {
        callback({ cancel: false });
        return;
      }
      const responseHeaders = { ...details.responseHeaders };
      for (const key of Object.keys(responseHeaders)) {
        const lower = key.toLowerCase();
        if (
          lower === 'x-frame-options' ||
          lower === 'content-security-policy' ||
          lower === 'content-security-policy-report-only'
        ) {
          delete responseHeaders[key];
        }
      }
      callback({ cancel: false, responseHeaders });
    });

    this.partitionSessions.set(partitionKey, sess);
    return sess;
  }

  /**
   * Initializes persistent sessions, applies profile configurations,
   * performs startup auth discovery, and starts the periodic health check.
   */
  public initializeSessions(): void {
    AccountRegistryManager.initialize();
    const allAccounts = AccountRegistryManager.getAll();

    for (const [id, adapter] of this.adapters.entries()) {
      const store = allAccounts[id];
      if (store && store.accounts) {
        for (const acc of store.accounts) {
          const sess = this.configureSession(acc.partitionKey);
          if (acc.id === store.activeAccountId) {
            this.sessions.set(id, sess);
          }
        }
      } else {
        const sess = this.configureSession(adapter.partition);
        this.sessions.set(id, sess);
      }
    }

    // Run immediate startup authentication discovery
    this.refreshAllStatuses();

    // Start periodic background session health check (every 8 seconds)
    this.startPeriodicHealthCheck(8000);
  }

  /**
   * Starts recurring background health checks to detect logouts, token revocations, or new logins.
   */
  public startPeriodicHealthCheck(intervalMs: number = 8000): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
    }

    this.healthCheckInterval = setInterval(() => {
      this.refreshAllStatuses().catch(() => {});
      this.cleanupTemporaryConversations();
      this.cleanupNormalConversations();
    }, intervalMs);
  }

  /**
   * Refreshes authentication & connection state for all registered providers in parallel.
   */
  public async refreshAllStatuses(): Promise<Record<ProviderId, ProviderStatus>> {
    const ids = Array.from(this.adapters.keys());
    await Promise.all(ids.map((id) => this.refreshProviderStatus(id).catch(() => null)));
    return this.getAllStatuses();
  }

  /**
   * Ensures an active WebContents exists in the background for prompt execution
   * even when the user is not actively viewing the drawer.
   */
  public async ensureWebContents(id: ProviderId, targetPartition?: string, backgroundOnly = false): Promise<WebContents> {
    if (isCliProvider(id)) throw new Error('CLI services do not use browser sessions.');
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`Unknown provider ${id}`);

    const activeAcc = AccountRegistryManager.getActiveAccount(id);
    const effectivePartition = targetPartition || activeAcc?.partitionKey || adapter.partition;
    adapter.setCustomPartition(effectivePartition);

    // If adapter already has an active, non-destroyed webContents with matching partition, return it
    const existing = adapter.getWebContents();
    if (!backgroundOnly && existing && !existing.isDestroyed()) {
      return existing;
    }

    // Check if background window exists for this partition
    const bgKey = `${id}:${effectivePartition}${backgroundOnly ? ':requests' : ''}`;
    let bgWin = this.backgroundWindows.get(bgKey);
    if (bgWin && !bgWin.isDestroyed()) {
      if (!backgroundOnly) adapter.setWebContents(bgWin.webContents);
      return bgWin.webContents;
    }

    const accountSession = this.configureSession(effectivePartition);
    const requestPartition = backgroundOnly && id === 'chatgpt'
      ? `transgentic-image:${effectivePartition}`
      : effectivePartition;
    if (requestPartition !== effectivePartition) {
      // The image composer has its own storage, so a draft saved by the
      // provider in the shared account view cannot be restored here.
      const requestSession = this.configureSession(requestPartition);
      requestSession.setUserAgent(accountSession.getUserAgent());
      const cookies = await accountSession.cookies.get({ url: 'https://chatgpt.com/' });
      await requestSession.clearStorageData();
      await PartitionLifecycleManager.syncCookiesToPartition(requestPartition, cookies, 'chatgpt.com');
    }

    const preloadScript = getStealthPreloadPath();
    const normalizedUA = accountSession.getUserAgent();
    const viewportWidth = adapter instanceof CustomRecipeAdapter ? adapter.recipe.viewportWidth : undefined;
    bgWin = new BrowserWindow({
      width: viewportWidth ?? 1024,
      useContentSize: viewportWidth !== undefined,
      height: 768,
      show: false, // hidden in background
      webPreferences: {
        partition: requestPartition,
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: false,
        preload: preloadScript,
      },
    });

    bgWin.webContents.setUserAgent(normalizedUA);

    bgWin.webContents.on('dom-ready', () => {
      bgWin?.webContents.executeJavaScript(SessionProfileManager.getPreloadCompatibilityScript(), true).catch(() => {});
    });

    if (backgroundOnly) this.isolatedProviderViews.add(bgWin.webContents);
    if (adapter.url) {
      bgWin.loadURL(adapter.url);
    }
    this.backgroundWindows.set(bgKey, bgWin);
    if (!backgroundOnly) adapter.setWebContents(bgWin.webContents);

    // Wait for did-finish-load or up to 6 seconds
    if (adapter.url) {
      await new Promise<void>((resolve) => {
        let resolved = false;
        const done = () => {
          if (!resolved) {
            resolved = true;
            resolve();
          }
        };

        bgWin!.webContents.once('did-finish-load', done);
        setTimeout(done, 6000);
      });
    }

    this.refreshProviderStatus(id);
    return bgWin.webContents;
  }

  /**
   * Opens a dedicated native BrowserWindow for the provider.
   * Allows interactive login and direct session setup.
   */
  public openProviderWindow(id: ProviderId, partitionKey?: string): BrowserWindow {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`Unknown provider ${id}`);

    const activeAcc = AccountRegistryManager.getActiveAccount(id);
    const effectivePartition = partitionKey || activeAcc?.partitionKey || adapter.partition;
    const winKey = `${id}:${effectivePartition}`;

    const existing = this.openWindows.get(winKey);
    if (existing && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      return existing;
    }

    this.configureSession(effectivePartition);

    const allAccs = AccountRegistryManager.getAll()[id]?.accounts || [];
    const currentAcc = allAccs.find((a) => a.partitionKey === effectivePartition);
    const accountLabel = currentAcc ? ` [${currentAcc.alias}]` : '';

    const preloadScript = getStealthPreloadPath();
    const normalizedUA = SessionProfileManager.getNormalizedUserAgent();
    const win = new BrowserWindow({
      width: 1100,
      height: 800,
      show: true,
      title: `Transgentic - ${adapter.name}${accountLabel}`,
      alwaysOnTop: true,
      webPreferences: {
        partition: effectivePartition,
        nodeIntegration: false,
        contextIsolation: true,
        preload: preloadScript,
      },
    });

    win.setAlwaysOnTop(true, 'floating');
    win.show();
    win.focus();
    win.moveTop();

    win.on('focus', () => {
      win.moveTop();
    });

    win.webContents.setUserAgent(normalizedUA);

    win.webContents.on('dom-ready', () => {
      win.webContents.executeJavaScript(SessionProfileManager.getPreloadCompatibilityScript(), true).catch(() => {});
    });

    win.loadURL(adapter.url);

    this.registerWebContents(id, win.webContents);

    const pollInterval = setInterval(() => {
      if (win.isDestroyed()) {
        clearInterval(pollInterval);
      } else {
        this.refreshProviderStatus(id);
      }
    }, 2000);

    win.on('closed', () => {
      clearInterval(pollInterval);
      this.openWindows.delete(winKey);
      this.refreshProviderStatus(id);
    });

    win.webContents.on('did-finish-load', () => {
      this.refreshProviderStatus(id);
    });

    this.openWindows.set(winKey, win);
    return win;
  }

  /**
   * Opens the provider URL in the user's default OS browser (e.g. Google Chrome).
   */
  public async openExternalInSystemChrome(id: ProviderId): Promise<void> {
    const adapter = this.adapters.get(id);
    if (adapter) {
      const { shell } = await import('electron');
      await shell.openExternal(adapter.url);
    }
  }

  public discardChatGptImageView(partition: string, contents: WebContents | undefined): void {
    const key = `chatgpt:${partition}:requests`;
    const window = this.backgroundWindows.get(key);
    if (!window || window.isDestroyed() || window.webContents !== contents) return;
    this.backgroundWindows.delete(key);
    window.destroy();
  }

  public isIsolatedProviderView(webContents: WebContents): boolean {
    return this.isolatedProviderViews.has(webContents) ||
      [...this.temporaryConversations.values(), ...this.normalConversations.values()]
      .some(entry => !entry.window.isDestroyed() && entry.window.webContents === webContents);
  }

  public registerWebContents(id: ProviderId, webContents: WebContents): void {
    // Managed conversations and discovery probes must never replace the shared provider view.
    if (this.isIsolatedProviderView(webContents)) return;
    const adapter = this.adapters.get(id);
    if (adapter) {
      adapter.setWebContents(webContents);
      this.refreshProviderStatus(id);

      try {
        import('../healing/healingManager.js').then(({ globalHealingManager }) => {
          if (globalHealingManager.getConfig().checkOnPageLoad) {
            globalHealingManager.auditProvider(id, webContents).catch(() => {});
          }
        }).catch(() => {});
      } catch {}
    }
  }

  public getAdapter(id: ProviderId): BaseProviderAdapter | undefined {
    return this.adapters.get(id);
  }

  public getWebContents(id: ProviderId): WebContents | null {
    return this.adapters.get(id)?.getWebContents() || null;
  }

  public getProviderFromUrl(url: string): ProviderId | null {
    if (!url) return null;
    const lower = url.toLowerCase();
    if (lower.includes('chatgpt.com') || lower.includes('openai.com')) return 'chatgpt';
    if (lower.includes('claude.ai') || lower.includes('anthropic.com')) return 'claude';
    if (lower.includes('gemini.google.com')) return 'gemini';
    if (lower.includes('grok.com') || lower.includes('x.ai')) return 'grok';

    try {
      const hostname = new URL(url).hostname;
      const hash = crypto.createHash('sha256').update(hostname).digest('hex');
      const hashId = `webview_${hash}` as ProviderId;
      if (this.adapters.has(hashId)) return hashId;

      for (const [id, adapter] of this.adapters.entries()) {
        if ((id.startsWith('webview_') || id.startsWith('custom_')) && adapter) {
          try {
            if (adapter.url && new URL(adapter.url).hostname === hostname) return id as ProviderId;
            const recipeDomain = (adapter as CustomRecipeAdapter)?.recipe?.domainMatch;
            if (recipeDomain && (hostname === recipeDomain || hostname.endsWith('.' + recipeDomain))) {
              return id as ProviderId;
            }
          } catch {}
        }
      }
    } catch {}

    return null;
  }

  public getAdapters(): BaseProviderAdapter[] {
    return Array.from(this.adapters.values());
  }

  public getAllStatuses(): Record<ProviderId, ProviderStatus> {
    const result: Record<string, ProviderStatus> = {};
    const manifestServices = ServiceManifestManager.getManifest().services;
    for (const [id, status] of this.statuses.entries()) {
      const activeAcc = AccountRegistryManager.getActiveAccount(id);
      const isRateLimited = globalRateLimiter.isRateLimited(id) || activeAcc?.status === 'rate_limited';
      const remaining = globalRateLimiter.getCooldownRemaining(id);
      const rateMetrics = globalRateLimiter.getStatus(id);
      const adapter = this.adapters.get(id);
      const manifestService = manifestServices[id];
      const dynamicName = adapter?.name || manifestService?.name || status.name;
      const dynamicUrl = adapter?.url || manifestService?.url || status.url;
      const context = this.availabilityContexts.get(id);
      const temporaryStatus = context && adapter &&
        !this.sameAvailabilityContext(context, this.availabilityContext(id, adapter)) ? undefined : status.temporaryChat;

      result[id] = {
        ...status,
        name: dynamicName,
        url: dynamicUrl,
        partition: activeAcc?.partitionKey || status.partition,
        state: isRateLimited ? 'rate_limited' : status.state,
        rateLimitedUntil: isRateLimited ? (activeAcc?.rateLimitedUntil || (Date.now() + remaining * 1000)) : undefined,
        rateLimitCount: rateMetrics.rateLimitCount,
        temporaryChat: {
          checking: temporaryStatus?.checking,
          checkedAt: temporaryStatus?.checkedAt,
          checkFailed: temporaryStatus?.checkFailed,
          supported: adapter instanceof CustomRecipeAdapter && adapter.supportsTemporaryChat(),
          personalization: adapter instanceof CustomRecipeAdapter ? adapter.recipe.temporaryChat?.personalization || 'unknown' : undefined,
          variants: adapter instanceof CustomRecipeAdapter ? Object.keys(adapter.recipe.temporaryChat?.variants || {}) as Array<'personalized' | 'unpersonalized'> : [],
          availability: adapter instanceof CustomRecipeAdapter && adapter.supportsTemporaryChat()
            ? (temporaryStatus?.availability || 'unknown')
            : 'unavailable',
          ...(temporaryStatus?.reason ? { reason: temporaryStatus.reason } : {}),
        },
      };
    }
    return result as Record<ProviderId, ProviderStatus>;
  }

  private availabilityContext(id: ProviderId, adapter: BaseProviderAdapter): AvailabilityContext {
    const account = AccountRegistryManager.getActiveAccount(id);
    return {
      adapter, accountId: account?.id, partition: account?.partitionKey || adapter.partition,
      ...(adapter instanceof CustomRecipeAdapter ? { recipe: adapter.recipe, recipeVersion: adapter.recipe.version } : {}),
    };
  }

  private sameAvailabilityContext(a: AvailabilityContext | undefined, b: AvailabilityContext): boolean {
    return !!a && a.adapter === b.adapter && a.accountId === b.accountId && a.partition === b.partition &&
      a.recipe === b.recipe && a.recipeVersion === b.recipeVersion;
  }

  private createAvailabilityProbeWindow(partition: string, viewportWidth?: number): BrowserWindow {
    const session = this.configureSession(partition);
    const window = new BrowserWindow({
      width: viewportWidth ?? 1024, height: 768, show: false,
      useContentSize: viewportWidth !== undefined,
      webPreferences: {
        session, nodeIntegration: false, contextIsolation: true, sandbox: true,
        backgroundThrottling: false, preload: getStealthPreloadPath(),
      },
    });
    this.isolatedProviderViews.add(window.webContents);
    try {
      window.webContents.setUserAgent(session.getUserAgent());
      window.webContents.on('dom-ready', () => {
        window.webContents.executeJavaScript(SessionProfileManager.getPreloadCompatibilityScript(), false).catch(() => {});
      });
      // Availability checks cannot open a sign-in popup or another visible window.
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
    return window;
  }

  public recordVerifiedModelEffort(provider: ProviderId, model: string | null | undefined, effort: string | undefined, partition: string): void {
    if (!model || model === 'default' || !effort) return;
    const adapter = this.adapters.get(provider);
    if (!(adapter instanceof CustomRecipeAdapter)) return;
    const context = this.availabilityContext(provider, adapter);
    const label = adapter.recipe.modelSelection?.effort?.labels[effort];
    if (context.partition !== partition || !label) return;

    let observations = this.verifiedModelEfforts.get(provider);
    if (!observations || !this.sameAvailabilityContext(observations.context, context)) {
      observations = { context, options: new Map() };
      this.verifiedModelEfforts.set(provider, observations);
    }
    const id = effortModelId(model, effort);
    observations.options.set(id, { model, label, verifiedAt: Date.now() });
    const knownModel = ServiceManifestManager.getManifest().services[provider]?.models?.find(choice =>
      choice.id === model && choice.enabled !== false && choice.userEnabled !== false && choice.discoveredAvailable !== false);
    if (knownModel) {
      ModelRegistryManager.mergeDiscoveredModels(provider, [{ id, displayName: knownModel.displayName + ' ' + label }], true);
    }
  }

  public refreshModels(id: ProviderId, force = false): Promise<void> {
    const adapter = this.adapters.get(id);
    if (!(adapter instanceof CustomRecipeAdapter) || !ServiceManifestManager.isServiceEnabled(id)) {
      return Promise.resolve();
    }
    const context = this.availabilityContext(id, adapter);
    const previous = this.modelRefreshes.get(id);
    if (previous && this.sameAvailabilityContext(previous.context, context)) {
      if (previous.pending) return previous.pending;
      if (!force && Date.now() < previous.nextCheck) return Promise.resolve();
    }

    const entry = { context, nextCheck: 0, pending: undefined as Promise<void> | undefined };
    const task = async () => {
      let window: BrowserWindow | undefined;
      let succeeded = false;
      try {
        const target = this.createAvailabilityProbeWindow(context.partition, adapter.recipe.viewportWidth);
        window = target;
        watchMediaOverlay(target.webContents, adapter.recipe);
        let probeAuthenticated = false;
        let baseModels: Awaited<ReturnType<typeof ModelScraperEngine.discoverModels>> = [];
        const variants: typeof baseModels = [];
        const inspectedMenus = new Map<string, Record<string, string>>();
        const models = await boundedTemporaryChatProbe(async () => {
          await target.loadURL(adapter.recipe.newChatUrl || adapter.url);
          if (target.isDestroyed()) return [];
          if (adapter.recipe.auth?.requireLoggedInSelector) {
            const probeAdapter = adapter.createPinnedExecutionAdapter(target.webContents, context.partition);
            probeAuthenticated = await probeAdapter.waitForAuthStatus(8_000);
            if (!probeAuthenticated) return [];
          }
          const switchDeadline = Date.now() + 24_000;
          // On ChatGPT the fresh picker shows the slider. Opening the model list
          // first can leave that slider hidden when the picker is reopened.
          let startingEffort: string | undefined;
          const startingChoices = adapter.recipe.modelSelection?.effort?.slider
            ? await ModelScraperEngine.readEfforts(id, target.webContents, undefined, effort => { startingEffort = effort; })
                .catch(() => ({}))
            : {};
          if (target.isDestroyed()) return [];
          const models = await ModelScraperEngine.discoverModels(id, target.webContents, true);
          baseModels = models.filter(model => !model.locked);
          if (!adapter.recipe.modelSelection?.effort) return baseModels;
          const selected = models.filter(model => model.selected);
          const original = selected.length === 1 && !selected[0].locked ? selected[0] : undefined;
          let attemptedSwitch = false;
          let originalEffort = startingEffort;
          try {
            for (const model of [...baseModels].sort((a, b) => Number(Boolean(b.selected)) - Number(Boolean(a.selected)))) {
              if (target.isDestroyed()) break;
              if (model.id === 'default' || (!original && !model.selected)) continue;
              try {
                if (!model.selected) {
                  if (!originalEffort || Date.now() >= switchDeadline) break;
                  attemptedSwitch = true;
                  if (!await ModelScraperEngine.switchModel(id, model.id, target.webContents)) continue;
                }
                const efforts = model.id === original?.id && startingEffort && Object.keys(startingChoices).length
                  ? startingChoices
                  : await ModelScraperEngine.readEfforts(id, target.webContents, undefined,
                      model.id === original?.id ? effort => { originalEffort = effort; } : undefined);
                if (adapter.recipe.modelSelection.effort.submenu && Object.keys(efforts).length) {
                  inspectedMenus.set(model.id, efforts);
                }
                for (const [effort, label] of Object.entries(efforts)) {
                  variants.push({ id: effortModelId(model.id, effort), displayName: model.displayName + ' ' + label });
                }
              } catch {
                // A changed or locked control leaves only the base model available.
              }
            }
          } finally {
            if (attemptedSwitch && original && !target.isDestroyed()) {
              const restored = await ModelScraperEngine.switchModel(id, original.id, target.webContents);
              if (restored && originalEffort) {
                await ModelScraperEngine.selectEffort(id, target.webContents, originalEffort);
              }
            }
          }
          return [...baseModels, ...variants];
        }, 40_000) ?? [...baseModels, ...variants];
        if (models.length && this.modelRefreshes.get(id) === entry &&
            ServiceManifestManager.isServiceEnabled(id) &&
            this.adapters.get(id) === adapter &&
            (probeAuthenticated || this.statuses.get(id)?.isAuthenticated !== false) &&
            this.sameAvailabilityContext(context, this.availabilityContext(id, adapter))) {
          const confirmed = new Map(models.map(model => [model.id, model]));
          // A partial probe cannot revoke levels observed on another model.
          // Replace each successfully inspected menu and expire skipped ones normally.
          let observations = this.verifiedModelEfforts.get(id);
          if (inspectedMenus.size) {
            if (!observations || !this.sameAvailabilityContext(observations.context, context)) {
              observations = { context, options: new Map() };
              this.verifiedModelEfforts.set(id, observations);
            }
            for (const [key, option] of observations.options) {
              if (inspectedMenus.has(option.model)) observations.options.delete(key);
            }
            for (const [model, levels] of inspectedMenus) {
              for (const [level, label] of Object.entries(levels)) {
                const key = effortModelId(model, level);
                observations.options.set(key, { model, label, verifiedAt: Date.now() });
              }
            }
          }
          if (observations && this.sameAvailabilityContext(observations.context, context)) {
            for (const [variant, observation] of observations.options) {
              if (Date.now() - observation.verifiedAt >= 60 * 60_000) {
                observations.options.delete(variant);
                continue;
              }
              const base = confirmed.get(observation.model);
              if (base && !confirmed.has(variant)) {
                confirmed.set(variant, { id: variant, displayName: base.displayName + ' ' + observation.label });
              }
            }
          }
          ModelRegistryManager.mergeDiscoveredModels(id, [...confirmed.values()], false, adapter.recipe.models);
          succeeded = true;
        }
      } finally {
        if (window && !window.isDestroyed()) window.destroy();
        entry.nextCheck = Date.now() + (succeeded ? 60 * 60_000 : 5 * 60_000);
      }
    };
    this.modelRefreshes.set(id, entry);
    entry.pending = task().finally(() => { entry.pending = undefined; });
    return entry.pending;
  }

  public recheckTemporaryChatAvailability(id: ProviderId): Promise<ProviderStatus> {
    const adapter = this.adapters.get(id);
    if (!(adapter instanceof CustomRecipeAdapter) || !adapter.supportsTemporaryChat()) {
      return this.refreshProviderStatus(id);
    }
    const context = this.availabilityContext(id, adapter);
    const existing = this.availabilityRechecks.get(id);
    if (existing && this.sameAvailabilityContext(existing.context, context)) return existing.promise;
    const current = this.statuses.get(id)!;
    const variants = Object.keys(adapter.recipe.temporaryChat?.variants || {}) as Array<'personalized' | 'unpersonalized'>;
    this.availabilityContexts.set(id, context);
    current.temporaryChat = { supported: true, variants, availability: 'unknown', checking: true };
    this.notifyStatusChange();

    const task = async () => {
      let observed: Awaited<ReturnType<typeof inspectTemporaryChatInBackground>>;
      try {
        const window = adapter.recipe.viewportWidth !== undefined
          ? this.createAvailabilityProbeWindow(context.partition, adapter.recipe.viewportWidth)
          : this.createAvailabilityProbeWindow(context.partition);
        observed = await inspectTemporaryChatInBackground(adapter, window, context.partition);
      } catch { /* Surface a failed check without changing account authentication. */ }
      const active = this.adapters.get(id);
      if (!active) throw new Error('Provider removed during availability check.');
      if (!this.sameAvailabilityContext(context, this.availabilityContext(id, active))) {
        return this.refreshProviderStatus(id);
      }
      // A newer check, including a newer active-view inspection, owns its result.
      if (this.availabilityContexts.get(id) !== context) return this.getStatus(id)!;
      current.temporaryChat = {
        supported: true, variants, checking: false, checkedAt: Date.now(),
        availability: observed?.availability || 'unknown',
        checkFailed: !observed || observed.availability === 'unknown',
        ...(observed?.reason ? { reason: observed.reason } : !observed
          ? { reason: 'Could not verify Temporary Chat in the background. Recheck or open the provider to sign in.' } : {}),
      };
      this.notifyStatusChange();
      return current;
    };
    const promise = task().finally(() => {
      if (this.availabilityRechecks.get(id)?.context === context) this.availabilityRechecks.delete(id);
    });
    this.availabilityRechecks.set(id, { context, promise });
    return promise;
  }

  public async refreshProviderStatus(id: ProviderId): Promise<ProviderStatus> {
    const probeGeneration = (this.statusProbeGenerations.get(id) || 0) + 1;
    this.statusProbeGenerations.set(id, probeGeneration);
    const initialAccountId = AccountRegistryManager.getActiveAccount(id)?.id;
    const adapter = this.adapters.get(id);
    let current = this.statuses.get(id);
    const manifestService = ServiceManifestManager.getManifest().services[id];
    if (!current) {
      current = {
        id,
        name: adapter?.name || manifestService?.name || id,
        url: adapter?.url || manifestService?.url || '',
        partition: adapter?.partition || manifestService?.partition || `persist:transgentic_${id}`,
        state: 'disconnected',
        rateLimitCount: 0,
        isAuthenticated: false,
      };
      this.statuses.set(id, current);
    }
    if (adapter) {
      if (adapter.name) current.name = adapter.name;
      if (adapter.url) current.url = adapter.url;
    }
    if (manifestService) {
      if (manifestService.name && !manifestService.name.toLowerCase().includes('experimental')) {
        current.name = manifestService.name;
      }
      if (manifestService.url) {
        current.url = manifestService.url;
      }
    }
    const activeAcc = AccountRegistryManager.getActiveAccount(id);
    const effectivePartition = activeAcc?.partitionKey || adapter?.partition || manifestService?.partition || current.partition;
    const sess = this.configureSession(effectivePartition);
    const previousAuth = current.isAuthenticated;

    try {
      let hasAuthCookies = false;
      if (sess) {
        const nowSec = Date.now() / 1000;
        const cookies = await sess.cookies.get({});
        if (id === 'chatgpt') {
          hasAuthCookies = cookies.some((c) => {
            const isNotExpired = !c.expirationDate || c.expirationDate > nowSec;
            if (!isNotExpired) return false;
            const isDomain = Boolean(c.domain && (c.domain.includes('chatgpt.com') || c.domain.includes('openai.com')));
            if (!isDomain) return false;
            return (
              (
                c.name === '__Secure-next-auth.session-token' ||
                c.name.startsWith('__Secure-next-auth.session-token.') ||
                c.name === '__Host-next-auth.session-token'
              ) &&
              typeof c.value === 'string' &&
              c.value.length > 40
            );
          });
        } else if (id === 'claude') {
          hasAuthCookies = cookies.some((c) => {
            const isNotExpired = !c.expirationDate || c.expirationDate > nowSec;
            if (!isNotExpired) return false;
            const isDomain = Boolean(c.domain && c.domain.includes('claude.ai'));
            if (!isDomain) return false;
            return (
              c.name === 'sessionKey' &&
              typeof c.value === 'string' &&
              c.value.startsWith('sk-ant-sid') &&
              c.value.length > 20
            );
          });
        } else if (id === 'gemini') {
          const hasPsidTs = cookies.some((c) => {
            const isNotExpired = !c.expirationDate || c.expirationDate > nowSec;
            if (!isNotExpired) return false;
            const isDomain = Boolean(c.domain && c.domain.includes('google.com'));
            if (!isDomain) return false;
            return (
              (c.name === '__Secure-1PSIDTS' || c.name === '__Secure-3PSIDTS') &&
              typeof c.value === 'string' &&
              c.value.length > 20 &&
              c.value !== 'deleted' &&
              c.value !== 'null'
            );
          });

          const hasPsid = cookies.some((c) => {
            const isNotExpired = !c.expirationDate || c.expirationDate > nowSec;
            if (!isNotExpired) return false;
            const isDomain = Boolean(c.domain && c.domain.includes('google.com'));
            if (!isDomain) return false;
            return (
              (c.name === '__Secure-1PSID' || c.name === '__Secure-3PSID') &&
              typeof c.value === 'string' &&
              c.value.length > 30 &&
              c.value !== 'deleted' &&
              c.value !== 'null'
            );
          });

          hasAuthCookies = hasPsidTs && hasPsid;
        } else if (id === 'grok') {
          hasAuthCookies = cookies.some((c) => {
            const isNotExpired = !c.expirationDate || c.expirationDate > nowSec;
            if (!isNotExpired) return false;
            // Grok cookies MUST belong to grok.com or x.ai, NEVER x.com or twitter.com
            const isGrokDomain = Boolean(c.domain && (c.domain.includes('grok.com') || c.domain.includes('x.ai')));
            if (!isGrokDomain) return false;
            return (
              (
                c.name === 'sso' ||
                c.name === 'sso-rw' ||
                c.name === '__Secure-next-auth.session-token' ||
                c.name === 'xai-session'
              ) &&
              typeof c.value === 'string' &&
              c.value.length >= 30 &&
              c.value !== 'deleted' &&
              c.value !== 'null'
            );
          });
        } else if (id.startsWith('webview_') || id.startsWith('custom_') || manifestService?.providerType === 'webview') {
          // Check custom recipe auth rules if available
          const recipeAuth = (adapter as CustomRecipeAdapter)?.recipe?.auth;
          if (recipeAuth?.authCookies && recipeAuth.authCookies.length > 0) {
            const validAuthCookies = cookies.filter((c: any) => {
              const isNotExpired = !c.expirationDate || c.expirationDate > nowSec;
              if (!isNotExpired) return false;

              if (recipeAuth.cookieDomains && recipeAuth.cookieDomains.length > 0) {
                const matchesDomain = recipeAuth.cookieDomains.some((d) => c.domain && c.domain.includes(d));
                if (!matchesDomain) return false;
              }

              if (recipeAuth.excludeCookieDomains && recipeAuth.excludeCookieDomains.length > 0) {
                const isExcluded = recipeAuth.excludeCookieDomains.some((d) => c.domain && c.domain.includes(d));
                if (isExcluded) return false;
              }

              const minLen = recipeAuth.minCookieLength ?? 10;
              const val = typeof c.value === 'string' ? c.value : '';
              return val.length >= minLen && val !== 'deleted' && val !== 'null';
            });

            if (recipeAuth.requireAllCookies) {
              const matchedNames = new Set(validAuthCookies.map((c: any) => c.name));
              hasAuthCookies = recipeAuth.authCookies.every((name) => matchedNames.has(name));
            } else {
              hasAuthCookies = validAuthCookies.some((c: any) =>
                recipeAuth.authCookies!.some((target) => c.name === target || c.name.startsWith(target + '.'))
              );
            }
          }

          if (!hasAuthCookies) {
            hasAuthCookies = cookies.some((c) => {
              const isNotExpired = !c.expirationDate || c.expirationDate > nowSec;
              if (!isNotExpired) return false;
              const isAuthName = (
                c.name.toLowerCase().includes('session') ||
                c.name.toLowerCase().includes('token') ||
                c.name.toLowerCase().includes('auth') ||
                c.name.toLowerCase().includes('sid') ||
                c.name.toLowerCase().includes('user') ||
                c.name.toLowerCase().includes('jwt') ||
                c.name.toLowerCase().includes('login') ||
                c.name.toLowerCase().includes('sso') ||
                c.name === 'last_session_data'
              );
              return (
                (isAuthName && typeof c.value === 'string' && c.value.length > 5) ||
                (typeof c.value === 'string' && c.value.length >= 20)
              );
            });
            if (!hasAuthCookies && cookies.length >= 2) {
              hasAuthCookies = true;
            }
          }
        }
      }

      let isDomAuth: boolean | null = null;
      let isRateLimited = false;
      const webContents = adapter?.getWebContents();

      if (webContents && !webContents.isDestroyed()) {
        try {
          if (adapter instanceof CustomRecipeAdapter && adapter.supportsTemporaryChat() &&
              !this.sameAvailabilityContext(this.availabilityRechecks.get(id)?.context, this.availabilityContext(id, adapter))) {
            const accountAtStart = initialAccountId;
            const availabilityContext = this.availabilityContext(id, adapter);
            this.availabilityContexts.set(id, availabilityContext);
            current.temporaryChat = { supported: true, availability: 'unknown', checking: true,
              variants: Object.keys(adapter.recipe.temporaryChat?.variants || {}) as Array<'personalized' | 'unpersonalized'> };
            this.notifyStatusChange();
            const observed = await boundedTemporaryChatProbe(() => adapter.inspectTemporaryChatAvailability());
            if (this.statusProbeGenerations.get(id) !== probeGeneration || this.adapters.get(id) !== adapter ||
                this.availabilityContexts.get(id) !== availabilityContext || adapter.getWebContents() !== webContents ||
                AccountRegistryManager.getActiveAccount(id)?.id !== accountAtStart) {
              return this.getStatus(id)!;
            }
            const availability = observed || { availability: 'unknown' as const, reason: 'Could not verify Temporary Chat. Open the provider and retry.' };
            current.temporaryChat = {
              supported: true,
              variants: Object.keys(adapter.recipe.temporaryChat?.variants || {}) as Array<'personalized' | 'unpersonalized'>,
              checkedAt: Date.now(),
              checkFailed: availability.availability === 'unknown',
              availability: availability.availability,
              ...(availability.reason ? { reason: availability.reason } : {}),
            };
            this.notifyStatusChange();
          }
          isDomAuth = await boundedTemporaryChatProbe(() => adapter!.checkAuthStatus()) ?? null;
          const rateStatus = await boundedTemporaryChatProbe(() => adapter!.checkRateLimit());
          isRateLimited = rateStatus?.isRateLimited || false;
        } catch {
          isDomAuth = null;
        }
      } else if (adapter instanceof CustomRecipeAdapter && adapter.supportsTemporaryChat() &&
          (!this.sameAvailabilityContext(this.availabilityContexts.get(id), this.availabilityContext(id, adapter)) ||
            (!current.temporaryChat?.checkedAt && !this.sameAvailabilityContext(
              this.availabilityRechecks.get(id)?.context, this.availabilityContext(id, adapter))))) {
        // Never carry a result across accounts, partitions or recipe replacements.
        this.availabilityContexts.delete(id);
        current.temporaryChat = {
          supported: true,
          variants: Object.keys(adapter.recipe.temporaryChat?.variants || {}) as Array<'personalized' | 'unpersonalized'>,
          availability: 'unknown',
          reason: 'Recheck availability to inspect Temporary Chat in the background.',
        };
      }

      // If active DOM is loaded, DOM auth is the source of truth (detects explicit logouts immediately).
      // Otherwise, partition cookies indicate valid stored session.
      let isAuth = false;
      if (isDomAuth !== null) {
        isAuth = isDomAuth;
        if (isDomAuth === false && activeAcc) {
          AccountRegistryManager.markStatus(id, activeAcc.id, 'unauthenticated');
        }
      } else {
        // When drawer is closed, partition cookies indicate valid stored session.
        isAuth = hasAuthCookies;
      }

      current.isAuthenticated = isAuth;

      if (isRateLimited || globalRateLimiter.isRateLimited(id)) {
        current.state = 'rate_limited';
        if (activeAcc) {
          AccountRegistryManager.markStatus(id, activeAcc.id, 'rate_limited');
        }
      } else if (isAuth) {
        current.state = 'ready';
        current.lastActive = Date.now();
        if (activeAcc && activeAcc.status !== 'ready') {
          AccountRegistryManager.markStatus(id, activeAcc.id, 'ready');
        }

        // Use a separate view so discovery cannot touch the active draft or conversation.
        void this.refreshModels(id).catch(() => {});
      } else {
        current.state = 'disconnected';
        if (activeAcc && activeAcc.status !== 'unauthenticated') {
          AccountRegistryManager.markStatus(id, activeAcc.id, 'unauthenticated');
        }
        if (previousAuth && activeAcc) this.endTemporaryConversations(id, activeAcc.id);
      }
    } catch {
      current.state = 'disconnected';
      current.isAuthenticated = false;
    }

    this.notifyStatusChange();
    return current;
  }

  public getStatus(id: ProviderId): ProviderStatus | undefined {
    return this.statuses.get(id);
  }

  public updateProviderState(id: ProviderId, state: ProviderStatusState): void {
    const current = this.statuses.get(id);
    if (current) {
      current.state = state;
      if (state === 'ready') current.lastActive = Date.now();
      this.notifyStatusChange();
    }
  }
  public markTemporaryUnavailable(id: ProviderId, reason: string): void {
    const current = this.statuses.get(id);
    if (!current) return;
    current.temporaryChat = { supported: true, availability: 'unavailable', reason };
    this.notifyStatusChange();
  }

  public async ensureTemporaryConversation(params: {
    selection?: import('../../shared/types.js').ChatModeSelection;
    key: string;
    providerId: ProviderId;
    accountId: string;
    partitionKey: string;
    forceNew?: boolean;
    abortSignal?: AbortSignal;
  }): Promise<TemporaryConversationHandle> {
    const existing = this.temporaryConversations.get(params.key);
    if (existing && !params.forceNew && existing.selection === params.selection) {
      if (existing.providerId !== params.providerId || existing.accountId !== params.accountId || existing.partitionKey !== params.partitionKey) {
        throw new Error('[TEMPORARY_CHAT_ENDED] Temporary Chat belongs to a different provider or account. Start a new Temporary Chat.');
      }
      if (existing.window.isDestroyed() || !await existing.adapter.verifyTemporaryChat()) {
        existing.state = 'ended';
        this.endTemporaryConversation(params.key);
        throw new Error('[TEMPORARY_CHAT_ENDED] The original Temporary Chat can no longer be verified. Start a new Temporary Chat.');
      }
      existing.state = 'verified';
      existing.lastActiveAt = Date.now();
      existing.adapter.setTemporaryChatRequired(true);
      this.notifyTemporaryConversations();
      return this.toTemporaryConversationHandle(existing);
    }
    if (existing) this.endTemporaryConversation(params.key);
    if (this.temporaryConversations.size + this.normalConversations.size >= SessionManager.MAX_TEMPORARY_CONVERSATIONS) {
      throw new Error('[TEMPORARY_CHAT_LIMIT] Eight managed browser conversations are already open. End one before starting another.');
    }
    const source = this.adapters.get(params.providerId);
    if (!(source instanceof CustomRecipeAdapter) || !source.supportsTemporaryChat()) {
      throw new Error('[TEMPORARY_CHAT_UNSUPPORTED] This provider does not support native Temporary Chat.');
    }
    this.configureSession(params.partitionKey);
    const adapter = new CustomRecipeAdapter(source.recipe);
    adapter.setCustomPartition(params.partitionKey);
    const win = new BrowserWindow({
      width: 1100,
      height: 800,
      show: false,
      title: `Transgentic - ${adapter.name} - Temporary Chat`,
      webPreferences: {
        partition: params.partitionKey,
        nodeIntegration: false,
        contextIsolation: true,
        preload: getStealthPreloadPath(),
      },
    });
    win.webContents.setUserAgent(SessionProfileManager.getNormalizedUserAgent());
    win.webContents.on('dom-ready', () => {
      win.webContents.executeJavaScript(SessionProfileManager.getPreloadCompatibilityScript(), true).catch(() => {});
    });
    adapter.setWebContents(win.webContents);
    const now = Date.now();
    const entry: TemporaryConversationEntry = {
      key: params.key,
      mode: 'temporary',
      selection: params.selection,
      providerId: params.providerId,
      accountId: params.accountId,
      partitionKey: params.partitionKey,
      sessionId: crypto.randomUUID(),
      generation: ++this.temporaryGeneration,
      state: 'preparing',
      recipeVersion: source.recipe.version,
      createdAt: now,
      lastActiveAt: now,
      window: win,
      adapter,
    };
    this.temporaryConversations.set(params.key, entry);
    win.on('closed', () => {
      const current = this.temporaryConversations.get(entry.key);
      if (current === entry) {
        entry.state = 'ended';
        adapter.detach();
        this.temporaryConversations.delete(entry.key);
        globalThreadManager.removeTemporarySessionByKey(entry.key);
        this.notifyTemporaryConversationEnded(entry);
        this.notifyTemporaryConversations();
      }
    });
    try {
      await adapter.activateTemporaryChat(params.abortSignal, params.selection);
      entry.state = 'verified';
      entry.lastActiveAt = Date.now();
      this.notifyTemporaryConversations();
      return this.toTemporaryConversationHandle(entry);
    } catch (error) {
      entry.state = 'unverified';
      this.endTemporaryConversation(params.key);
      throw error;
    }
  }

  private toTemporaryConversationHandle(entry: TemporaryConversationEntry): TemporaryConversationHandle {
    const { window: _window, adapter: _adapter, ...info } = entry;
    return { info: { ...info }, adapter: entry.adapter, webContents: entry.window.webContents };
  }

  public getTemporaryConversation(key: string): TemporaryConversationHandle | undefined {
    const entry = this.temporaryConversations.get(key);
    return entry ? this.toTemporaryConversationHandle(entry) : undefined;
  }
  /** Preserve a previous mode's browser view while a retained client starts fresh. */
  public archiveManagedConversation(key: string): void {
    const map = this.temporaryConversations.has(key) ? this.temporaryConversations : this.normalConversations;
    const entry = map.get(key);
    if (!entry) return;
    map.delete(key);
    entry.key = `${key}:previous:${crypto.randomUUID()}`;
    if (entry.mode === 'normal') this.normalConversations.set(entry.key, entry as NormalConversationEntry);
    else this.temporaryConversations.set(entry.key, entry);
    this.notifyTemporaryConversations();
  }

  public getManagedConversation(key: string): TemporaryConversationHandle | undefined {
    const entry = this.temporaryConversations.get(key) || this.normalConversations.get(key);
    return entry ? this.toTemporaryConversationHandle(entry) : undefined;
  }

  public listTemporaryConversations(): TemporaryChatSessionInfo[] {
    return [
      ...Array.from(this.temporaryConversations.values()),
      ...Array.from(this.normalConversations.values()),
    ].map(({ window: _window, adapter: _adapter, ...info }) => ({ ...info }));
  }

  public onTemporaryConversationsUpdate(listener: (sessions: TemporaryChatSessionInfo[]) => void): () => void {
    this.temporaryConversationListeners.push(listener);
    return () => { this.temporaryConversationListeners = this.temporaryConversationListeners.filter(item => item !== listener); };
  }

  public onTemporaryConversationEnded(listener: (session: TemporaryChatSessionInfo) => void): () => void {
    this.temporaryConversationEndedListeners.push(listener);
    return () => { this.temporaryConversationEndedListeners = this.temporaryConversationEndedListeners.filter(item => item !== listener); };
  }

  private notifyTemporaryConversations(): void {
    const sessions = this.listTemporaryConversations();
    for (const listener of this.temporaryConversationListeners) listener(sessions);
  }

  private notifyTemporaryConversationEnded(entry: TemporaryConversationEntry): void {
    const { window: _window, adapter: _adapter, ...info } = entry;
    for (const listener of this.temporaryConversationEndedListeners) listener({ ...info });
  }

  public openTemporaryConversation(key: string): boolean {
    const entry = this.temporaryConversations.get(key) || this.normalConversations.get(key);
    if (!entry || entry.window.isDestroyed()) return false;
    entry.window.show();
    entry.window.focus();
    entry.lastActiveAt = Date.now();
    return true;
  }

  public endTemporaryConversation(key: string): boolean {
    if (this.normalConversations.has(key)) return this.endNormalConversation(key);
    const entry = this.temporaryConversations.get(key);
    if (!entry) return false;
    this.temporaryConversations.delete(key);
    entry.state = 'ended';
    entry.adapter.detach();
    globalThreadManager.removeTemporarySessionByKey(key);
    if (!entry.window.isDestroyed()) entry.window.close();
    this.notifyTemporaryConversationEnded(entry);
    this.notifyTemporaryConversations();
    return true;
  }

  public endTemporaryConversations(providerId?: ProviderId, accountId?: string): void {
    for (const [key, entry] of Array.from(this.temporaryConversations.entries())) {
      if ((!providerId || entry.providerId === providerId) && (!accountId || entry.accountId === accountId)) {
        this.endTemporaryConversation(key);
      }
    }
    this.endNormalConversations(providerId, accountId);
  }

  private cleanupTemporaryConversations(): void {
    const cutoff = Date.now() - SessionManager.TEMPORARY_TTL_MS;
    for (const [key, entry] of this.temporaryConversations.entries()) {
      if (entry.lastActiveAt < cutoff || entry.window.isDestroyed()) this.endTemporaryConversation(key);
    }
  }

  public async ensureNormalConversation(params: { key: string; providerId: ProviderId; accountId: string; partitionKey: string; forceNew?: boolean; abortSignal?: AbortSignal }): Promise<TemporaryConversationHandle> {
    const previous = this.normalConversations.get(params.key);
    if (previous && !params.forceNew) {
      if (previous.providerId !== params.providerId || previous.accountId !== params.accountId || previous.partitionKey !== params.partitionKey) {
        throw new Error('[CONVERSATION_BOUND] This conversation belongs to a different provider or account.');
      }
      if (previous.window.isDestroyed()) { this.endNormalConversation(params.key); throw new Error('[CONVERSATION_ENDED] The browser conversation has ended.'); }
      previous.lastActiveAt = Date.now();
      return this.toTemporaryConversationHandle(previous);
    }
    if (previous) this.endNormalConversation(params.key);
    if (this.temporaryConversations.size + this.normalConversations.size >= SessionManager.MAX_TEMPORARY_CONVERSATIONS) throw new Error('[CONVERSATION_LIMIT] Eight managed browser conversations are already open. End one before starting another.');
    const source = this.adapters.get(params.providerId);
    if (!(source instanceof CustomRecipeAdapter)) throw new Error('[CONVERSATION_UNSUPPORTED] This provider has no WebView recipe.');
    this.configureSession(params.partitionKey);
    const adapter = new CustomRecipeAdapter(source.recipe);
    adapter.setCustomPartition(params.partitionKey);
    const win = new BrowserWindow({ width: 1100, height: 800, show: false, title: `Transgentic - ${adapter.name} - Conversation`,
      webPreferences: { partition: params.partitionKey, nodeIntegration: false, contextIsolation: true, preload: getStealthPreloadPath() } });
    win.webContents.setUserAgent(SessionProfileManager.getNormalizedUserAgent());
    win.webContents.on('dom-ready', () => { win.webContents.executeJavaScript(SessionProfileManager.getPreloadCompatibilityScript(), true).catch(() => {}); });
    adapter.setWebContents(win.webContents);
    const now = Date.now();
    const entry: NormalConversationEntry = { key: params.key, mode: 'normal', selection: 'normal', providerId: params.providerId, accountId: params.accountId,
      partitionKey: params.partitionKey, sessionId: crypto.randomUUID(), generation: ++this.temporaryGeneration, state: 'preparing',
      recipeVersion: source.recipe.version, createdAt: now, lastActiveAt: now, window: win, adapter };
    this.normalConversations.set(params.key, entry);
    win.on('closed', () => { if (this.normalConversations.get(entry.key) === entry) {
      this.normalConversations.delete(entry.key); adapter.detach(); entry.state = 'ended'; this.notifyTemporaryConversations();
    }});
    try {
      await adapter.navigateToNewChat({ forceReload: true });
      if (params.abortSignal?.aborted) throw Object.assign(new Error('Request cancelled.'), { name: 'AbortError' });
      if (!await adapter.checkAuthStatus()) throw new Error('[CONVERSATION_LOGIN_REQUIRED] Sign in before using this provider.');
      entry.state = 'verified'; this.notifyTemporaryConversations();
      return this.toTemporaryConversationHandle(entry);
    } catch (error) { this.endNormalConversation(params.key); throw error; }
  }

  public endNormalConversation(key: string): boolean {
    const entry = this.normalConversations.get(key);
    if (!entry) return false;
    this.normalConversations.delete(key); entry.state = 'ended'; entry.adapter.detach();
    if (!entry.window.isDestroyed()) entry.window.close();
    this.notifyTemporaryConversations(); return true;
  }

  public endNormalConversations(providerId?: ProviderId, accountId?: string): void {
    for (const [key, entry] of Array.from(this.normalConversations.entries())) {
      if ((!providerId || entry.providerId === providerId) && (!accountId || entry.accountId === accountId)) this.endNormalConversation(key);
    }
  }

  private cleanupNormalConversations(): void {
    const cutoff = Date.now() - SessionManager.TEMPORARY_TTL_MS;
    for (const [key, entry] of this.normalConversations.entries()) if (entry.lastActiveAt < cutoff || entry.window.isDestroyed()) this.endNormalConversation(key);
  }

  public onStatusUpdate(callback: (statuses: Record<ProviderId, ProviderStatus>) => void): () => void {
    this.statusListeners.push(callback);
    return () => {
      this.statusListeners = this.statusListeners.filter((cb) => cb !== callback);
    };
  }

  private notifyStatusChange(): void {
    const all = this.getAllStatuses();
    for (const listener of this.statusListeners) {
      try {
        listener(all);
      } catch {}
    }
  }

  /**
   * Completely purges all browser storage data across all partitions and windows
   * (cookies, localStorage, indexedDB, cache, service workers, auth cache, etc.).
   */
  public async clearAllBrowserStorage(): Promise<{ clearedPartitions: number }> {
    this.endTemporaryConversations();
    this.endNormalConversations();
    // 1. Close all open drawer/background windows
    for (const [, win] of this.openWindows.entries()) {
      if (!win.isDestroyed()) {
        try { win.close(); } catch {}
      }
    }
    this.openWindows.clear();

    for (const [, win] of this.backgroundWindows.entries()) {
      if (!win.isDestroyed()) {
        try { win.close(); } catch {}
      }
    }
    this.backgroundWindows.clear();

    // 2. Detach adapters
    for (const adapter of this.adapters.values()) {
      try { adapter.detach(); } catch {}
    }

    // 3. Collect all active partitions
    const partitionKeys = new Set<string>();
    for (const adapter of this.adapters.values()) {
      partitionKeys.add(adapter.partition);
    }
    for (const key of this.partitionSessions.keys()) {
      partitionKeys.add(key);
    }
    try {
      const allAccounts = AccountRegistryManager.getAll();
      for (const store of Object.values(allAccounts)) {
        if (store && store.accounts) {
          for (const acc of store.accounts) {
            partitionKeys.add(acc.partitionKey);
          }
        }
      }
    } catch {}

    // 4. Clear storage on all collected sessions + default session
    let clearedCount = 0;
    const storagesToClear: any[] = [
      'cookies',
      'localstorage',
      'indexdb',
      'websql',
      'serviceworkers',
      'cachestorage',
      'shadercache',
      'filesystem',
    ];

    for (const key of partitionKeys) {
      try {
        const sess = session.fromPartition(key);
        await sess.clearStorageData({ storages: storagesToClear });
        await sess.clearCache();
        await sess.clearAuthCache();
        await sess.clearHostResolverCache();
        clearedCount++;
      } catch (err) {
        console.error(`[SessionManager] Failed to clear partition ${key}:`, err);
      }
    }

    try {
      await session.defaultSession.clearStorageData({ storages: storagesToClear });
      await session.defaultSession.clearCache();
      await session.defaultSession.clearAuthCache();
    } catch {}

    // 5. Reset internal states
    for (const [id, current] of this.statuses.entries()) {
      current.isAuthenticated = false;
      current.state = 'disconnected';
    }
    this.notifyStatusChange();

    return { clearedPartitions: clearedCount };
  }

  public destroy(): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
    this.endTemporaryConversations();
    this.endNormalConversations();
  }
}

export const globalSessionManager = new SessionManager();
