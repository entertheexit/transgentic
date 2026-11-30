# Transgentic provider health check · November 29, 2026

The live checks used the installed macOS Transgentic v2.5.0 build on macOS 27.2.1. The local source build used `8dda5a1` plus the working tree. Dates use Asia/Bangkok.

## MCP and gateway

The app initially had no listener. After launch, the old Codex bearer header returned HTTP 401. The installed app token returned HTTP 200, and the anonymous control returned HTTP 401. Codex’s private configuration now uses the accepted token on `127.0.0.1:58420`.

After the desktop restart, Streamable HTTP initialization, discovery, status, model catalog, routing, and media capability calls succeeded. A fresh Codex app-server and the repository stdio bridge each discovered 23 tools. Direct CLI status returned complete JSON and reported port 58420. The source changes reject an occupied gateway port, prefer the installed app token for the CLI, and let piped CLI output finish writing.

## Provider results

| Provider | Installed recipe | Evidence and result |
| --- | --- | --- |
| ChatGPT WebView | 1.3.3 | Live text reply passed. Catalog refresh exposed GPT-6.2. The GPT-5.6 Sol retirement notice appeared concatenated with its catalog label. |
| Claude WebView | 1.1.4 | Live General and Writing replies passed. Catalog refresh exposed Sonnet 5.5 and Haiku 5.5 for the active account. |
| Gemini WebView | 1.1.19 | Live text reply passed. Catalog refresh exposed Gemini 4 Neon and Hydrogen. Music failed at native tool-selection verification, before a track was returned. |
| Grok WebView | 1.1.7 | Live text reply passed. The WebView catalog exposed Auto, Fast, Expert, and Build. |
| Meta AI WebView | 1.1.3 | Live text reply passed. The WebView catalog exposed Instant and Thinking. |
| Custom WebViews | Two enabled | Both returned the text smoke-test marker through MCP. |
| Codex CLI 0.157.0 | 1.0.2 | Live General and Coding replies passed with the native default. The native cache exposed GPT-6.2 Sol and Astra. An explicit GPT-6.2 Sol request failed through Transgentic and directly in the native CLI, which reported that the model was outside the signed-in account’s accessible catalog. All four opt-in tests passed, covering resume, edit-only, command-only, and combined permissions in disposable projects. |
| Antigravity CLI 1.5.9 | 1.0.2 | Gemini 4 Neon Low returned the text marker through MCP. The live native list reported 27 model choices. All four opt-in tests passed, covering resume, edit-only, command-only, and combined permissions in disposable projects. |
| Claude Code 2.1.285 | 1.0.2 | Blocked by sign-in. The native CLI reported no authenticated session. |
| Grok CLI 1.0.89 | 1.0.2 | Blocked by an invalid refresh grant. The native CLI printed a cached list after live model discovery failed. |
| OpenAI API | 1.0.5 | The new image models appeared in installed MCP capabilities. The service needs an API key for live model discovery and generation. |
| Google AI Studio API | 1.0.3 | The service needs an API key for live model discovery and generation. |
| LM Studio | 1.0.2 | The live endpoint listed 11 models. Completions through MCP and the OpenAI-compatible `/v1` gateway passed. |
| Ollama | 1.0.2 | The preset is installed. The default local endpoint did not respond. |

Other public cloud API recipes were outside the configured live set. The workspace inventory check validated identities for 29 recipes.

### Live media jobs

- ChatGPT image completed. The downloaded artifact decoded at 1254 × 1254.
- Meta AI video completed. The downloaded artifact contained a 1280 × 720 video stream and an audio stream.
- Gemini music failed with `MEDIA_SETTINGS_FAILED` at tool selection. No playable artifact was returned.
- Speech generation requires a configured API provider. Other media providers, edits, attachment variants, and temporary-chat variants were outside the live smoke matrix.

## Public recipe update

The public OpenAI recipe adds GPT-Image-2.6 Sunburst and Flare. The previous GPT-Image-2 remains available as the default in the recipe while it is supported. OpenAI lists a February 10, 2027 shutdown for GPT-Image-2 and a January 6, 2027 shutdown for the current text-to-speech model. See the [image generation guide](https://developers.openai.com/api/docs/guides/image-generation) and [deprecations](https://developers.openai.com/api/docs/deprecations).

GitHub Actions published the [v1.0.5 recipe](https://github.com/transgentic/openai.api/releases/tag/v1.0.5) from `0ee1b27`. In the installed v2.5.0 app, the Support catalog offered Update for the installed v1.0.4 recipe. The app downloaded v1.0.5, showed Installed, and loaded it again after restart. The installed file matched the GitHub asset’s SHA-256 digest. MCP advertised both new image models with availability false while the key was missing. All 13 installed Support recipes matched the refreshed catalog versions.

## Local regression checks

The production build passed. The final standard suite passed 917 tests and skipped 12 opt-in cases. Publication checks and `git diff --check` passed. The gateway and CLI source repairs are local. The installed app audit exercised the independent support recipe release.

## Follow-up repairs

- Gemini Music now opens the composer tool menu only when needed and follows More tools when the music action is nested. The repair preserves the original selector and also accepts the verified active Music chip. A stale local override was archived after confirming it carried the same controls as the previous release. The installed app completed a normal-chat music job on port 58420. The downloaded artifact contained an audio stream, and the installed file matched the [public Gemini v1.1.20 release](https://github.com/transgentic/gemini.webview/releases/tag/v1.1.20) digest.
- The signed-in account’s live Codex catalog excludes GPT-6.2. Native Codex rejected both Sol and Astra in the GPT-6.2 family with `model_not_in_accessible_catalog`. Explicit GPT-6 Astra returned a live reply through MCP. The rebuilt runtime now distinguishes unverified cache entries from the live catalog and returns an account-specific model error when the native CLI rejects a selection.
- The native Grok command can exit successfully while reporting that it is unauthenticated and printing cached models. The rebuilt runtime treats that list as unverified. The installed MCP prompt still reported that sign-in was required. The OAuth attempt expired while awaiting the account decision.
- The follow-up production build passed, and the full regression suite passed 918 tests with 12 opt-in cases skipped. Live CLI checks confirmed both the Grok cache classification and the precise Codex account rejection through the rebuilt runtime.
- The Codex catalog probe now denies reads of saved conversations, which had delayed startup while the native app-server initialized its isolated SQLite database. The real production build returned the account’s six supported Codex base models through MCP on port 58420. It omitted GPT-6.2 and did not advertise Grok fallback models as available. The installed app was restored on the same port after the build check.
- After the user approved Grok Build sign-in in Chrome, the native CLI confirmed sign-in. The installed Transgentic app then returned the expected synthetic reply through `ask_grok_cli` on port 58420.
- A sandboxed account check confirmed that the native Codex CLI uses the requested ChatGPT account. Its live catalog still offered six base models and excluded both GPT-6.2 variants.
- The Transgentic connector in Codex returned the expected synthetic replies from Grok CLI and explicit `gpt-6-astra`. An explicit `gpt-6.2-sol` request through that same connector still failed.
- OpenAI documents that GPT-6.2 requires [Codex CLI 0.166.0 or later](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex). The old 0.157.0 catalog and model errors reflected that version restriction. Codex CLI 0.172.0 exposed both GPT-6.2 variants with the same signed-in account. Transgentic now points to that executable through its provider settings. Explicit requests to `gpt-6.2-sol` and `gpt-6.2-astra` both returned the expected replies through the installed MCP gateway on port 58420.
