import type { CustomRecipe } from './types/recipe.js';

/** Main-process registry populated from the user's installed release assets. */
export const installedWebviews: Record<string, CustomRecipe> = Object.create(null);
