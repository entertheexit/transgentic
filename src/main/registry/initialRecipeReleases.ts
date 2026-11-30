import { catalogIdentity, type CatalogRecipe } from '../../shared/recipeCatalog.js';

// Release metadata for first launch when GitHub discovery is unavailable.
// Recipe contents are downloaded only after the user selects a provider.
const releases: ReadonlyArray<readonly [string, string, number, string, string, string]> = [
  ['alibaba-cloud.api', '1.0.2', 778222045, 'sha256:20b5d0070a0bd6a1e54b0c9f857e4fbd4c37dc49387a1095ac5320933cffa938', 'Alibaba Cloud Model Studio', 'Braces'],
  ['amazon-bedrock.api', '1.0.2', 778222379, 'sha256:c25e2c883a9988aacb5a931d2aa1ab2eea7d6be67296bcf682b5ded817f1a454', 'Amazon Bedrock', 'Braces'],
  ['antigravity.cli', '1.0.2', 778221943, 'sha256:59a47b4c3dfe71ae199899658aceab54d251ca1b6d73c048ff9a1941f46a41f6', 'Antigravity', 'Terminal'],
  ['azure-ai.api', '1.0.2', 778222012, 'sha256:097b1da76a5efc3e17859acb36eadddc395ab662572d94e6e89dcdf6cb0df108', 'Microsoft Azure AI', 'Braces'],
  ['byteplus.api', '1.0.2', 778221979, 'sha256:3c7d9f24850a96216d90dc5e4b915254ecadafb897cfd79aaa2aa734022c8f27', 'BytePlus ModelArk', 'Braces'],
  ['chatgpt.webview', '1.3.3', 778222314, 'sha256:7c0f3ebe769c42f90be927d9333f6cfa4ec872f09781c030ec878e60af2d2ca6', 'ChatGPT', 'Bot'],
  ['claude-code.cli', '1.0.2', 778222032, 'sha256:323a1745a3eadde63be3f3b64505be2f37e1bb8a97d10e5a326f0a8a15fa3e69', 'Claude Code', 'Brain'],
  ['claude.api', '1.0.2', 778223361, 'sha256:536f87b632268f33c178db51231fca584e94496254ff87802d5fba3745ead947', 'Claude', 'Brain'],
  ['claude.webview', '1.1.4', 778222126, 'sha256:9dca8d197913ea1ef8cc20abc59495843c6a06a7ea2ff1a578112325a2045ee6', 'Anthropic Claude', 'Brain'],
  ['codex.cli', '1.0.2', 778222134, 'sha256:b2c58a3332cfff9f2994a5625565e0d60755f2382bdd1a0706e32bb9bb9e74e2', 'Codex', 'Terminal'],
  ['cohere.api', '1.0.2', 778222700, 'sha256:38312da774d460175c32cac0f71e228b1577848ef352d3958366987e845975f0', 'Cohere', 'Braces'],
  ['deepseek.api', '1.0.2', 778223187, 'sha256:16296f3556bad6acf14d811260adb0e51a32af117badb128cf1eae780688b335', 'DeepSeek', 'Braces'],
  ['gemini.webview', '1.1.19', 778222624, 'sha256:702384b21680acf3c923a38afb9460e51ffd9290d6fd62a8dc2b55688f66cbdb', 'Google Gemini', 'Sparkles'],
  ['google-ai-studio.api', '1.0.3', 778222460, 'sha256:4b4cbefaa72bff046dc463c8f03659f742242baedf26a11fef92d4e66dd17d56', 'Google AI Studio', 'Sparkles'],
  ['grok.cli', '1.0.2', 778222946, 'sha256:002efdcd803965d1f36e76787e7ab3f4d0ed302828936f9c447c74ef82eb6239', 'Grok', 'Cpu'],
  ['grok.webview', '1.1.7', 778223344, 'sha256:cec811ec7ff5193f388d423b883eced80d62c08f7f6743af473e17fc0e00605f', 'xAI Grok', 'Cpu'],
  ['groq.api', '1.0.3', 778223217, 'sha256:ace8963284306755c4a56b02ce8f24d5e467d644dead5f05d017ce91ca6602f9', 'Groq', 'Braces'],
  ['lmstudio-local.api', '1.0.2', 778222626, 'sha256:2062a696508201e3b9829ad0121c7b09adcb19463d976f8f3600a8edf0d0196b', 'LM Studio', 'FlaskConical'],
  ['meta-model.api', '1.0.2', 778222548, 'sha256:4c3f031b41f3b12ec00e6cc23a80349719bb4abb37f62bc3e3a0327ebbf99f0d', 'Meta Model', 'Infinity'],
  ['meta.webview', '1.1.3', 778222531, 'sha256:422a681bfade46394aeaff496a51bce4d87dc62b6120d64fca7e59216b0ac57f', 'Meta AI', 'Infinity'],
  ['mistral.api', '1.0.2', 778223098, 'sha256:f34b9c4a8a736037aa77df0d83db2a2f3a5d1616b23884735365d1dba5465679', 'Mistral', 'Braces'],
  ['ollama-local.api', '1.0.2', 778223413, 'sha256:e2a78d2e484527cf226ec92b896933b26a53a7f3ca375c57b481592d4d693ffe', 'Ollama', 'Cpu'],
  ['openai.api', '1.0.4', 778222867, 'sha256:2a603825234111e98cdb0014bb055b01443b641346540d6f4a8835a9e6d55a6c', 'OpenAI', 'Bot'],
  ['openrouter.api', '1.0.2', 778223236, 'sha256:05fadd34e994ec4323dc3f2f2081ad0198ffe60457d65a712b3eed2b3acb8351', 'OpenRouter', 'Braces'],
  ['qwen-cloud.api', '1.0.2', 778223125, 'sha256:50f240229d2067e8b61c5b5a1605a8d1502ea67214146c9bddd6ec9b4638d06a', 'Qwen Cloud', 'Braces'],
  ['together-ai.api', '1.0.3', 778222928, 'sha256:242cf1777ce1ab6879be1116048ad628231244f606453b5f5d8b850b893ed7d4', 'Together AI', 'Braces'],
  ['xai.api', '1.0.3', 778223105, 'sha256:c1033e937af897f1567619b629c1f88ff256a063dc91ad405afc06cf9206f48c', 'xAI', 'Cpu'],
];

export function initialRecipeReleases(): CatalogRecipe[] {
  return releases.map(([repository, version, assetId, digest, title, iconName]) => ({
    ...catalogIdentity(repository)!, title, iconName, metadataDigest: digest, release: { version, assetId, digest },
  }));
}
