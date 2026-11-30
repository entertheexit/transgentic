import { constants, copyFileSync, mkdirSync, existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function workspaceRecipes(root) {
  const directory = join(root, 'recipes');
  const recipes = [];
  if (!existsSync(directory)) return recipes;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const repository = entry.name;
    if (!entry.isDirectory() || !/^[a-z0-9]+(?:-[a-z0-9]+)*\.(webview|api|cli)$/.test(repository)) continue;
    const source = join(directory, repository, 'recipe.json');
    if (!lstatSync(source).isFile()) throw new Error('Expected a regular recipe file in ' + repository);
    const recipe = JSON.parse(readFileSync(source, 'utf8'));
    const type = repository.split('.').pop();
    if (typeof recipe.title !== 'string' || !recipe.title.trim() || recipe.providerType !== type || !/^[a-zA-Z0-9_-]+$/.test(recipe.id ?? '') ||
        (recipe.repository !== repository && !(type === 'webview' && recipe.repository === undefined))) {
      throw new Error('Invalid workspace recipe identity in ' + repository);
    }
    recipes.push({ source, repository, recipe, custom: recipe.repository === undefined });
  }
  return recipes;
}

export function stageWorkspaceRecipes(root, snapshot) {
  const recipes = workspaceRecipes(root);
  for (const { source, repository, custom, recipe } of recipes) {
    const folder = join(snapshot, custom ? 'Custom' : 'Support', custom ? recipe.id.replace(/^custom_|^recipe_/, '') + '.webview' : repository);
    mkdirSync(folder, { recursive: true });
    copyFileSync(source, join(folder, 'recipe.json'), constants.COPYFILE_EXCL);
  }
  const catalog = recipes.map(({ repository, recipe }) => ({
    repository, providerId: recipe.id, title: recipe.title, iconName: recipe.iconName, installedVersion: recipe.version,
  }));
  writeFileSync(join(snapshot, 'catalog.json'), JSON.stringify(catalog));
  return recipes.length;
}
