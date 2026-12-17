# Weekly model and provider check, 17 December 2026

The installed Transgentic 2.5.0 application served the local MCP port on macOS 27.2.1. The source checkout was at `f204434` with local changes. Tests ran in Asia/Bangkok. The installed application served the live requests. Local repairs were verified separately.

## Refreshed catalogs and live text checks

All seven web catalogs had fresh model observations between 01:14 and 01:15. The five built-in web catalogs retained the same available IDs as the pre-check registry. The following table lists base choices without effort variants or provider defaults. Versions refer to installed Support recipes.

Each active row was tested through MCP in General, Coding and Writing. General requested an explicit web model or the CLI default. A pass means the returned text matched the requested literal after trimming whitespace. These calls do not independently prove which model the provider ultimately executed.

| Service and recipe | Catalog observation | General | Coding | Writing |
| --- | --- | --- | --- | --- |
| ChatGPT 1.3.3 | GPT-6.3 Astra, 6.2 Sol, 6.1 Terra, 6 Luna | Pass, Luna | Pass | Pass |
| Claude 1.1.4 | Sonnet 5.5 and Haiku 5.5 | Pass, Sonnet | Pass | Pass |
| Gemini 1.1.20 | 4 Hydrogen and 4 Neon, including low, medium and high effort for Neon | Pass, Hydrogen | Pass | Pass |
| Grok 1.1.7 | Auto, Fast, Expert and Build | Fail, Fast added a provider label | Fail, same prefix | Fail, refusal |
| Meta 1.1.3 | Instant and Thinking | Pass, Instant | Pass | Pass |
| Custom recipes, aggregate | Two distinct account catalogs | One pass, one added link text | Same | Same |
| Codex CLI 1.0.2 | 62 entries including defaults and efforts, up to GPT-6.3 Astra | Pass | Pass | Pass |
| Antigravity CLI 1.0.2 | 21 entries including default, Gemini 4, orchestrator and Claude 5.5 options | Pass | Pass | Pass |
| Claude Code 1.0.2 | Disabled and disconnected | Blocked | Blocked | Blocked |
| Grok CLI 1.0.2 | Disconnected, only a default entry | Blocked | Blocked | Blocked |
| Local LLM | Only default returned. Stored model observations date to 11 December local time | Not tested | Not tested | Not tested |
| Google AI Studio 1.0.3 and OpenAI API 1.0.5 | Only configured defaults returned | Not tested | Not tested | Not tested |

Installed native versions were Codex 0.157.0, Antigravity 1.5.25, Claude Code 2.1.285 and Grok 1.0.89. The installed LM Studio and Ollama support recipes were both 1.0.2. No separate enabled catalogs appeared for them.

Explicit temporary requests returned the expected marker for ChatGPT, Gemini and Claude. Desktop status still showed unknown availability for all three. Native privacy indicators and continuity remain unverified. Grok, Meta and the custom recipes declared no temporary support in this runtime.

## Routing and media

The main ChatGPT image rule references `transgentic/effort/gpt-6/high` and a medium fallback for the same base. Neither ID appeared in the refreshed catalog. Choose a current model in Routes before relying on this override. The co-pipeline lists Claude for images and ChatGPT for video and music, without corresponding available media capabilities. No route settings changed.

The desktop advertised image generation for ChatGPT, image/video/music for Gemini, and image/video for Grok and Meta. Custom recipes advertised different media sets. No paid generation or live attachment uploads were performed. Media settings, file handling and chat controls received local test coverage only. The check focused on model refresh and text compatibility. It did not exercise every effort, external API, CLI workspace grant, cancellation, account switch, follow-up or quota recovery path.

## Repairs and follow-up

- The Chrome sign-in check missed a visible Gemini sidebar account link because only the hidden header carried the expected label. The new selector matched the live avatar row. Synthetic browser checks covered hidden and unrelated links. The local Sync archive contains the fix. A real session transfer with the updated extension remains untested.
- Both custom recipes validated in the development snapshot. A browser fixture exercised embedded video dismissal, delayed confirmation and unrelated controls. Account-specific model discovery was tested separately. The installed desktop and its recipe stores were left in place.
- Provider adapter maintainers should inspect raw answer containers for the extra label and link text, then repeat the literal checks. Investigate the Grok writing refusal independently of extraction.
- The local build passed. The isolated suite passed 921 tests and skipped 12. Publication and whitespace checks passed. The checkout uses workspace recipe staging and has no generate:recipes or check:recipes scripts. No private recipe identifiers or browser captures are included here.
