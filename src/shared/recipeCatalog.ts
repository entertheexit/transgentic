export type RecipeProviderType = 'webview' | 'cli' | 'api';

export interface CatalogRecipe {
  title?: string;
  metadataDigest?: string;
  providerId?: string;
  iconName?: string;
  repository: string;
  providerType: RecipeProviderType;
  recommended: boolean;
  configured?: boolean;
  installedVersion?: string;
  local: boolean;
  release?: { version: string; digest: string; assetId: number };
  issue?: string;
}

const recommended = new Set([
  'chatgpt.webview', 'claude.webview', 'gemini.webview', 'grok.webview', 'meta.webview',
]);
const local = new Set(['lmstudio-local.api', 'ollama-local.api']);

export function catalogIdentity(repository: string): CatalogRecipe | undefined {
  const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.(webview|cli|api)$/.exec(repository);
  if (!match) return undefined;
  return {
    repository,
    providerType: match[2] as RecipeProviderType,
    recommended: recommended.has(repository),
    local: local.has(repository),
  };
}

export interface RecipeCatalogSnapshot {
  recipes: CatalogRecipe[];
  source?: 'workspace' | 'support';
  checkedAt: number;
  warning?: string;
}

export const recipeVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function compareRecipeVersions(left: string, right: string): number {
  if (!recipeVersionPattern.test(left) || !recipeVersionPattern.test(right)) {
    throw new Error('Invalid recipe version');
  }
  const a = left.split('.').map(BigInt);
  const b = right.split('.').map(BigInt);
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

export function runtimeProviderId(repository: string): string {
  const identity = catalogIdentity(repository);
  if (!identity) throw new Error('Invalid recipe repository');
  const slug = repository.split('.')[0];
  return identity.providerType === 'webview' ? slug : identity.providerType + '_' + slug.replaceAll('-', '_');
}

export interface LocalRecipePreset {
  iconName?: string;
  preset: 'ollama' | 'lmstudio';
  name: string;
  defaultUrl: string;
  desc: string;
}

export interface SpeechRecipe {
  operation: 'openai-speech';
  responseFormat?: 'mp3' | 'wav';
  models: string[];
  voices: string[];
}

export interface ImageRecipe {
  operation: 'openai-images' | 'together-images';
  models: string[];
  sizes: string[];
}

export interface VideoRecipe {
  operation: 'xai-video';
  models: string[];
}

export interface MusicRecipe {
  operation: 'google-lyria';
  models: string[];
}

export interface CloudRecipe {
  iconName?: string;
  musicGeneration?: MusicRecipe;
  videoGeneration?: VideoRecipe;
  imageGeneration?: ImageRecipe;
  speech?: SpeechRecipe;
  repository: string;
  id: string;
  title: string;
  version: string;
  protocol: 'openai';
  setupInstructions?: string;
  defaultModelId?: string;
  baseUrl: string;
}

export function cloudRecipeBaseUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Cloud API recipes require an HTTPS base URL without credentials, query parameters, or a fragment.');
  }
  return url.href.replace(/\/+$/, '');
}
