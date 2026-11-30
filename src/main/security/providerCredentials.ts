import { apiConnectionStatus } from '../registry/apiConnection.js';
import { safeStorage } from 'electron';
import type { ServiceManifestEntry, ServicesManifest } from '../../shared/types.js';

export interface StoredCredential {
  apiKey?: string;
  encryptedApiKey?: string;
}

function requireKeychain() {
  if (!safeStorage?.isEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('Unlock your system keychain to store or use an API credential.');
  }
}

export function sealApiKey(secret: string): string | undefined {
  if (!secret.trim()) return undefined;
  requireKeychain();
  return safeStorage.encryptString(secret.trim()).toString('base64');
}

export function providerApiKey(service?: StoredCredential): string | undefined {
  if (!service?.encryptedApiKey) return service?.apiKey || undefined;
  requireKeychain();
  return safeStorage.decryptString(Buffer.from(service.encryptedApiKey, 'base64'));
}

export function publicManifest(manifest: ServicesManifest): ServicesManifest {
  const services: Record<string, ServiceManifestEntry> = {};
  for (const [id, entry] of Object.entries(manifest.services)) {
    const { apiKey, encryptedApiKey, ...settings } = entry as ServiceManifestEntry & StoredCredential;
    const hasApiKey = Boolean(apiKey || encryptedApiKey);
    services[id] = { ...settings,
      ...(entry.providerType === 'api' && { apiConnectionStatus: apiConnectionStatus(entry, hasApiKey) }), ...(settings.recipeInstalled === false && { enabled: false, hidden: true }), hasApiKey };
  }
  return { ...manifest, services };
}
