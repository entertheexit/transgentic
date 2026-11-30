import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { catalogIdentity } from '../src/shared/recipeCatalog';
import { installedVersion, installOfficialRecipe, readLocalRecipePresets } from '../src/main/registry/officialRecipes';

afterEach(() => vi.unstubAllGlobals());

it('preserves the active recipe on checksum failure and archives it on successful update', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'official-recipe-'));
  const recipe = catalogIdentity('openai.api')!;
  const configureRelease = (version: string) => {
    const body = JSON.stringify({ repository: recipe.repository, providerType: 'api', id: 'api_openai',
      schemaVersion: 1, title: 'OpenAI', baseUrl: 'https://api.openai.com/v1', version, protocol: 'openai' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    recipe.release = { version, digest: 'sha256:' + createHash('sha256').update(body).digest('hex'), assetId: 10 };
    return body;
  };
  try {
    const original = configureRelease('1.0.0');
    await installOfficialRecipe(directory, recipe, '2.4.4');
    const target = join(directory, 'Support', 'openai.api', 'recipe.json');
    for (const damaged of ['{', original.replace('OpenAI', 'Modified')]) {
      await writeFile(target, damaged);
      expect(await installedVersion(directory, recipe.repository, recipe.release)).toBeUndefined();
      await installOfficialRecipe(directory, recipe, '2.4.4');
      expect(await readFile(target, 'utf8')).toBe(original);
    }
    configureRelease('1.0.1');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('broken')));
    await expect(installOfficialRecipe(directory, recipe, '2.4.4')).rejects.toThrow('checksum');
    expect(await installedVersion(directory, recipe.repository)).toBe('1.0.0');
    configureRelease('1.0.1');
    await installOfficialRecipe(directory, recipe, '2.4.4');
    expect(await installedVersion(directory, recipe.repository)).toBe('1.0.1');
    expect(await readFile(join(directory, 'History/Support/openai.api/1.0.0.recipe.json'), 'utf8')).toBe(original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('reads installed local presets offline and rejects a remote default on update', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'local-preset-'));
  const recipe = catalogIdentity('lmstudio-local.api')!;
  const release = (version: string, baseUrl: string) => {
    const bytes = JSON.stringify({ schemaVersion: 1, repository: recipe.repository, providerType: 'api',
      id: 'api_lmstudio_local', localPreset: 'lmstudio', protocol: 'openai', version,
      title: 'LM Studio', description: 'Local inference', baseUrl });
    recipe.release = { version, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), assetId: 11 };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes)));
  };
  try {
    release('1.0.0', 'http://127.0.0.1:1234');
    await installOfficialRecipe(directory, recipe, '2.4.4');
    release('1.0.1', 'https://external.example');
    await expect(installOfficialRecipe(directory, recipe, '2.4.4')).rejects.toThrow('loopback');
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Offline'); }));
    expect(await readLocalRecipePresets(directory)).toEqual([{ name: 'LM Studio', desc: 'Local inference',
      preset: 'lmstudio', defaultUrl: 'http://127.0.0.1:1234' }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
