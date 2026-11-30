import { afterEach, expect, it, vi } from 'vitest';
import { fetchRecipeCatalog } from '../src/main/registry/githubRecipeCatalog';
import { initialRecipeReleases } from '../src/main/registry/initialRecipeReleases';
import { catalogIdentity } from '../src/shared/recipeCatalog';

afterEach(() => vi.unstubAllGlobals());

it('keeps local API engines separate and recommends only the former WebViews', () => {
  expect(catalogIdentity('ollama-local.api')).toMatchObject({ local: true, providerType: 'api' });
  expect(catalogIdentity('claude.webview')?.recommended).toBe(true);
  expect(catalogIdentity('claude.api')?.recommended).toBe(false);
  expect(catalogIdentity('../claude.api')).toBeUndefined();
});

it('lists released and unreleased recipes without downloading assets', async () => {
  const repo = (name: string) => ({ owner: { login: 'transgentic' }, name });
  const digest = 'sha256:' + 'a'.repeat(64);
  const fetch = vi.fn(async (url: string) => {
    if (url.includes('/orgs/')) return Response.json([repo('claude.api'), repo('codex.cli'), repo('docs')]);
    if (url.endsWith('codex.cli/releases/latest')) return new Response(null, { status: 404 });
    if (url.endsWith('claude.api/releases/latest')) return Response.json({
      tag_name: 'v1.2.0', body: 'Unrelated release notes', assets: [{ id: 12, name: 'claude.api.recipe.json', digest }],
    });
    if (url.endsWith('/v1.2.0/recipe.json')) return Response.json({ repository: 'claude.api', providerType: 'api', title: 'Claude', iconName: 'Brain' });
    throw new Error('Unexpected asset fetch');
  });
  vi.stubGlobal('fetch', fetch);
  const recipes = await fetchRecipeCatalog();
  expect(recipes).toHaveLength(2);
  expect(recipes[0].title).toBe('Claude');
  expect(recipes[0].release).toEqual({ version: '1.2.0', assetId: 12, digest });
  expect(recipes[1].issue).toBe('No stable release yet');
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('retains a known release when one lookup fails and still checks other providers', async () => {
  const cached = catalogIdentity('openai.api')!;
  cached.release = { version: '1.0.1', assetId: 123, digest: 'sha256:' + 'a'.repeat(64) };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/orgs/')) return Response.json(['openai.api', 'claude.api'].map(name => ({ name, owner: { login: 'transgentic' } })));
    return new Response(null, { status: url.includes('openai.api') ? 503 : 404 });
  }));
  const result = await fetchRecipeCatalog([cached]);
  expect(result[0]).toMatchObject({ release: cached.release, issue: 'Could not check the latest release.' });
  expect(result[1]).toMatchObject({ repository: 'claude.api', issue: 'No stable release yet' });
});

it('honors an explicit refresh during a cache read and keeps profiles independent', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadRecipeCatalog } = await import('../src/main/registry/githubRecipeCatalog');
  const directories = await Promise.all([0, 1].map(() => mkdtemp(join(tmpdir(), 'recipe-catalog-'))));
  try {
    await Promise.all(directories.map((directory, i) => writeFile(join(directory, 'recipe-catalog-v1.json'),
      JSON.stringify({ checkedAt: Date.now(), recipes: [catalogIdentity(i ? 'claude.api' : 'openai.api')] }))));
    const fetch = vi.fn(async () => Response.json([]));
    vi.stubGlobal('fetch', fetch);
    const [, other, refreshed] = await Promise.all([
      loadRecipeCatalog(directories[0], false),
      loadRecipeCatalog(directories[1], false),
      loadRecipeCatalog(directories[0], true),
    ]);
    expect(other.recipes[0].repository).toBe('claude.api');
    expect(refreshed.recipes).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    await Promise.all(directories.map(directory => rm(directory, { recursive: true, force: true })));
  }
});

it('offers verified release metadata on first launch when discovery is rate limited', async () => {
  const { loadRecipeCatalog } = await import('../src/main/registry/githubRecipeCatalog');
  const fetch = vi.fn(async () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
  vi.stubGlobal('fetch', fetch);
  const snapshot = await loadRecipeCatalog('/nonexistent-transgentic-catalog-test', false);
  expect(snapshot.warning).toContain('request limit');
  expect(snapshot.checkedAt).toBe(0);
  expect(snapshot.recipes.filter(recipe => recipe.recommended)).toHaveLength(5);
  expect(snapshot.recipes.filter(recipe => recipe.local).map(recipe => recipe.repository).sort())
    .toEqual(['lmstudio-local.api', 'ollama-local.api']);
  expect(snapshot.recipes.every(recipe => /^sha256:[a-f0-9]{64}$/.test(recipe.release?.digest ?? ''))).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('uses newer packaged release metadata when the previous app cached an older release', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadRecipeCatalog } = await import('../src/main/registry/githubRecipeCatalog');
  const directory = await mkdtemp(join(tmpdir(), 'recipe-upgrade-'));
  try {
    const release = { version: '1.0.0', assetId: 1, digest: 'sha256:' + 'a'.repeat(64) };
    const recipes = [
      { ...catalogIdentity('groq.api'), release },
      { ...catalogIdentity('openai.api'), release: { ...release, version: '9.0.0' } },
      { ...catalogIdentity('mistral.api'), issue: 'No stable release yet' },
    ];
    await writeFile(join(directory, 'recipe-catalog-v1.json'), JSON.stringify({ checkedAt: 0, recipes }));
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const snapshot = await loadRecipeCatalog(directory, false);
    const groq = initialRecipeReleases().find(item => item.repository === 'groq.api')!;
    expect(snapshot.recipes[0].title).toBe(groq.title);
    expect(snapshot.recipes.map(item => item.release?.version)).toEqual([groq.release!.version, '9.0.0', undefined]);
    expect(snapshot.recipes[0].release?.digest).not.toBe(release.digest);
    expect(snapshot.warning).toContain('offline');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('uses legacy tagged manifests and reuses metadata for an unchanged verified release', async () => {
  const repository = 'claude.api';
  const digest = 'sha256:' + 'a'.repeat(64);
  const request = vi.fn(async (url: string) => {
    if (url.includes('/orgs/')) return Response.json([{ name: repository, owner: { login: 'transgentic' } }]);
    if (url.endsWith('/latest')) return Response.json({ tag_name: 'v1.0.0', assets: [{ id: 1, name: repository + '.recipe.json', digest }] });
    if (url.endsWith('/v1.0.0/recipe.json')) return new Response(null, { status: 404 });
    if (url.endsWith('/v1.0.0/claude.api.recipe.json')) return Response.json({ repository, providerType: 'api', title: 'Claude' });
    throw new Error('Unexpected URL');
  });
  vi.stubGlobal('fetch', request);
  const first = await fetchRecipeCatalog();
  expect(first[0]).toMatchObject({ title: 'Claude', metadataDigest: digest });
  request.mockClear();
  expect(await fetchRecipeCatalog(first)).toEqual(first);
  expect(request).toHaveBeenCalledTimes(2);
});
