import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { catalogIdentity } from '../../shared/recipeCatalog.js';

export function webviewFolder(id: string): string {
  const slug = id.replace(/^custom_|^recipe_/, '');
  if (!/^[a-zA-Z0-9_-]+$/.test(slug)) throw new Error('Invalid WebView recipe ID');
  return slug + '.webview';
}

export function providerDirectory(group: string, folder: string, create = false): string {
  if (!/^[a-zA-Z0-9_-]+\.(webview|api|cli)$/.test(folder)) throw new Error('Invalid recipe directory');
  const directory = join(group, folder);
  if (create) fs.mkdirSync(group, { recursive: true });
  for (const entry of [group, directory]) {
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Expected a regular recipe directory');
  }
  if (create) fs.mkdirSync(directory, { recursive: true });
  return directory;
}

export function manifestPath(group: string, folder: string, create = false): string {
  const file = join(providerDirectory(group, folder, create), 'recipe.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Expected a regular recipe file');
  return file;
}

export function writeRecipeFile(file: string, recipe: unknown) {
  const staged = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(staged, JSON.stringify(recipe, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

function entries(directory: string) {
  return fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()
    ? fs.readdirSync(directory, { withFileTypes: true }) : [];
}

function migrateFile(source: string, destination: string) {
  try {
    fs.linkSync(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!fs.lstatSync(destination).isFile() || !fs.readFileSync(source).equals(fs.readFileSync(destination))) {
      const archive = join(dirname(source), 'Legacy');
      fs.mkdirSync(archive, { recursive: true });
      if (!fs.lstatSync(archive).isDirectory()) throw new Error('Invalid legacy archive');
      let backup = join(archive, basename(source));
      for (let suffix = 1; fs.existsSync(backup); suffix++) backup = join(archive, basename(source) + '.' + suffix);
      fs.renameSync(source, backup);
      console.warn('[Recipes] Preserved conflicting legacy file:', backup);
      return;
    }
  }
  fs.unlinkSync(source);
}

export function migrateRecipeLayout(root: string) {
  const official = join(root, 'Official');
  for (const file of entries(official)) {
    const repository = file.name.replace(/\.recipe\.json$/, '');
    if (file.isFile() && repository !== file.name && catalogIdentity(repository)) {
      migrateFile(join(official, file.name), manifestPath(join(root, 'Support'), repository, true));
    }
  }
  const history = join(root, 'History');
  for (const file of entries(history)) {
    const id = /^([a-zA-Z0-9_-]+)\.v.*\.json$/.exec(file.name)?.[1];
    if (file.isFile() && id) migrateFile(join(history, file.name), join(providerDirectory(history, webviewFolder(id), true), file.name));
  }
  const legacyHistory = join(history, 'Official');
  for (const folder of entries(legacyHistory)) {
    if (!folder.isDirectory() || !catalogIdentity(folder.name)) continue;
    for (const file of entries(join(legacyHistory, folder.name))) {
      if (file.isFile() && file.name.endsWith('.recipe.json')) {
        migrateFile(join(legacyHistory, folder.name, file.name), join(providerDirectory(join(history, 'Support'), folder.name, true), file.name));
      }
    }
    removeEmptyDirectory(join(legacyHistory, folder.name));
  }
  removeEmptyDirectory(legacyHistory);
  removeEmptyDirectory(official);
}

export function migrateTypedWebviews(group: string) {
  for (const file of entries(group)) {
    if (file.isFile() && /^[a-zA-Z0-9_-]+\.webview\.recipe\.json$/.test(file.name)) {
      migrateFile(join(group, file.name), manifestPath(group, basename(file.name, '.recipe.json'), true));
    }
  }
}

function removeEmptyDirectory(directory: string) {
  if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() && !fs.readdirSync(directory).length) fs.rmdirSync(directory);
}
