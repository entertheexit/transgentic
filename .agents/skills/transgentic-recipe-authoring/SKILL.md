---
name: transgentic-recipe-authoring
description: Create, update, or review Transgentic WebView, CLI, cloud API, and local API provider recipes and verify their desktop integration.
---

Work from the Transgentic project root. Use [Create your first provider recipe](../../../docs/RECIPES.md#create-your-first-provider-recipe) for the checkout convention, identity rules, validation, and release procedure.

1. Identify the provider type and whether this is a custom WebView or a Support recipe. Inspect the independent checkout before editing. On a fresh clone, obtain the public checkout or start the custom template as described in the guide.
2. Match the intended behavior to the runtime reader. Use the WebView validator for selectors and response modes. For CLI, cloud, and local providers, inspect the corresponding reader in `src/main/registry/officialRecipes.ts`. Identify any native adapter or protocol work separately before promising support.
3. Edit the root recipe.json in the provider checkout. Its title and iconName supply the catalog display metadata. Keep secrets in runtime configuration and use public or synthetic examples in the parent repository.
4. Restart development, check the Develop badge, and verify the relevant Hub, CLI, or Local LLM surface. Check a representative operation when credentials or a local runtime are available. Report discovery, configuration, and successful execution separately.
5. For release tasks, verify the independent repository, tag and matching asset. Keep local authoring local unless publication is requested.
