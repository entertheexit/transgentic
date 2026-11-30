import { ProviderHttpError } from '../registry/apiConnection.js';
import type { ServiceManifestEntry } from '../../shared/types.js';
import type { MediaCapability, MediaPreferences } from '../../shared/media.js';
import type { VideoRecipe } from '../../shared/recipeCatalog.js';
import { providerApiKey } from '../security/providerCredentials.js';
import { setTimeout as delay } from 'node:timers/promises';
import { cloudRecipeBaseUrl } from '../../shared/recipeCatalog.js';
import { readMediaResponse } from './providerResponse.js';

function requestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new Error('[SUBMISSION_UNCERTAIN] Video provider returned an invalid job ID.');
  }
  return value;
}

export async function submitXaiVideo(baseUrl: string, key: string, model: string, prompt: string, signal?: AbortSignal): Promise<string> {
  const url = cloudRecipeBaseUrl(baseUrl) + '/videos/generations';
  signal?.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt }),
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error('[SUBMISSION_UNCERTAIN] Video submission was interrupted.');
  }
  if (!response.ok) throw new ProviderHttpError(response.status, 'Video submission returned HTTP ' + response.status);
  const payload = await response.json().catch(() => ({}));
  return requestId(payload?.request_id);
}

export async function pollXaiVideo(baseUrl: string, key: string, id: string, signal?: AbortSignal): Promise<Buffer> {
  const url = cloudRecipeBaseUrl(baseUrl) + '/videos/' + requestId(id);
  const timeout = AbortSignal.timeout(15 * 60 * 1000);
  const polling = signal ? AbortSignal.any([signal, timeout]) : timeout;
  for (;;) {
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + key }, redirect: 'error', signal: polling });
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
    } else {
      if (!response.ok) throw new ProviderHttpError(response.status, 'Video status returned HTTP ' + response.status);
      const job = await response.json();
      if (job.status === 'done') {
        const asset = new URL(job.video?.url);
        if (asset.protocol !== 'https:' || asset.username || asset.password ||
            !(asset.hostname === 'x.ai' || asset.hostname.endsWith('.x.ai'))) {
          throw new Error('Unexpected video artifact origin.');
        }
        return readMediaResponse(await fetch(asset, { redirect: 'error', signal: polling }), polling);
      }
      if (job.status === 'failed') throw new Error('Video provider reported generation failure.');
      if (job.status !== 'pending') throw new Error('Video provider returned an unknown job state.');
    }
    await delay(5000, undefined, { signal: polling });
  }
}

export function parseVideoRecipe(value: unknown): VideoRecipe | undefined {
  if (value === undefined) return undefined;
  const recipe = value as Partial<VideoRecipe> | null;
  if (recipe?.operation !== 'xai-video' || !Array.isArray(recipe.models) || !recipe.models.length ||
      !recipe.models.every(id => typeof id === 'string' && /^[\w./:-]{1,128}$/.test(id))) {
    throw new Error('Invalid video generation recipe.');
  }
  return { operation: recipe.operation, models: recipe.models };
}

export function videoCapability(service: ServiceManifestEntry, model?: string): MediaCapability | undefined {
  if (!service.videoGeneration) return undefined;
  const selected = model || service.videoGeneration.models[0];
  return { provider: service.id, title: service.name, mode: 'video', model: selected, settings: [],
    available: Boolean(service.enabled && service.recipeInstalled !== false && service.baseUrl &&
      providerApiKey(service) && service.videoGeneration.models.includes(selected)) };
}

export function resolveVideo(service: ServiceManifestEntry, model?: string, preferences?: MediaPreferences): string {
  const capability = videoCapability(service, model);
  if (!capability?.available) throw new Error('Configure the video provider endpoint, key and supported model.');
  if (Object.keys({ ...preferences?.settings, ...preferences?.provider_settings?.[service.id] }).length) {
    throw new Error('This video recipe uses provider defaults for generation settings.');
  }
  return capability.model!;
}
