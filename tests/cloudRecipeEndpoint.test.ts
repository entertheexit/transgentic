import { afterEach, expect, it, vi } from 'vitest';
import { LocalLlmClient } from '../src/main/localllm/localLlmClient.js';

afterEach(() => vi.unstubAllGlobals());

it.each(['/openai/v1', '/api/v3', '/v1beta/openai'])('discovers models under the configured API path %s', async path => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'account-model' }] }));
  vi.stubGlobal('fetch', fetch);
  const base = 'https://provider.example' + path;
  await expect(LocalLlmClient.fetchModels(base + '/', 'custom', 'fixture', true)).resolves.toEqual(['account-model']);
  expect(fetch).toHaveBeenCalledWith(base + '/models', expect.objectContaining({
    redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer fixture' }),
  }));
});

it('rejects a saved insecure cloud endpoint before model discovery', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(LocalLlmClient.fetchModels('http://provider.example/v1', 'custom', 'fixture', true)).rejects.toThrow('HTTPS');
  expect(fetch).not.toHaveBeenCalled();
});
