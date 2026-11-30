import { expect, it } from 'vitest';
import { DynamicRouter } from '../src/main/mcp/router.js';
import { MODE_SCHEMA_VERSION, normalizeModeFlags, normalizeRouteMode } from '../src/shared/types.js';

it('migrates a legacy Audio route to Music once and retains the new speech route', () => {
  const route = { primary: 'gemini', fallbacks: ['grok'] };
  const migrated = DynamicRouter.migrateRouteMatrix({ main: { audio: route } });
  expect(migrated.main.music.primary).toBe('gemini');
  expect(migrated.main.music.fallbacks).toEqual(['grok']);
  expect(migrated.main.audio.primary).toBe('api_openai');
  migrated.main.audio.primary = 'api_custom_voice';
  expect(DynamicRouter.migrateRouteMatrix(migrated).main.audio.primary).toBe('api_custom_voice');
  expect(migrated.modeSchemaVersion).toBe(MODE_SCHEMA_VERSION);
});

it('keeps speech and music routing flags independent', () => {
  expect(normalizeModeFlags({ audio: false }, true, true)).toMatchObject({ music: false, audio: true });
  expect(normalizeModeFlags({ music: true, audio: false })).toMatchObject({ music: true, audio: false });
  expect(normalizeRouteMode('audio')).toBe('audio');
});
