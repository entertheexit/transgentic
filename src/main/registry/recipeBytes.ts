export async function readRecipeBytes(response: Response): Promise<Buffer> {
  if (!response.body) throw new Error('Missing recipe data');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 2 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('Recipe exceeds the size limit');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
