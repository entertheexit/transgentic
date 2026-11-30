import { afterEach, expect, it, vi } from 'vitest';
import { pollXaiVideo, submitXaiVideo } from '../src/main/media/xaiVideo.js';

afterEach(() => vi.unstubAllGlobals());

it('retrieves a submitted video by ID without replaying the prompt or forwarding credentials to the artifact', async () => {
  const base = 'https://api.x.ai/v1';
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ request_id: 'remote-job' }))
    .mockResolvedValueOnce(Response.json({ status: 'done', video: { url: 'https://vidgen.x.ai/output.mp4' } }))
    .mockResolvedValueOnce(new Response('fixture video'));
  vi.stubGlobal('fetch', fetch);
  const id = await submitXaiVideo(base, 'fixture-key', 'video-model', 'A waterfall');
  expect((await pollXaiVideo(base, 'fixture-key', id)).toString()).toBe('fixture video');
  expect(fetch.mock.calls[1][0]).toBe(base + '/videos/remote-job');
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
  expect(fetch.mock.calls[2][1]).not.toHaveProperty('headers');
});

it('rejects failed jobs without another submission', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ status: 'failed' }));
  vi.stubGlobal('fetch', fetch);
  await expect(pollXaiVideo('https://api.x.ai/v1', 'fixture', 'job')).rejects.toThrow('generation failure');
  expect(fetch).toHaveBeenCalledTimes(1);
});
