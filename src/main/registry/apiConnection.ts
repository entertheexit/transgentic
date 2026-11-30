import type { ServiceManifestEntry } from '../../shared/types.js';

type Result = 'Connected' | 'Authentication failed' | 'Connection failed';

export class ProviderHttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

// Each request captures the current record. Edits invalidate even an in-flight result.
const records = new Map<string, { result?: Result }>();
let onChange: (() => void) | undefined;

export function onApiConnectionChange(listener: () => void) { onChange = listener; }

export function resetApiConnection(id: string) { records.delete(id); }

export function apiConnectionStatus(service: ServiceManifestEntry, hasKey: boolean) {
  if (!service.baseUrl || (service.recipeRepository && !hasKey)) return 'Needs setup';
  return records.get(service.id)?.result ?? 'Configured';
}

export async function observeApiRequest<T>(service: ServiceManifestEntry | undefined, request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!service) return request();
  const id = service.id;
  const record = records.get(id) ?? {};
  records.set(service.id, record);
  function update(result: Result) {
    if (records.get(id) === record && record.result !== result) {
      record.result = result;
      onChange?.();
    }
  }
  try {
    const response = await request();
    update('Connected');
    return response;
  } catch (error) {
    if (!signal?.aborted) {
      if (error instanceof ProviderHttpError) {
        if (error.status === 401 || error.status === 403) update('Authentication failed');
        else if (error.status >= 500) update('Connection failed');
      } else update('Connection failed');
    }
    throw error;
  }
}
