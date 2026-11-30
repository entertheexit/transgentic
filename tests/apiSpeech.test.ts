import { publicManifest } from '../src/main/security/providerCredentials.js';
import { afterEach, expect, it, vi } from 'vitest';
import { TransgenticMcpServer } from '../src/main/mcp/server.js';
import { ServiceManifestManager } from '../src/main/registry/serviceManifest.js';
import { globalAssetManager } from '../src/main/storage/assetManager.js';
import { validateMediaArtifact } from '../src/main/media/artifacts.js';

vi.mock('../src/main/media/artifacts.js', () => ({ validateMediaArtifact: vi.fn() }));
vi.mock('electron', () => ({ app: undefined }));
afterEach(() => vi.restoreAllMocks());

it('routes speech to the declared voice and returns the validated Audio artifact', async () => {
  const service = { ...ServiceManifestManager.getManifest().services.chatgpt, id: 'api_openai', enabled: true,
    providerType: 'api' as const, apiKey: 'test', baseUrl: 'https://api.example/v1',
    speech: { operation: 'openai-speech' as const, voices: ['coral'], models: ['speech-model'] } };
  vi.spyOn(ServiceManifestManager, 'getManifest').mockReturnValue({ version: '1', services: { api_openai: service } });
  vi.spyOn(ServiceManifestManager, 'isServiceEnabled').mockReturnValue(true);
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('fixture audio'));
  const saved = { fileName: 'speech.mp3', filePath: '/tmp/Library/Audio/speech.mp3', relativePath: './Library/Audio/speech.mp3', sizeBytes: 13 };
  const save = vi.spyOn(globalAssetManager, 'saveMediaAsset').mockResolvedValue(saved);
  const server = new TransgenticMcpServer();
  const result = await server.orchestratePrompt('Welcome aboard', 'audio', 'api_openai', undefined, undefined,
    undefined, 'speech-test', true, false, true, { profile: 'plain', sessionId: 'test', isLoopback: false });
  expect(result.isError, result.content[0]?.text).not.toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(fetch.mock.calls[0][0])).toBe('https://api.example/v1/audio/speech');
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ voice: 'coral', model: 'speech-model', input: 'Welcome aboard' });
  expect(publicManifest(ServiceManifestManager.getManifest()).services.api_openai.apiConnectionStatus).toBe('Connected');
  expect(save).toHaveBeenCalledWith(expect.any(Buffer), 'audio', 'speech', undefined, 'audio');
  expect(validateMediaArtifact).toHaveBeenCalledWith(saved.filePath, 'audio');
  expect(result.structuredContent?.artifacts).toContain(saved.filePath);
});

it('routes image generation to the declared model and returns the validated image', async () => {
  const service = { ...ServiceManifestManager.getManifest().services.chatgpt, id: 'api_openai', enabled: true,
    providerType: 'api' as const, apiKey: 'test', baseUrl: 'https://api.example/v1',
    imageGeneration: { operation: 'openai-images' as const, sizes: ['1024x1024'], models: ['image-model'] } };
  vi.spyOn(ServiceManifestManager, 'getManifest').mockReturnValue({ version: '1', services: { api_openai: service } });
  vi.spyOn(ServiceManifestManager, 'isServiceEnabled').mockReturnValue(true);
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [{ b64_json: Buffer.from('fixture image').toString('base64') }] }));
  const saved = { fileName: 'image.png', filePath: '/tmp/Library/Images/image.png', relativePath: './Library/Images/image.png', sizeBytes: 13 };
  const save = vi.spyOn(globalAssetManager, 'saveMediaAsset').mockResolvedValue(saved);
  const server = new TransgenticMcpServer();
  const result = await server.orchestratePrompt('Welcome aboard', 'image', 'api_openai', undefined, undefined,
    undefined, 'speech-test', true, false, true, { profile: 'plain', sessionId: 'test', isLoopback: false });
  expect(result.isError, result.content[0]?.text).not.toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(fetch.mock.calls[0][0])).toBe('https://api.example/v1/images/generations');
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ size: '1024x1024', model: 'image-model', prompt: 'Welcome aboard' });
  expect(save).toHaveBeenCalledWith(expect.any(Buffer), 'image', 'image', undefined, 'image');
  expect(validateMediaArtifact).toHaveBeenCalledWith(saved.filePath, 'image');
  expect(result.structuredContent?.artifacts).toContain(saved.filePath);
});

it('distinguishes interrupted output from rejected and empty provider responses', async () => {
  const { readMediaResponse } = await import('../src/main/media/providerResponse.js');
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([1, 2])); },
    pull(controller) { controller.error(new Error('Connection reset')); },
  });
  await expect(readMediaResponse(new Response(stream))).rejects.toThrow('SUBMISSION_UNCERTAIN');
  await expect(readMediaResponse(new Response(null, { status: 401 }))).rejects.toThrow('HTTP 401');
  await expect(readMediaResponse(new Response(''))).rejects.toThrow('MEDIA_NOT_GENERATED');
});

it('sends Together image dimensions and requests inline image bytes', async () => {
  const { generateApiImage, parseImageRecipe } = await import('../src/main/media/apiImages.js');
  const service = { ...ServiceManifestManager.getManifest().services.chatgpt, apiKey: 'test',
    baseUrl: 'https://api.together.ai/v1', imageGeneration: parseImageRecipe({
      operation: 'together-images', models: ['black-forest-labs/FLUX.1.1-pro'], sizes: ['1024x1024'],
    }) };
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [{ b64_json: 'YWJj' }] }));
  const bytes = await generateApiImage(service, 'Square', { model: 'black-forest-labs/FLUX.1.1-pro', size: '1024x1024' });
  expect(bytes.toString()).toBe('abc');
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
    model: 'black-forest-labs/FLUX.1.1-pro', width: 1024, height: 1024, response_format: 'base64', n: 1, prompt: 'Square',
  });
});

it('requests WAV for a speech recipe that declares WAV output', async () => {
  const { parseSpeechRecipe, synthesizeSpeech } = await import('../src/main/media/speech.js');
  const model = 'canopylabs/orpheus-v1-english';
  const speech = parseSpeechRecipe({ operation: 'openai-speech', models: [model], voices: ['troy'], responseFormat: 'wav' });
  const service = { ...ServiceManifestManager.getManifest().services.chatgpt, speech, apiKey: 'test', baseUrl: 'https://api.groq.com/openai/v1' };
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('fixture'));
  await synthesizeSpeech(service, 'Welcome', { model, voice: 'troy' });
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ model, voice: 'troy', response_format: 'wav', input: 'Welcome' });
});

it('routes a text-to-video prompt through submission, polling and validated artifact storage', async () => {
  const service = { ...ServiceManifestManager.getManifest().services.chatgpt, id: 'api_xai', enabled: true,
    providerType: 'api' as const, apiKey: 'fixture', baseUrl: 'https://api.x.ai/v1',
    videoGeneration: { operation: 'xai-video' as const, models: ['video-model'] } };
  vi.spyOn(ServiceManifestManager, 'getManifest').mockReturnValue({ version: '1', services: { api_xai: service } });
  vi.spyOn(ServiceManifestManager, 'isServiceEnabled').mockReturnValue(true);
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ request_id: 'job' }))
    .mockResolvedValueOnce(Response.json({ status: 'done', video: { url: 'https://vidgen.x.ai/file.mp4' } }))
    .mockResolvedValueOnce(new Response('fixture video'));
  const filePath = '/tmp/Library/Videos/file.mp4';
  vi.spyOn(globalAssetManager, 'saveMediaAsset').mockResolvedValue({ fileName: 'file.mp4', filePath, relativePath: './Library/Videos/file.mp4', sizeBytes: 13 });
  const onMediaState = vi.fn();
  const result = await new TransgenticMcpServer().orchestratePrompt('A waterfall', 'video', 'api_xai', undefined, undefined,
    undefined, 'video-test', true, false, true, { profile: 'plain', sessionId: 'test', isLoopback: false, onMediaState });
  expect(onMediaState).toHaveBeenCalledWith({ provider: 'api_xai', remoteVideo: { requestId: 'job', baseUrl: service.baseUrl } });
  expect(result.isError, result.content[0]?.text).not.toBe(true);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(validateMediaArtifact).toHaveBeenCalledWith(filePath, 'video');
  expect(result.structuredContent?.artifacts).toContain(filePath);
});

it('routes a Google music recipe through Music and saves the generated track', async () => {
  const service = { ...ServiceManifestManager.getManifest().services.chatgpt, id: 'api_google_ai_studio', enabled: true,
    providerType: 'api' as const, apiKey: 'fixture', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    musicGeneration: { operation: 'google-lyria' as const, models: ['lyria-3.5'] } };
  vi.spyOn(ServiceManifestManager, 'getManifest').mockReturnValue({ version: '1', services: { api_google_ai_studio: service } });
  vi.spyOn(ServiceManifestManager, 'isServiceEnabled').mockReturnValue(true);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ steps: [{ type: 'model_output', content: [{ type: 'audio', data: 'YWJj' }] }] }));
  const filePath = '/tmp/Library/Music/track.mp3';
  vi.spyOn(globalAssetManager, 'saveMediaAsset').mockResolvedValue({ fileName: 'track.mp3', filePath, relativePath: './Library/Music/track.mp3', sizeBytes: 3 });
  const result = await new TransgenticMcpServer().orchestratePrompt('A melody', 'music', 'api_google_ai_studio', undefined, undefined,
    undefined, 'music-test', true, false, true, { profile: 'plain', sessionId: 'test', isLoopback: false });
  expect(result.isError, result.content[0]?.text).not.toBe(true);
  expect(validateMediaArtifact).toHaveBeenCalledWith(filePath, 'music');
  expect(result.structuredContent?.artifacts).toContain(filePath);
});
