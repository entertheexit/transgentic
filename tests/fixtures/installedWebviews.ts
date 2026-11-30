import { readFileSync, readdirSync } from 'node:fs';
import { installedWebviews } from '../../src/shared/installedWebviews.js';

const directory = new URL('./webviews/', import.meta.url);
for (const file of readdirSync(directory).filter(name => name.endsWith('.webview.recipe.json'))) {
  const recipe = JSON.parse(readFileSync(new URL(file, directory), 'utf8'));
  installedWebviews[recipe.id] = recipe;
}
