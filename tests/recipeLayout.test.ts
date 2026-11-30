import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { migrateRecipeLayout, migrateTypedWebviews } from '../src/main/registry/recipeStorage';

it('migrates legacy installations and history once, retaining conflicting originals', () => {
  const root = mkdtempSync(join(tmpdir(), 'recipe-layout-'));
  const write = (directory: string, file: string, data: string) => {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, file), data);
  };
  try {
    write('Official', 'sample.api.recipe.json', 'release');
    write('History/Official/sample.api', '1.0.0.recipe.json', 'previous');
    write('History', 'sample.v1.0.0_123.json', 'repair');
    write('Healed', 'sample.webview.recipe.json', 'old');
    write('Healed/sample.webview', 'recipe.json', 'new');
    for (let i = 0; i < 2; i++) {
      migrateRecipeLayout(root);
      migrateTypedWebviews(join(root, 'Healed'));
    }
    const read = (file: string) => readFileSync(join(root, file), 'utf8');
    expect(existsSync(join(root, 'Official'))).toBe(false);
    expect(read('Support/sample.api/recipe.json')).toBe('release');
    expect(read('History/Support/sample.api/1.0.0.recipe.json')).toBe('previous');
    expect(read('History/sample.webview/sample.v1.0.0_123.json')).toBe('repair');
    expect(read('Healed/sample.webview/recipe.json')).toBe('new');
    expect(read('Healed/Legacy/sample.webview.recipe.json')).toBe('old');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
