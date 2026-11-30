import { readRecipeBytes } from './recipeBytes.js';
import { manifestPath } from './recipeStorage.js';
import { parseMusicRecipe } from '../media/googleMusic.js';
import { parseVideoRecipe } from '../media/xaiVideo.js';
import { parseImageRecipe } from '../media/apiImages.js';
import { parseSpeechRecipe } from '../media/speech.js';
import { CLI_DEFINITIONS, CLI_IDS, isCliProvider, type CliProviderId } from '../../shared/cli.js';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cloudRecipeBaseUrl, catalogIdentity, runtimeProviderId, compareRecipeVersions, recipeVersionPattern, type CatalogRecipe, type LocalRecipePreset, type CloudRecipe } from '../../shared/recipeCatalog.js';
import { validateCustomRecipe } from '../../shared/types/recipe.js';

function recipePath(directory: string, repository: string) {
  if (!catalogIdentity(repository)) throw new Error('Invalid recipe repository');
  return manifestPath(join(directory, 'Support'), repository);
}

function checksum(bytes: Uint8Array): string {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

export async function installedRecipeMetadata(directory: string, repository: string, release?: CatalogRecipe['release']): Promise<Pick<CatalogRecipe, 'installedVersion' | 'iconName' | 'title'> | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readFile(recipePath(directory, repository));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const recipe = JSON.parse(bytes.toString('utf8'));
    if (recipe?.repository !== repository || typeof recipe.version !== 'string' || !recipeVersionPattern.test(recipe.version)) return undefined;
    if (release && release.version === recipe.version && checksum(bytes) !== release.digest) return undefined;
    return {
      installedVersion: recipe.version,
      ...(typeof recipe.title === 'string' && recipe.title.trim() && { title: recipe.title.trim() }),
      ...(typeof recipe.iconName === 'string' && { iconName: recipe.iconName }),
    };
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export async function installedVersion(directory: string, repository: string, release?: CatalogRecipe['release']) {
  return (await installedRecipeMetadata(directory, repository, release))?.installedVersion;
}

const installing = new Map<string, Promise<void>>();

export function installOfficialRecipe(directory: string, recipe: CatalogRecipe, appVersion: string): Promise<void> {
  const target = recipePath(directory, recipe.repository);
  const pending = installing.get(target);
  if (pending) return pending;
  const task = download(directory, target, recipe, appVersion).finally(() => installing.delete(target));
  installing.set(target, task);
  return task;
}

async function download(directory: string, target: string, recipe: CatalogRecipe, appVersion: string) {
  const release = recipe.release;
  if (!release || !recipeVersionPattern.test(release.version)) throw new Error('Stable recipe release unavailable');
  const previous = await installedVersion(directory, recipe.repository, release);
  if (previous && compareRecipeVersions(previous, release.version) >= 0) return;
  const url = 'https://github.com/transgentic/' + recipe.repository + '/releases/download/v' + release.version + '/' + recipe.repository + '.recipe.json';
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok || !response.body) throw new Error('Recipe download failed (HTTP ' + response.status + ')');
  const bytes = await readRecipeBytes(response);
  if (checksum(bytes) !== release.digest) throw new Error('Recipe checksum mismatch');
  const data = JSON.parse(bytes.toString('utf8'));
  if (data.repository !== recipe.repository || data.providerType !== recipe.providerType ||
      data.schemaVersion !== 1 || data.version !== release.version || !data.title || typeof data.title !== 'string') {
    throw new Error('Recipe identity or schema mismatch');
  }
  if (data.minimumAppVersion && compareRecipeVersions(appVersion, data.minimumAppVersion) < 0) {
    throw new Error('This recipe requires Transgentic ' + data.minimumAppVersion);
  }
  if (data.id !== runtimeProviderId(recipe.repository)) throw new Error('Incorrect runtime provider ID');
  if (recipe.providerType === 'cli') cliRecipeAdapter(data, recipe.repository);
  if (recipe.providerType === 'webview' && !validateCustomRecipe(data).valid) throw new Error('Invalid WebView recipe');
  if (recipe.providerType === 'api' && typeof data.protocol !== 'string') throw new Error('API protocol required');
  if (recipe.providerType === 'api') {
    if (catalogIdentity(recipe.repository)?.local) localPresetFromRecipe(data, recipe.repository);
    else cloudRecipeFromData(data, recipe.repository);
  }
  manifestPath(join(directory, 'Support'), recipe.repository, true);
  const temporary = target + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    if (previous) {
      const history = join(directory, 'History', 'Support', recipe.repository);
      await mkdir(history, { recursive: true });
      await copyFile(target, join(history, previous + '.recipe.json'));
    }
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

function localPresetFromRecipe(data: Record<string, unknown>, repository: string): LocalRecipePreset {
  const preset = data.localPreset;
  if ((preset !== 'ollama' && preset !== 'lmstudio') || repository !== preset + '-local.api' ||
      data.repository !== repository || data.providerType !== 'api' || data.protocol !== (preset === 'ollama' ? 'ollama' : 'openai') ||
      typeof data.title !== 'string' || typeof data.description !== 'string' || typeof data.baseUrl !== 'string') {
    throw new Error('Invalid local runtime recipe');
  }
  const url = new URL(data.baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Local recipe default must be a loopback server origin');
  }
  return { ...(typeof data.iconName === 'string' && { iconName: data.iconName }), preset, name: data.title, desc: data.description, defaultUrl: url.origin };
}

export async function readLocalRecipePresets(directory: string): Promise<LocalRecipePreset[]> {
  const presets: LocalRecipePreset[] = [];
  for (const repository of ['ollama-local.api', 'lmstudio-local.api']) {
    try {
      const raw = await readFile(recipePath(directory, repository), 'utf8');
      presets.push(localPresetFromRecipe(JSON.parse(raw), repository));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[Recipes] Cannot load local preset', repository);
      }
    }
  }
  return presets;
}

function cloudRecipeFromData(data: Record<string, unknown>, repository: string): CloudRecipe {
  if (data.repository !== repository || data.id !== runtimeProviderId(repository) || data.providerType !== 'api' ||
      data.protocol !== 'openai' || data.schemaVersion !== 1 || typeof data.version !== 'string' ||
      !recipeVersionPattern.test(data.version) || typeof data.title !== 'string' || typeof data.baseUrl !== 'string') {
    throw new Error('Unsupported cloud API recipe');
  }
  let baseUrl = '';
  if (data.baseUrl) {
    baseUrl = cloudRecipeBaseUrl(data.baseUrl);
  } else if (data.endpointSource !== 'user') {
    throw new Error('Missing cloud API endpoint');
  }
  return {
    repository, ...(typeof data.iconName === 'string' && { iconName: data.iconName }), id: runtimeProviderId(repository), title: data.title, version: data.version,
    protocol: data.protocol, baseUrl, musicGeneration: parseMusicRecipe(data.musicGeneration), videoGeneration: parseVideoRecipe(data.videoGeneration), imageGeneration: parseImageRecipe(data.imageGeneration), speech: parseSpeechRecipe(data.speech),
    setupInstructions: typeof data.setupInstructions === 'string' ? data.setupInstructions : undefined,
    defaultModelId: typeof data.defaultModelId === 'string' ? data.defaultModelId : undefined,
  };
}

export async function readCloudRecipe(directory: string, repository: string): Promise<CloudRecipe> {
  return cloudRecipeFromData(JSON.parse(await readFile(recipePath(directory, repository), 'utf8')), repository);
}

export async function installedCloudRepositories(directory: string): Promise<string[]> {
  try {
    const folders = await readdir(join(directory, 'Support'), { withFileTypes: true });
    return folders.filter(folder => folder.isDirectory() && folder.name.endsWith('.api')).map(folder => folder.name)
      .filter(name => catalogIdentity(name)?.local === false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function cliRecipeAdapter(data: Record<string, unknown>, repository: string): CliProviderId {
  const id = runtimeProviderId(repository);
  if (!isCliProvider(id) || data.providerType !== 'cli' || data.repository !== repository || data.schemaVersion !== 1 ||
      data.id !== id || data.adapter !== id || data.executable !== CLI_DEFINITIONS[id].executable ||
      typeof data.version !== 'string' || !recipeVersionPattern.test(data.version)) {
    throw new Error('Recipe does not match a supported native CLI adapter');
  }
  return id;
}

export async function installedCliAdapters(directory: string): Promise<Map<CliProviderId, string>> {
  const adapters = new Map<CliProviderId, string>();
  for (const id of CLI_IDS) {
    const repository = id.slice(4).replaceAll('_', '-') + '.cli';
    try {
      const data = JSON.parse(await readFile(recipePath(directory, repository), 'utf8'));
      adapters.set(cliRecipeAdapter(data, repository), typeof data.iconName === 'string' ? data.iconName : 'Terminal');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[Recipes] Cannot load CLI recipe', repository, error instanceof Error ? error.message : error);
      }
    }
  }
  return adapters;
}
