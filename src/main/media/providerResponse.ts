import { ProviderHttpError } from '../registry/apiConnection.js';
export async function readMediaResponse(response: Response, signal?: AbortSignal): Promise<Buffer> {
  if (!response.ok) throw new ProviderHttpError(response.status, 'Media provider returned HTTP ' + response.status);
  if (!response.body) throw new Error('[MEDIA_NOT_GENERATED] Media provider returned no output.');

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read().catch(() => {
        signal?.throwIfAborted();
        throw new Error('[SUBMISSION_UNCERTAIN] Media provider response was interrupted after submission.');
      });
      if (done) break;
      length += value.byteLength;
      if (length > 100 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('Provider output exceeds the media limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!length) throw new Error('[MEDIA_NOT_GENERATED] Media provider returned no output.');
  return Buffer.concat(chunks, length);
}
