import { readRecipeBytes } from './recipeBytes.js';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RecipeCatalogSnapshot } from '../../shared/recipeCatalog.js';
import { catalogIdentity, compareRecipeVersions, type CatalogRecipe } from '../../shared/recipeCatalog.js';

import { initialRecipeReleases } from './initialRecipeReleases.js';

const api = 'https://api.github.com';
const owner = 'transgentic';

async function github(path: string): Promise<Response> {
  return fetch(api + path, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
}

interface ReleaseAsset {
  name: string;
  digest?: string;
  id: number;
}

async function checkRelease(recipe: CatalogRecipe, cached?: CatalogRecipe): Promise<CatalogRecipe> {
  const response = await github('/repos/' + owner + '/' + recipe.repository + '/releases/latest');
  if (response.status === 404) return { ...recipe, issue: 'No stable release yet' };
  if (!response.ok) throw new Error('GitHub release lookup returned HTTP ' + response.status);
  const release = await response.json();
  const version = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(release.tag_name)?.[1];
  const asset = (release.assets as ReleaseAsset[]).find(item => item.name === recipe.repository + '.recipe.json');
  if (!version || release.draft || release.prerelease || !asset || !Number.isSafeInteger(asset.id) ||
      !asset.digest || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
    return { ...recipe, issue: 'Release is missing a valid recipe asset or version' };
  }
  const latest = { version, digest: asset.digest, assetId: asset.id };
  if (cached?.title && cached.release?.version === version && cached.metadataDigest === latest.digest) {
    return { ...recipe, metadataDigest: latest.digest, release: latest };
  }
  const root = 'https://raw.githubusercontent.com/' + owner + '/' + recipe.repository + '/v' + version + '/';
  const source = (file: string) => fetch(root + file, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  try {
    let manifest = await source('recipe.json');
    if (manifest.status === 404) manifest = await source(recipe.repository + '.recipe.json');
    if (!manifest.ok) throw new Error('Manifest unavailable');
    const data = JSON.parse((await readRecipeBytes(manifest)).toString('utf8'));
    if (data.repository !== recipe.repository || data.providerType !== recipe.providerType ||
        typeof data.title !== 'string' || !data.title.trim() || data.title.length > 160) throw new Error('Invalid recipe metadata');
    return { ...recipe, title: data.title, metadataDigest: latest.digest, iconName: typeof data.iconName === 'string' ? data.iconName : undefined, release: latest };
  } catch {
    return { ...recipe, release: latest, issue: 'Recipe metadata unavailable.' };
  }
}

export async function fetchRecipeCatalog(previous: CatalogRecipe[] = []): Promise<CatalogRecipe[]> {
  const recipes: CatalogRecipe[] = [];
  for (let page = 1; ; page++) {
    const response = await github('/orgs/' + owner + '/repos?type=public&sort=full_name&per_page=100&page=' + page);
    if (!response.ok) {
      if (response.headers.get('x-ratelimit-remaining') === '0') {
        const reset = Number(response.headers.get('x-ratelimit-reset'));
        const retry = reset > 0 ? ' Refresh after ' + new Date(reset * 1000).toLocaleTimeString() + '.' : ' Try refreshing later.';
        throw new Error('GitHub’s catalog request limit was reached.' + retry);
      }
      throw new Error('GitHub catalog lookup returned HTTP ' + response.status);
    }
    const repos = await response.json();
    for (const repo of repos) {
      if (repo.archived || repo.fork || repo.owner.login.toLowerCase() !== owner) continue;
      const identity = catalogIdentity(repo.name);
      if (identity) {
        const cached = previous.find(item => item.repository === repo.name);
        recipes.push({ ...identity, title: cached?.title, iconName: cached?.iconName });
      }
    }
    if (repos.length < 100) break;
  }
  const checked: CatalogRecipe[] = [];
  for (let offset = 0; offset < recipes.length; offset += 4) {
    const batch = recipes.slice(offset, offset + 4);
    const results = await Promise.allSettled(batch.map(recipe => checkRelease(recipe, previous.find(item => item.repository === recipe.repository))));
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        checked.push(result.value);
        return;
      }
      const recipe = batch[index];
      const cached = previous.find(item => item.repository === recipe.repository);
      checked.push({ ...recipe, release: cached?.release, issue: 'Could not check the latest release.' });
    });
  }
  return checked;
}

const pendingRefreshes = new Map<string, Promise<RecipeCatalogSnapshot>>();

export async function loadRecipeCatalog(directory: string, refresh: boolean): Promise<RecipeCatalogSnapshot> {
  const active = pendingRefreshes.get(directory);
  if (active) return active;
  const cachePath = join(directory, 'recipe-catalog-v1.json');
  let cache: RecipeCatalogSnapshot | undefined;
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8'));
    if (Number.isFinite(parsed.checkedAt) && Array.isArray(parsed.recipes)) {
      const defaults = new Map(initialRecipeReleases().map(recipe => [recipe.repository, recipe]));
      const recipes = (parsed.recipes as CatalogRecipe[]).map(recipe => {
        const known = defaults.get(recipe.repository);
        if (known?.release && recipe.release && compareRecipeVersions(known.release.version, recipe.release.version) > 0) {
          return { ...recipe, title: known.title, iconName: known.iconName, metadataDigest: known.metadataDigest, release: known.release };
        }
        return { ...recipe, title: recipe.title ?? known?.title, iconName: recipe.iconName ?? known?.iconName };
      });
      cache = { ...parsed, recipes };
    }
  } catch { /* A fresh installation has no cache. */ }
  const concurrent = pendingRefreshes.get(directory);
  if (concurrent) return concurrent;
  if (!refresh && cache && Date.now() - cache.checkedAt < 3600000) return cache;
  const request = refreshCatalog(cachePath, cache).finally(() => pendingRefreshes.delete(directory));
  pendingRefreshes.set(directory, request);
  return request;
}

async function refreshCatalog(cachePath: string, cache?: RecipeCatalogSnapshot): Promise<RecipeCatalogSnapshot> {
  try {
    const snapshot = { recipes: await fetchRecipeCatalog(cache?.recipes ?? initialRecipeReleases()), checkedAt: Date.now() };
    await writeFile(cachePath + '.tmp', JSON.stringify(snapshot), 'utf8');
    await rename(cachePath + '.tmp', cachePath);
    return snapshot;
  } catch (error) {
    const warning = error instanceof Error ? error.message : 'Catalog unavailable';
    return {
      ...(cache ?? { recipes: initialRecipeReleases(), checkedAt: 0 }),
      warning: warning + (cache ? ' Showing the cached catalog.' : ' Showing releases known to this app version.'),
    };
  }
}
