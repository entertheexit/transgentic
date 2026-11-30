export const BUILTIN_PROVIDER_IDS = ['chatgpt', 'claude', 'gemini', 'grok', 'meta'] as const;
export type BuiltinProviderId = typeof BUILTIN_PROVIDER_IDS[number];

export function isBuiltinProvider(id: string): id is BuiltinProviderId {
  return BUILTIN_PROVIDER_IDS.some(provider => provider === id);
}
