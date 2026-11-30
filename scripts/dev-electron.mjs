import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { stageWorkspaceRecipes } from './workspace-recipes.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const snapshot = mkdtempSync(join(tmpdir(), 'transgentic-dev-recipes-'));
try {
  const count = stageWorkspaceRecipes(root, snapshot);
  console.log('Loaded ' + count + ' workspace recipes for development.');
  const result = spawnSync(electron, ['--user-data-dir=' + join(root, '.transgentic-dev'), root], {
    stdio: 'inherit',
    env: { ...process.env, VITE_DEV_SERVER_URL: 'http://localhost:5173', TRANSGENTIC_DEV_RECIPES: snapshot },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(snapshot, { recursive: true, force: true });
}
