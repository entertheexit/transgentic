import type { ServiceManifestEntry } from '../../shared/types.js';
import type { MediaCapability, MediaPreferences } from '../../shared/media.js';
import type { MusicRecipe } from '../../shared/recipeCatalog.js';
import { providerApiKey } from '../security/providerCredentials.js';
import { cloudRecipeBaseUrl } from '../../shared/recipeCatalog.js';
import { readMediaResponse } from './providerResponse.js';

export async function generateGoogleMusic(baseUrl: string, key: string, model: string, input: string, signal?: AbortSignal): Promise<Buffer> {
  const base = cloudRecipeBaseUrl(baseUrl);
  if (!base.endsWith('/openai')) throw new Error('The Google music recipe requires the Google OpenAI-compatible base URL.');
  const endpoint = base.slice(0, -'/openai'.length) + '/interactions';
  signal?.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST', signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'Api-Revision': '2026-05-20', 'x-goog-api-key': key },
      body: JSON.stringify({ model, input }),
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error('[SUBMISSION_UNCERTAIN] Music generation request was interrupted.');
  }
  const bytes = await readMediaResponse(response, signal);
  const interaction = JSON.parse(bytes.toString('utf8'));
  let audio: string | undefined;
  for (const step of interaction.steps || []) {
    if (step.type !== 'model_output') continue;
    for (const block of step.content || []) {
      if (block.type === 'audio' && typeof block.data === 'string' && block.data) audio = block.data;
    }
  }
  if (!audio) throw new Error('[MEDIA_NOT_GENERATED] Google returned no generated music.');
  return Buffer.from(audio, 'base64');
}

export function parseMusicRecipe(value: unknown): MusicRecipe | undefined {
  if (value === undefined) return undefined;
  const recipe = value as Partial<MusicRecipe> | null;
  if (recipe?.operation !== 'google-lyria' || !Array.isArray(recipe.models) || !recipe.models.length ||
      !recipe.models.every(id => typeof id === 'string' && /^[\w./:-]{1,128}$/.test(id))) {
    throw new Error('Invalid music generation recipe.');
  }
  return { operation: recipe.operation, models: recipe.models };
}

export function musicCapability(service: ServiceManifestEntry, model?: string): MediaCapability | undefined {
  if (!service.musicGeneration) return undefined;
  const selected = model || service.musicGeneration.models[0];
  return { provider: service.id, title: service.name, mode: 'music', model: selected, settings: [],
    available: Boolean(service.enabled && service.recipeInstalled !== false && service.baseUrl &&
      providerApiKey(service) && service.musicGeneration.models.includes(selected)) };
}

export function resolveMusic(service: ServiceManifestEntry, model?: string, preferences?: MediaPreferences): string {
  const capability = musicCapability(service, model);
  if (!capability?.available) throw new Error('Configure the music provider endpoint, key and supported model.');
  if (Object.keys({ ...preferences?.settings, ...preferences?.provider_settings?.[service.id] }).length) {
    throw new Error('This music recipe uses provider defaults for generation settings.');
  }
  return capability.model!;
}
