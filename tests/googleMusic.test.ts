import { afterEach, expect, it, vi } from 'vitest';
import { generateGoogleMusic } from '../src/main/media/googleMusic.js';

afterEach(() => vi.unstubAllGlobals());

it('extracts generated music from interleaved lyrics and audio', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ steps: [
    { type: 'user_input', content: [{ type: 'audio', data: 'ignored' }] },
    { type: 'model_output', content: [{ type: 'text', text: 'lyrics' }, { type: 'audio', data: 'YWJj' }] },
  ] }));
  vi.stubGlobal('fetch', fetch);
  const output = await generateGoogleMusic('https://generativelanguage.googleapis.com/v1beta/openai/', 'fixture', 'lyria-3.5', 'A guitar melody');
  expect(output.toString()).toBe('abc');
  expect(fetch).toHaveBeenCalledWith('https://generativelanguage.googleapis.com/v1beta/interactions', expect.objectContaining({
    body: JSON.stringify({ model: 'lyria-3.5', input: 'A guitar melody' }),
    headers: expect.objectContaining({ 'x-goog-api-key': 'fixture', 'Api-Revision': '2026-05-20' }),
  }));
});

it('rejects a lyrics-only result', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ steps: [{ type: 'model_output', content: [{ type: 'text', text: 'lyrics' }] }] })));
  await expect(generateGoogleMusic('https://provider.example/v1beta/openai', 'fixture', 'lyria-3.5', 'A melody')).rejects.toThrow('MEDIA_NOT_GENERATED');
});
