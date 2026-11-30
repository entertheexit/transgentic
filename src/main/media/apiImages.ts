import { readMediaResponse } from './providerResponse.js';
import { providerApiKey } from '../security/providerCredentials.js';
import type { ServiceManifestEntry } from '../../shared/types.js';
import type { ImageRecipe } from '../../shared/recipeCatalog.js';
import type { MediaCapability, MediaPreferences } from '../../shared/media.js';

export function parseImageRecipe(value: unknown): ImageRecipe | undefined {
  if (value === undefined) return undefined;
  const raw = value as Partial<ImageRecipe> | null;
  if ((raw?.operation !== 'openai-images' && raw?.operation !== 'together-images') || !Array.isArray(raw.models) || !raw.models.length ||
      !raw.models.every(model => typeof model === 'string' && /^[\w./:-]{1,128}$/.test(model)) ||
      !Array.isArray(raw.sizes) || !raw.sizes.length || !raw.sizes.every(size => /^\d{2,4}x\d{2,4}$/.test(size))) {
    throw new Error('Invalid image recipe');
  }
  return { operation: raw.operation, models: raw.models, sizes: raw.sizes };
}

export function imageCapability(service: ServiceManifestEntry, model?: string): MediaCapability | undefined {
  const image = service.imageGeneration;
  if (!image) return undefined;
  const selected = model || image.models[0];
  return { provider: service.id, title: service.name, mode: 'image', model: selected,
    available: !!(service.enabled && service.recipeInstalled !== false && service.baseUrl && providerApiKey(service) && image.models.includes(selected)),
    settings: [{ key: 'size', label: 'Image size', type: 'enum', default: image.sizes[0],
      options: image.sizes.map(size => ({ value: size, label: size })) }] };
}

export function resolveImage(service: ServiceManifestEntry, model?: string, preferences?: MediaPreferences) {
  const capability = imageCapability(service, model);
  if (!capability?.available) throw new Error('Configure an image provider key, endpoint and supported model.');
  const options = { ...preferences?.settings, ...preferences?.provider_settings?.[service.id] };
  if (Object.keys(options).some(key => key !== 'size')) throw new Error('Unsupported image setting.');
  const size = options.size ?? service.imageGeneration!.sizes[0];
  if (typeof size !== 'string' || !service.imageGeneration!.sizes.includes(size)) throw new Error('Unsupported image size.');
  return { model: capability.model!, size };
}

export async function generateApiImage(service: ServiceManifestEntry, prompt: string,
  selection: { model: string; size: string }, signal?: AbortSignal): Promise<Buffer> {
  const endpoint = new URL(service.baseUrl!.replace(/\/+$/, '') + '/images/generations');
  const key = providerApiKey(service);
  if (endpoint.protocol !== 'https:' || !key) throw new Error('Image generation requires HTTPS and a provider key.');
  const [width, height] = selection.size.split('x').map(Number);
  const dimensions = service.imageGeneration?.operation === 'together-images'
    ? { width, height, response_format: 'base64' }
    : { size: selection.size };
  let response: Response;
  try {
    response = await fetch(endpoint, { method: 'POST', signal, redirect: 'error',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: selection.model, ...dimensions, prompt, n: 1 }) });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('[SUBMISSION_UNCERTAIN] Image request interrupted after submission.');
  }
  const bytes = await readMediaResponse(response, signal);
  const encoded = JSON.parse(bytes.toString('utf8')).data?.[0]?.b64_json;
  if (typeof encoded !== 'string' || !encoded.length) throw new Error('[MEDIA_NOT_GENERATED] Missing generated image.');
  return Buffer.from(encoded, 'base64');
}
