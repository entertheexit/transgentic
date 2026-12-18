# Provider recipes

Download Support WebView, CLI, and API recipes through the desktop catalog. Custom WebView recipes can also define selectors, authentication checks, model controls, and response extraction.

[Documentation index](../README.md#documentation-index)

For declarative media activation, guarded option indexes, setting verification and generation defaults, see [Media settings and generation API](MEDIA_API.md#recipe-controls).

Recipes configure web adapters using JSON selectors, response extraction rules, authentication checks, and model controls. A recipe is not a provider approval or a guarantee of compatibility.

Use only services and content you are authorized to use. Any automated workflow must comply with the provider's applicable terms and permissions; access to an account does not itself establish permission to automate it. Recipe consent notices do not grant that permission.

## Contents

- [Create your first provider recipe](#create-your-first-provider-recipe)
- [Support provider repositories](#support-provider-repositories)
- [How recipes work](#how-recipes-work)
- [Field reference](#field-reference)
- [Examples](#examples)
- [Installation and consent](#installation-and-consent)
- [Model picker interactions](#model-picker-interactions)
- [Storage and versioning](#storage-and-versioning)
- [Selector repair](#selector-repair)

The field reference below covers commonly used fields, not a complete validation schema. Examples use placeholder domains and model IDs; replace them with reviewed configuration for your service. They are not working third-party integrations.

## Create your first provider recipe

Start in a fresh Transgentic checkout with dependencies installed (`npm ci`). Each typed folder under `recipes/` is a separate authoring workspace. The parent repository ignores these folders and tracks the [example template](../recipes/examples/custom-chat.recipe.json).

### Try a custom WebView locally

Run this from the project root to create a new example checkout:

```sh
git init recipes/example-chat.webview
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const recipe = JSON.parse(readFileSync('recipes/examples/custom-chat.recipe.json', 'utf8'));
Object.assign(recipe, {
  providerType: 'webview',
  id: 'webview_example_chat',
  title: 'Example Chat',
  version: '1.0.0',
});
writeFileSync('recipes/example-chat.webview/recipe.json',
  JSON.stringify(recipe, null, 2) + '\n', { flag: 'wx' });
JS
npm run dev
```

Look for **Example Chat** in the Hub. The template uses a placeholder site. To make it functional, set the URL and domain, identify a signed-in UI element, and configure the composer, submit control, and assistant-response selectors. Verify one prompt produces one new assistant response. Enable attachment or media modes after exercising those flows. See [Selectors](#selectors) and [Response modes](#response-modes).

Custom WebViews omit `repository`. Support recipes declare `schemaVersion: 1`, a stable three-part version, and a `repository` matching their checkout. Use lowercase hyphenated slugs and name the source manifest `recipe.json`. The Support WebView ID is its slug. Support CLI and API IDs prefix the type and convert hyphens to underscores, for example `claude-code.cli` uses `cli_claude_code`.

Use optional `iconName` to select a component from the [provider icon registry](../src/renderer/utils/providerTheme.ts), for example `Bot`, `Infinity`, or `Terminal`. Older recipes and unknown names use a fallback icon.

### Start from a supported provider

To edit an existing provider, clone its repository into the matching folder, for example:

```sh
git clone https://github.com/transgentic/openai.api.git recipes/openai.api
git -C recipes/openai.api status
```

| Authoring path | Contract and verification |
| --- | --- |
| WebView | Follow the [ChatGPT WebView](https://github.com/transgentic/chatgpt.webview) and the [WebView schema and validator](../src/shared/types/recipe.ts). Check the provider in the Hub and test authentication and extraction with an authorized session. |
| CLI | Match the registered adapter ID and executable, as in [Claude Code CLI](https://github.com/transgentic/claude-code.cli). The host must implement a new executable adapter before its recipe can activate it. Verify the recipe in the catalog’s CLI group, then check executable discovery in CLI settings. |
| Cloud API | The cloud reader supports `protocol: "openai"`. Provide a compatible endpoint or declare `endpointSource: "user"` for a deployment-specific URL. Set a default model when appropriate. Enter credentials through provider settings. Compare [OpenAI](https://github.com/transgentic/openai.api) with [Azure AI](https://github.com/transgentic/azure-ai.api). For media, match a supported operation and its models in the runtime reader, then verify a request for that mode. Check provider registration in the Hub. |
| Local API | [Ollama](https://github.com/transgentic/ollama-local.api) uses preset and protocol `ollama`. [LM Studio](https://github.com/transgentic/lmstudio-local.api) uses preset `lmstudio` and protocol `openai`. Supply the matching repository, title, description and loopback origin. Check the preset inside **Local LLM**, then test model discovery against a running engine. Another engine requires host changes to the preset registry, reader, and runtime support. |

The [Support recipe readers](../src/main/registry/officialRecipes.ts) enforce CLI, cloud, and local contracts. Restart `npm run dev` after edits to rebuild the workspace snapshot. A developer can test visibility without signing in. Verify inference separately before claiming that a provider or model works.

### Publish and verify a Support recipe

Use the matching public provider repository as the reference for `.github/workflows/release.yml` **and** `.github/release.py`. Work in the independent provider repository. On an authorized push to its `main`, the workflow validates identity and reserves a stable version tag. If the requested version is already taken by another commit, the script advances the patch version. It writes the tag version into the released JSON and publishes the asset under the exact repository-based filename.

Verify the published GitHub release has the expected tag, asset name, and SHA-256 digest. Test `npm start` under a clean OS user or isolated profile **with an empty asset directory**. Refresh the catalog, confirm the provider offers **Download**, install it, then restart and confirm **Installed** persists. Normal startup reads installed releases and custom imports. Development checkout discovery is exclusive to the development launcher.

### Use an agent to author a recipe

Open the **Transgentic root** in Codex and invoke `$transgentic-recipe-authoring`. In another coding agent, ask it to read the [project skill](../.agents/skills/transgentic-recipe-authoring/SKILL.md). Example prompt:

> Create a local custom WebView named Example Chat from the tracked template. Check its identity and selectors, verify it appears in the development Hub, and tell me what still requires a live account. Keep the work local.

## Support provider repositories

For development, keep each independent checkout under the project’s `recipes/` folder. For example, run `git -C recipes/openai.api status` from the project root. Each checkout owns its release workflow at `.github/workflows/release.yml`. The root repository ignores these checkouts and tracks the authoring template at `recipes/examples/custom-chat.recipe.json`.

`npm run dev` discovers typed checkout folders at startup, including custom WebViews. Restart it after editing a recipe. The development launcher uses a separate Electron profile and a temporary recipe snapshot. The catalog shows a Develop badge for each workspace recipe. Normal launches and packaged apps use installed releases.

The catalog reads titles and icons from the tagged manifest. The desktop installs downloaded assets at `Recipes/Support/<repository>/recipe.json` under the configured storage directory (by default `~/Documents/Transgentic/` on macOS). Workspace edits reach installed providers through the release and catalog update process.

Each repository publishes a versioned JSON release asset. The suffix identifies the provider type. The desktop groups local API engines under **Local LLM** and also offers them inside the local configuration modal.

| Catalog group | Recipe repositories |
| --- | --- |
| WebView | [chatgpt.webview](https://github.com/transgentic/chatgpt.webview), [claude.webview](https://github.com/transgentic/claude.webview), [gemini.webview](https://github.com/transgentic/gemini.webview), [grok.webview](https://github.com/transgentic/grok.webview), [meta.webview](https://github.com/transgentic/meta.webview) |
| CLI | [antigravity.cli](https://github.com/transgentic/antigravity.cli), [claude-code.cli](https://github.com/transgentic/claude-code.cli), [codex.cli](https://github.com/transgentic/codex.cli), [grok.cli](https://github.com/transgentic/grok.cli) |
| Cloud API | [alibaba-cloud.api](https://github.com/transgentic/alibaba-cloud.api), [amazon-bedrock.api](https://github.com/transgentic/amazon-bedrock.api), [azure-ai.api](https://github.com/transgentic/azure-ai.api), [byteplus.api](https://github.com/transgentic/byteplus.api), [claude.api](https://github.com/transgentic/claude.api), [cohere.api](https://github.com/transgentic/cohere.api), [deepseek.api](https://github.com/transgentic/deepseek.api), [google-ai-studio.api](https://github.com/transgentic/google-ai-studio.api), [groq.api](https://github.com/transgentic/groq.api), [meta-model.api](https://github.com/transgentic/meta-model.api), [mistral.api](https://github.com/transgentic/mistral.api), [openai.api](https://github.com/transgentic/openai.api), [openrouter.api](https://github.com/transgentic/openrouter.api), [qwen-cloud.api](https://github.com/transgentic/qwen-cloud.api), [together-ai.api](https://github.com/transgentic/together-ai.api), [xai.api](https://github.com/transgentic/xai.api) |
| Local LLM | [lmstudio-local.api](https://github.com/transgentic/lmstudio-local.api), [ollama-local.api](https://github.com/transgentic/ollama-local.api) |

Use **Download** to install a provider, **Refresh** to check for new releases, and **Update** to install one. If configured recipes are missing after an upgrade or storage change, choose **Restore configured providers**. Installed recipes remain on disk between launches. The catalog can show cached release information when GitHub is unavailable. Downloads still need network access.

## How recipes work

1. **Declarative DOM Landmarks**: Recipes define CSS selectors (or prioritized fallback candidate lists) for text input areas, send buttons, stop generation buttons, and model switchers.
2. **Multi-Mode Extraction**: The `response.modes` configuration defines extraction selectors for **Text/Markdown**, **Images** (`<img>`, `data:image/...`), **Videos** (`<video>`, `.mp4`), and **Music** (`<audio>`, `.mp3`), allowing Transgentic to download media assets directly to local disk.
3. **Cookie Synchronization (`cookie_sync`)**: Transgentic bridges session cookies from your active Google Chrome browser via the **Transgentic Sync** companion extension into an isolated background Electron partition (`persist:transgentic_<provider>`). Google Chrome does not need to stay open.
4. **URL recovery (`resetUrlPatterns`)**: If a webview navigates away from the active chat view (e.g. into `/projects` or `/settings`), configured redirect rules can return the session back to the clean chat interface.

---

## Meta AI built-in recipe

Meta AI is registered as `meta` at `https://www.meta.ai/`. Select it in Providers or configure it explicitly in a route; adding it does not change saved routing defaults. MCP clients can call `ask_meta` or `prompt_model` with `provider: "meta"`. `default` retains the native selection; Instant and Thinking are selectable after discovery from the signed-in account's picker.

Reload the updated Transgentic Sync extension and restart the rebuilt desktop application before syncing a signed-in Meta AI tab. Authentication requires a visible account-menu marker, because the guest site also exposes a composer. Only Meta AI domains are imported. Optional background refresh is off by default and requires an open signed-in Meta AI tab.

Image and video generation use prompt-directed configuration and are enabled after successful Electron MCP execution and validated WebP/MP4 downloads. Explicit duration, quality and aspect-ratio settings are not advertised. A single PNG, JPEG or WebP reference image is supported for text requests, image editing and image-to-video. Upload readiness must remain confirmed for eight seconds before typing, because the inline thumbnail can appear before Meta finishes processing it. Prompt insertion preserves inline references, and output extraction distinguishes generated tiles and edited comparison outputs from reference previews. Documents, video-file uploads, multiple references, Temporary Chat and Music are not enabled.

The shared Chrome authentication extension is version 1.2.3. Build its local archive with `npm run build:extension`, or reload `extensions/transgentic-sync` as the existing unpacked extension. Desktop download and installer resources use the matching archive. Published release links remain unchanged until a release is published.

See [image-to-video verification](reports/meta-ai-image-to-video-2026-11-05.md) and the [Meta AI compatibility report](reports/meta-ai-integration-2026-11-04.md) for the observed browser behavior and remaining runtime checks.

## Field reference

| Top-Level Field | Type | Description |
| :--- | :--- | :--- |
| `id` | `string` (required) | Unique alphanumeric slug (e.g. `"custom_ai"`, `"enterprise_portal"`). |
| `title` | `string` (required) | Human-readable provider name displayed across the UI (e.g. `"Enterprise AI Portal"`). |
| `version` | `string` (required) | Semantic version string (e.g. `"1.0.0"`). Automatically bumped by Self-Healing. |
| `modeSchemaVersion` | `2` | Identifies the Music mode schema. Recipes without it migrate the former `audio` mode key to `music`. |
| `domainMatch` | `string` (required) | Hostname pattern used by the Chrome extension to detect the site (e.g. `"chat.example.com"`). |
| `url` | `string` (optional) | Default entry URL loaded inside the background webview partition. |
| `newChatUrl` | `string` (optional) | Direct URL loaded when starting a brand new conversation turn (e.g. `"https://chat.example.com/new"`). |
| `resetUrlPatterns` | `Array<{ pattern, redirectTo }>` | Rules to redirect away from stranded pages (e.g. pattern: `"/settings"`, redirectTo: `"/new"`). |
| `selectors` | `object` (required) | Interactive DOM selector landmarks (see below). |
| `response` | `object` (required) | Output observation and media extraction schema (see below). |
| `authStrategy` | `"cookie_sync"` | Session authentication strategy. |
| `auth` | `object` (optional) | Verification cookies, logged-in badges, and login page redirect patterns. |
| `rateLimit` | `object` (optional) | Text patterns and error banner selectors indicating rate-limit cooldowns. |
| `models` | `Array<ModelDef>` (optional) | Models supported by the provider with declared modes (`general`, `coding`, `image`, `video`, `music`). |

### Selectors

* **`inputPrompt`** (*string | string[]*): CSS selector for the chat composer (e.g. `#prompt-textarea, div[contenteditable="true"]`).
* **`submitButton`** (*string | string[]*): CSS selector for the send/submit button.
* **`stopButton`** (*string | string[]*, optional): CSS selector for the cancel/stop generating button.
* **`modelDropdownTrigger`** (*string | string[]*, optional): Selector for opening the model switcher menu.

### Response modes

* **`text`**: `{ enabled: true, contentSelector?: "...", mediaKind: "text" }` — Prose and code extraction.
* **`image`**: `{ enabled: true, contentSelector: "img.generated-image, img[src*='storage']", downloadSelector?: "...", mediaKind: "image" }` — Image generation.
* **`video`**: `{ enabled: true, contentSelector: "video source, video[src]", downloadSelector?: "...", mediaKind: "video" }` — Video generation.
* **`music`**: `{ enabled: true, contentSelector: "audio source, audio[src]", downloadSelector?: "...", mediaKind: "audio" }` — Music generation. The product mode stays Music even when the provider packages its audio track in an MP4 video container.

Any mode may opt into uploads with `inputAttachments`. It declares `fileInput`, optional `revealSteps`, legacy `trigger`, `ready`, and `cleanup` selectors, optional `readyStableMs` (0–10000 ms of continuously confirmed readiness), `preserveInComposer` for inline reference nodes, `acceptedKinds` (`image`, `document`, `video`), optional `acceptedMimeTypes`, and `multiple`. Each reveal step is an upload-scoped `{ "action": "click", "target": { "selectors"?, "role"?, "name"? } }`; `name` is an exact accessible-name value or localized fallback list. Recipes without this block remain text-only.

Transgentic first uses an already available native file input. Only when no unambiguous usable input exists does it replay the minimum reveal steps, preferring semantic role/name matching with ordered CSS fallbacks. It intercepts the native chooser, attaches every file, verifies the input and provider readiness UI, then types and submits exactly once. Missing or ambiguous controls fail before prompt entry. A pre-submit failure invokes cleanup, clears the input, and closes transient menus before the composer can be reused. Existing `trigger` recipes remain compatible as a one-step reveal flow.

---

## Examples

### Text and coding example

```json
{
  "id": "custom_ai",
  "title": "Custom Enterprise AI",
  "version": "1.0.0",
  "domainMatch": "chat.example.com",
  "url": "https://chat.example.com",
  "newChatUrl": "https://chat.example.com/new",
  "resetUrlPatterns": [
    { "pattern": "/settings", "redirectTo": "/new" },
    { "pattern": "/projects", "redirectTo": "/new" }
  ],
  "authStrategy": "cookie_sync",
  "auth": {
    "authCookies": ["session_token", "__Secure-auth-session"],
    "minCookieLength": 20,
    "loggedInSelector": "button[data-testid='user-profile'], img[alt*='Avatar' i]",
    "loggedOutSelector": "a[href*='/login'], button[data-testid='login-btn']",
    "loginUrls": ["/login", "/signin"]
  },
  "rateLimit": {
    "textPatterns": ["Rate limit reached", "Too many requests", "Please try again later"],
    "selector": "[data-testid='error-banner'], .alert-danger"
  },
  "selectors": {
    "inputPrompt": "#prompt-textarea, div.ProseMirror[contenteditable='true'], textarea",
    "submitButton": "button[data-testid='send-button'], button[aria-label*='Send' i], button[type='submit']",
    "stopButton": "button[data-testid='stop-button'], button[aria-label*='Stop' i]",
    "modelDropdownTrigger": "button[data-testid='model-selector']"
  },
  "response": {
    "container": "[data-role='assistant'], div[data-testid^='turn-']:not([data-role='user'])",
    "textSelector": ".markdown, .prose, [data-testid='message-text']",
    "actionButtons": "button[aria-label*='Copy' i], button[title*='Copy' i]",
    "generatingIndicator": ".animate-pulse, [data-is-streaming='true']",
    "excludeSelectors": ["details", ".thinking-accordion", "footer"],
    "modes": {
      "text": {
        "enabled": true,
        "contentSelector": ".markdown, .prose",
        "mediaKind": "text"
      }
    }
  },
  "models": [
    {
      "id": "enterprise-v2",
      "displayName": "Enterprise V2 (Reasoning)",
      "mode": "general",
      "modes": ["general", "coding"]
    }
  ]
}
```

### Text, image, and video example

```json
{
  "id": "creative_studio",
  "title": "Creative Studio AI",
  "version": "1.0.0",
  "domainMatch": "studio.example.com",
  "url": "https://studio.example.com/create",
  "authStrategy": "cookie_sync",
  "selectors": {
    "inputPrompt": "textarea[placeholder*='Describe' i], div[contenteditable='true']",
    "submitButton": "button[aria-label*='Generate' i], button[type='submit']",
    "stopButton": "button[aria-label*='Cancel' i]"
  },
  "response": {
    "container": ".generation-card, .result-turn",
    "textSelector": ".prompt-output-text",
    "modes": {
      "text": { "enabled": true, "mediaKind": "text" },
      "image": {
        "enabled": true,
        "contentSelector": "img.generated-art, img[src*='cdn.example.com']",
        "downloadSelector": "a[download][href*='.png']",
        "mediaKind": "image"
      },
      "video": {
        "enabled": true,
        "pageUrl": "/video",
        "contentSelector": "video source, video[src]",
        "downloadSelector": "a[download][href*='.mp4']",
        "mediaKind": "video"
      }
    }
  },
  "models": [
    { "id": "example-image-model", "displayName": "Example Image Model", "mode": "image" },
    { "id": "example-video-model", "displayName": "Example Video Model", "mode": "video" }
  ]
}
```

---

## Installation and consent

### In-app installation

1. In Transgentic, navigate to **Settings → Providers → Manage Providers → Webview tab**.
2. Click **"+ Add Webview Provider"**.
3. **Paste JSON**, **Upload `.json` file**, or click **"Load Template"** to pre-fill a valid recipe blueprint.
4. Click **"Save & Register Recipe"**. Transgentic stores the recipe locally and initializes the session partition.
   The desktop first displays the recipe notice and asks for confirmation. Cancel leaves the recipe and session uninstalled. Enabling an existing custom recipe also requires confirmation.
5. Open Google Chrome, navigate to the target AI domain, and click **"Sync Active Session"** in the Transgentic Sync extension.

### Extension inspector

1. Open the target AI web portal in Google Chrome.
2. Open the **Transgentic Sync** extension and click **"Visual Inspector"** (<img src="../extensions/transgentic-sync/icons/ui/target.svg" width="12" height="12" />).
3. Hover and click the composer input, send button, and response container. In the optional attachment stage, use the provider's upload UI normally; the inspector records the minimum clicks, rejects unstable framework IDs, and detects the native file input. Cancel the browser picker if it appears because recording never reads a local file.
4. Click **"Export Recipe"** and install it directly into Transgentic.

---

## Model picker interactions

For WebViews with a menu-based model picker, use `modelSelection.interactions` to describe the steps between opening the picker and reading its choices. These steps run during background discovery and explicit selection. An updated recipe can change the sequence, control selectors, labels and wait conditions without a desktop rebuild once the desktop supports these actions. A new input method or a new kind of selection proof may still require an engine update.

The following example opens a second view only if model options are absent. For reasoning levels, it hovers over the labeled parent and waits for options in the submenu that parent controls.

```json
{
  "modelSelection": {
    "trigger": "button[aria-label='Choose model']",
    "openInput": "native",
    "selectInput": "pointer",
    "closeInput": "toggle",
    "item": "[role='menuitemradio'][data-model-id]",
    "effort": {
      "submenu": "[role='menuitem'][aria-haspopup='menu']",
      "submenuLabel": "Thinking level",
      "submenuInput": "hover",
      "item": "[role='menuitemradio']",
      "labels": { "low": "Low", "medium": "Medium", "high": "High" }
    },
    "interactions": {
      "ready": "expanded",
      "models": [
        { "action": "click", "selector": ".show-models", "unlessVisible": "[data-model-id]" },
        { "action": "waitFor", "selector": "[role='menuitemradio'][data-model-id]" }
      ],
      "effort": [
        { "action": "hover", "selector": "[aria-haspopup='menu']", "labelPrefix": "Thinking level" },
        { "action": "waitFor", "scope": "submenu", "selector": "[role='menuitemradio']" }
      ],
      "effortOrder": "afterModel",
      "reopenAttempts": 1,
      "stepTimeoutMs": 1500,
      "closeTimeoutMs": 600,
      "hoverDelayMs": 250
    }
  }
}
```

- Each optional sequence accepts one to six ordered steps. Use CSS selectors relative to the current picker. The trigger must identify its menu with `aria-controls` or be expanded with a single visible menu or listbox. The default scope is `menu`. Scope `submenu` requires a unique effort parent with `aria-controls`.
- `waitFor` accepts one or more visible matches. `click` and `hover` require a single visible enabled match. `labelPrefix` filters by accessible label or text, ignoring case. `unlessVisible` skips a step when a matching element is already visible in that scope. Use it to make navigation safe to repeat on verification. Keep prompt submission and account actions out of picker steps.
- `ready` controls native opening. Use `expanded` for an intermediate panel or `choices` when the first view contains model items. By default toggle pickers wait for choices. `stepTimeoutMs` accepts 100–4000 (default 1500), `closeTimeoutMs` accepts 0–2000 (default 600 for toggle, otherwise 0), and `hoverDelayMs` accepts 0–1000 (default 250). `reopenAttempts` allows 0–2 retries for an unreadable effort menu, defaulting to one for hover and zero otherwise.
- `effortOrder` accepts `afterModel` or `beforeAndAfterModel`. The latter primes a slider that may disappear on the model list. The engine always verifies the requested level after model selection. Slider recipes default to priming. Use `effortAttribute` for a committed level ID on a trigger's `data-*` or `aria-*` attribute. The default is `data-selected-reasoning-effort`. Use `selectedSelector` for an additional CSS marker on the selected option. Keep it specific to the selected state.
- Keep existing picker fields for older desktop versions. A sequence overrides the corresponding legacy navigation. Without `interactions`, existing menu and custom card recipes retain their original paths. Adding `interactions` to a custom WebView opts into menu controls. Leave it out for card grids with tabs, scrolling or confirmation dialogs.

After editing, restart development and check the **Develop** badge. Test discovery with the picker open and closed. Switch to another model and level, reopen the menu to confirm both, then restore the original selection. Test a missing or disabled option and confirm that the request stops before submission. Publish the desktop with the new interpreter before relying on these fields in independent recipe releases.

## Storage and versioning

Custom model discovery and switching use the optional `modelSelection` object in the recipe. Supply `item` (model card selector), and optionally `trigger`, `name`, `idAttribute`, `tier`, `tabs`, `confirm`, `close`, and `scrollContainer`. These values are CSS selectors except `idAttribute`, which names an attribute on each card. The engine uses the recipe's `models` catalog when discovery is unavailable; without model controls, automatic model switching is unavailable. Site-specific catalogs and selectors belong in the relevant recipe.

Recipes may include `disclaimer` and `disclaimerVersion`. The desktop preserves and displays this text, then records the accepted text, version, and timestamp locally as `disclaimerAcceptance`. Imported acceptance records never replace desktop confirmation. The notice does not grant provider authorization.

The configured storage root (default: `~/Documents/Transgentic`) groups custom recipes, repair history, and saved media as follows. Media folders describe intended formats, not a guarantee of download success:

```
~/Documents/Transgentic/
├── Library/
│   ├── Images/     # Downloaded PNG/WebP images
│   ├── Videos/     # Downloaded MP4 videos
│   └── Music/      # Downloaded MP3/WAV music tracks
└── Recipes/
    ├── Support/    # <repository>/recipe.json
    ├── Custom/     # User-installed recipes (<id>.webview/recipe.json)
    ├── Healed/     # Self-healed active selector overrides (<id>.webview/recipe.json)
    └── History/    # Selector repair snapshots and Support/<repository>/<version>.recipe.json
```

- **Media paths**:

  MCP results include paths to saved files on the Transgentic host. Use the returned path rather than assuming a particular relative-path prefix or extension.

- **Version tracking**:

  Saved selector repairs bump the semantic patch version (e.g. `1.0.0` → `1.0.1`), archive a historical snapshot in `Recipes/History/`, and record an audit changelog.

- **Rollback**:

  Settings provides controls to restore available historical recipe versions or reset built-in defaults. Recovery depends on the snapshots retained locally.

---

## Selector repair

Selector repair can attempt the following when a provider interface changes and a suitable local model is configured. These are recovery steps, not a guarantee of a working repair:

1. **DOM Landmark Watchdog**: Detects missing or non-responsive input composers, send buttons, or response containers.
2. **History Snapshot**: Archives the pre-repair recipe to `Recipes/History/<id>.webview/<id>.v<version>_<timestamp>.json`.
3. **Local LLM DOM Repair**: Transgentic sends a DOM snapshot to your configured Local LLM (Ollama, LM Studio) to identify the updated element selectors.
4. **Live Hot-Reload**: Writes the repaired recipe to `Recipes/Healed/<id>.webview/recipe.json`, bumps the version (`1.0.1`), and reloads the active Electron webview adapter in memory without restarting the application. Repair can fail or select the wrong element; inspect the result before relying on it.

## Temporary Chat personalization

`temporaryChat` retains its native activation steps, positive `activeWhen` and
`inactiveWhen` locators, and optional conversation continuation contract. Recipes
may additionally declare `variants.personalized` and `variants.unpersonalized`.
Each variant requires `activationSteps` (ordered click targets) and `activeWhen`
(positive evidence of the selected personalization). An optional `continuationWhen`
locator can declare the native marker that replaces the picker after submission.
It is accepted only after the variant was verified in the same browser view and
remains bound to its conversation path; a URL alone cannot establish the mode.
Use exact accessible names,
including description alternatives where necessary. Never match `Personalized`
with a substring search: that also matches `Unpersonalized`.

Home and Settings share one Temporary on/off preference per task mode. The Home
selector also remembers the selected provider personalization while the switch is
off. Changing providers preserves the switch; unavailable services do not change
the preference. Existing installations migrate the routed provider's saved choice
to the mode switch. New Coding configurations enable Temporary and default ChatGPT
to Unpersonalized. Other supported web providers use their native Temporary mode.
Recipes may declare `personalization`
as `disabled`, `profile-only`, `selectable`, or `unknown`; absent metadata means
unknown. Gemini declares disabled personalization, while Claude Incognito may
still use profile preferences and custom styles.

When Recall is enabled, Transgentic skips its generated Recall instruction for
Unpersonalized and generic Temporary chats. Explicitly Personalized ChatGPT and
Normal chats may use Recall. The original prompt and saved Recall setting remain
unchanged. Local logging and Library storage follow their own settings.

Desktop IPC accepts `chatMode`; MCP tools, completion requests, and media jobs
accept `chat_mode`: `normal`, `temporary`, `temporary-personalized`, or
`temporary-unpersonalized`. `temporary_chat` remains supported: false selects
Normal, and true requires Temporary Chat (Personalized on ChatGPT). Contradictory
fields are rejected. Exact personalization selections never fall back to another
history or personalization mode. Execution metadata reports `requestedSelection`
and `actualSelection` alongside the compatible normal/temporary classification.

The selected mode is captured before queueing. Mode changes isolate conversation
history, and exact personalization must be verified again before uploads, prompt
entry, submission, and continuation. A temporary URL alone does not prove the
selected personalization. Missing or ambiguous controls stop execution. Idle
availability uses a neutral status circle with a verification-on-start tooltip.
The text trigger opens a mode-selection popover with Recheck availability.
Recheck uses an isolated hidden page in the active account
partition, with an eight-second budget covering navigation, hydration and inspection.
It does not activate a chat mode or change an open conversation. Results remain
bound to the current account, partition and recipe; account or recipe changes
invalidate them. A failed check exposes retry/open-provider recovery. The exact
selected mode is still verified independently before uploads and submission.
