import { expect, it } from 'vitest';
import type { ServiceManifestEntry } from '../src/shared/types';
import { apiConnectionStatus, observeApiRequest, ProviderHttpError, resetApiConnection } from '../src/main/registry/apiConnection';

it('tracks verified requests, authentication, network failure and recovery per endpoint configuration', async () => {
  const service = { id: 'api_example', recipeRepository: 'example.api', baseUrl: 'https://example.test' } as ServiceManifestEntry;
  expect(apiConnectionStatus(service, false)).toBe('Needs setup');
  expect(apiConnectionStatus({ ...service, recipeRepository: undefined }, false)).toBe('Configured');
  const status = () => apiConnectionStatus(service, true);
  expect(status()).toBe('Configured');
  await observeApiRequest(service, async () => 'ok');
  expect(status()).toBe('Connected');
  for (const code of [401, 403]) {
    await expect(observeApiRequest(service, async () => { throw new ProviderHttpError(code, 'denied'); })).rejects.toThrow('denied');
    expect(status()).toBe('Authentication failed');
  }
  await expect(observeApiRequest(service, async () => { throw new TypeError('network'); })).rejects.toThrow('network');
  expect(status()).toBe('Connection failed');
  await observeApiRequest(service, async () => 'ok');
  expect(status()).toBe('Connected');
  const oldRequest = observeApiRequest(service, async () => 'ok');
  resetApiConnection(service.id);
  await oldRequest;
  expect(status()).toBe('Configured');
});
