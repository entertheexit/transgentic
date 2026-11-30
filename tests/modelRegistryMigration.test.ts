import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ModelRegistryManager } from '../src/main/registry/modelRegistry.js';

const { getPath } = vi.hoisted(() => ({ getPath: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath } }));

it('restores legacy music and current speech after saving and reopening a profile', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-registry-'));
  getPath.mockReturnValue(directory);
  const file = path.join(directory, 'models_registry.json');
  try {
    fs.writeFileSync(file, JSON.stringify({
      api_test: { models: [{ id: 'legacy', mode: 'audio', modes: ['audio'] }] },
    }));
    ModelRegistryManager.loadPersistedRegistry();
    const config = ModelRegistryManager.getProviderConfig('api_test');
    expect(config.models[0]).toMatchObject({ mode: 'music', modes: ['music'] });
    config.models.push({ ...config.models[0], id: 'voice', mode: 'audio', modes: ['audio'] });
    ModelRegistryManager.savePersistedRegistry();
    ModelRegistryManager.loadPersistedRegistry();
    expect(ModelRegistryManager.getRegistry().api_test?.models).toEqual([
      { id: 'legacy', mode: 'music', modes: ['music'] },
      { id: 'voice', mode: 'audio', modes: ['audio'] },
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
