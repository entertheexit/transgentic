import { readMediaResponse } from './providerResponse.js';
import { providerApiKey } from '../security/providerCredentials.js';
import type { ServiceManifestEntry } from '../../shared/types.js';
import type { MediaCapability, MediaPreferences } from '../../shared/media.js';
import type { SpeechRecipe } from '../../shared/recipeCatalog.js';

export function parseSpeechRecipe(value: unknown): SpeechRecipe | undefined {
  if (value === undefined) return undefined;
  const raw = value as Partial<SpeechRecipe> | null;
  if (raw?.operation !== 'openai-speech' || (raw.responseFormat !== undefined && !['wav', 'mp3'].includes(raw.responseFormat)) || !raw.models?.length || !raw.voices?.length ||
      ![raw.models, raw.voices].every(list => Array.isArray(list) && list.length <= 100 &&
        list.every(item => typeof item === 'string' && /^[\w./:-]{1,128}$/.test(item)))) {
    throw new Error('Invalid speech model or voice declaration');
  }
  return { operation: raw.operation, models: raw.models, voices: raw.voices, responseFormat: raw.responseFormat };
}

export function speechCapability(service: ServiceManifestEntry, model?: string): MediaCapability | undefined {
  const recipe = service.speech;
  if (!recipe) return undefined;
  const selected = model || recipe.models[0];
  const ready = service.enabled && service.recipeInstalled !== false && !!service.baseUrl && !!providerApiKey(service) && recipe.models.includes(selected);
  return { provider: service.id, title: service.name, mode: 'audio', model: selected, available: ready,
    unavailable_reason: ready ? undefined : 'Configure the provider key, endpoint and a supported speech model.',
    settings: [{ key: 'voice', type: 'enum', label: 'Voice', default: recipe.voices[0],
      options: recipe.voices.map(voice => ({ value: voice, label: voice })) }] };
}

export function resolveSpeech(service: ServiceManifestEntry, model: string | undefined, preferences?: MediaPreferences) {
  const capability = speechCapability(service, model);
  if (!capability?.available) throw new Error(capability?.unavailable_reason || 'No speech recipe installed.');
  const settings = { ...preferences?.settings, ...preferences?.provider_settings?.[service.id] };
  if (Object.keys(settings).some(key => key !== 'voice')) throw new Error('Unsupported speech setting.');
  const voice = settings.voice ?? service.speech!.voices[0];
  if (typeof voice !== 'string' || !service.speech!.voices.includes(voice)) throw new Error('Unsupported voice.');
  return { model: capability.model!, voice };
}

export async function synthesizeSpeech(service: ServiceManifestEntry, input: string,
  selection: { model: string; voice: string }, signal?: AbortSignal): Promise<Buffer> {
  const apiKey = providerApiKey(service);
  const endpoint = new URL(service.baseUrl!.replace(/\/+$/, '') + '/audio/speech');
  if (endpoint.protocol !== 'https:' || !apiKey) throw new Error('Speech requires HTTPS and an API key.');
  let response: Response;
  try {
    response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selection, input, response_format: service.speech?.responseFormat ?? 'mp3' }) });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('[SUBMISSION_UNCERTAIN] Speech request interrupted after submission.');
  }
  return readMediaResponse(response, signal);
}
