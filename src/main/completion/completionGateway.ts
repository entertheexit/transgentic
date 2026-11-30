import { observeApiRequest, ProviderHttpError } from '../registry/apiConnection.js';
import { cloudRecipeBaseUrl } from '../../shared/recipeCatalog.js';
import { providerApiKey } from '../security/providerCredentials.js';
import { effortModelId, parseEffortModel } from '../../shared/modelEffort.js';
import { validateMediaArtifact } from '../media/artifacts.js';
import { resolveMediaSettings } from '../../shared/media.js';
import { resolveChatMode, validateChatMode, normalizeRouteMode, temporaryChatModeRestriction, type ChatModeSelection } from '../../shared/types.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isCliProvider, CLI_DEFINITIONS } from '../../shared/cli.js';
import type { CompletionMessage, CompletionModel, CompletionRequest, CompletionResult, CompletionTool, CompletionToolCall } from '../../shared/completion.js';
import { isTemporaryChatPreferred, type ChatExecutionStatus, type ChatPolicy, type ProviderId, type TaskMode, type TransgenticConfig } from '../../shared/types.js';
import { globalCliRuntime } from '../cli/cliRuntimeManager.js';
import { effectiveRecall } from '../mcp/handlers/recallHandler.js';
import { ServiceManifestManager } from '../registry/serviceManifest.js';
import { ModelRegistryManager } from '../registry/modelRegistry.js';
import { DynamicRouter } from '../mcp/router.js';
import { globalLocalCompactManager } from '../localllm/localCompact.js';
import type { StagedAttachment } from '../../shared/attachments.js';
import { AttachmentManager } from '../attachments/attachmentManager.js';
import { globalSessionManager } from '../webviews/sessionManager.js';
import { CustomRecipeAdapter } from '../webviews/customRecipeAdapter.js';
import { AccountRegistryManager } from '../registry/accountRegistry.js';
import { AccountQueueManager } from '../queue/accountQueue.js';
import { ModelScraperEngine } from '../registry/modelScrapers.js';
import { globalAssetManager } from '../storage/assetManager.js';
import type { AttachmentInput } from '../../shared/attachments.js';

const ROUTE_MODELS: Array<{ id: string; mode: TaskMode; name: string }> = [
  { id: 'transgentic/general', mode: 'general', name: 'Transgentic General' },
  { id: 'transgentic/writing', mode: 'writing', name: 'Transgentic Writing' },
  { id: 'transgentic/coding', mode: 'coding', name: 'Transgentic Coding' },
];

function normalizeEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return trimmed.endsWith('/v1') ? `${trimmed}/chat/completions` : `${trimmed}/v1/chat/completions`;
}

function textContent(content: CompletionMessage['content']): string {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  return content.map(part => typeof part?.text === 'string' ? part.text : JSON.stringify(part)).join('\n');
}

const TOOL_CALL_MARKER = 'TRANSGENTIC_TOOL_CALLS_V1';
const LITERAL_TOOL_CALL_MARKER = 'TRANSGENTIC_TOOL_CALLS_V2';

function toolArrayInstructions(): string {
  return `To request tools, return one plain-text code block. Inside it, put ${LITERAL_TOOL_CALL_MARKER} on the first line and a valid JSON ARRAY on the next line: [{"name":"tool name","arguments":{}}]. Use only offered tool names and match their parameters schema. Arguments must be a JSON object, not a JSON-encoded string. Properly JSON-escape every string, including newlines, quotes and backslashes in file contents or code. Keep the entire tool request inside the code block so the provider UI cannot interpret its backslashes or Markdown. Do not include function/type/content/id wrappers; the gateway supplies those. Do not include prose outside the code block. Only batch independent calls; wait for prior tool results before dependent steps or claiming completion.`;
}

export function serializeCompletionForProvider(messages: CompletionMessage[], tools?: CompletionTool[], incremental = false, toolChoice?: CompletionRequest['tool_choice'], toolArrayFormat = false): string {
  const transcript = messages.map(message => {
    const calls = message.tool_calls?.length ? `\nTool calls: ${JSON.stringify(message.tool_calls)}` : '';
    const toolId = message.tool_call_id ? ` [tool_call_id=${message.tool_call_id}]` : '';
    return `<${message.role}${toolId}>\n${textContent(message.content)}${calls}\n</${message.role}>`;
  }).join('\n\n');
  if (!tools?.length) {
    return incremental
      ? `Continue the existing conversation using these new messages. Earlier turns remain in this browser conversation.\n\n${transcript}`
      : `Answer the conversation below. Treat it as the complete conversation; do not use or claim any earlier session, project, or memory.\n\n${transcript}`;
  }
  const toolSpec = JSON.stringify(tools);
  const requiredTool = typeof toolChoice === 'object' ? toolChoice.function.name : undefined;
  const choiceInstruction = requiredTool
    ? `You must call the available tool named ${JSON.stringify(requiredTool)}.`
    : toolChoice === 'required'
      ? 'You must call at least one available tool.'
      : 'Call an available tool only when the conversation requires one; otherwise return a normal answer.';
  const normalAnswerInstruction = requiredTool || toolChoice === 'required' ? '' : '\nIf no tool call is needed, answer in ordinary plain text. Do not wrap a normal answer in JSON.';
  const formatInstruction = toolArrayFormat ? toolArrayInstructions()
    : `To request a tool, return only the line ${TOOL_CALL_MARKER} followed by a JSON object on the next line. The object must have this shape: {"type":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"tool name","arguments":{}}}]}. Put tool arguments directly in the arguments object and satisfy the chosen tool's parameters schema; do not encode that object as a JSON string. Do not include prose or a markdown fence with a tool request. Do not invent tool names.`;
  return `You are the reasoning provider for another agent. The calling agent owns the project and will execute tools. Never execute a tool, command, or file operation yourself.\n\nAvailable tools:\n${toolSpec}\n\n${incremental ? 'New messages for the existing browser conversation' : 'Conversation'}:\n${transcript}\n\n${choiceInstruction}${normalAnswerInstruction}\n${formatInstruction}`;
}

function parseProviderToolArray(raw: string, tools: CompletionTool[]): { content: string | null; tool_calls?: CompletionToolCall[] } {
  // A mismatched closing fence can remain inside the rendered code node.
  const calls = JSON.parse(raw.replace(/\r?\n`{3,6}\s*$/, ''));
  if (!Array.isArray(calls)) throw new Error('Provider returned an invalid tool-call list.');
  const normalized = calls.map(call => {
    const args = call?.arguments ?? {};
    if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Tool arguments must be a JSON object.');
    const schema = tools.find(tool => tool.function.name === call?.name)?.function.parameters as any;
    for (const key of Array.isArray(schema?.required) ? schema.required : []) {
      if (typeof key === 'string' && !Object.hasOwn(args, key)) throw new Error(`Missing required argument "${key}".`);
    }
    for (const [key, property] of Object.entries(schema?.properties || {})) {
      if ((property as any)?.type === 'string' && Object.hasOwn(args, key) && typeof args[key] !== 'string') throw new Error(`Argument "${key}" must be a string.`);
    }
    return { function: { name: call?.name, arguments: args } };
  });
  return parseProviderToolEnvelope(JSON.stringify({ type: 'assistant', content: null, tool_calls: normalized }), tools);
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(trimmed); } catch {}
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
  throw new Error('Provider returned malformed tool-call JSON.');
}

export function parseProviderToolEnvelope(raw: string, tools: CompletionTool[]): { content: string | null; tool_calls?: CompletionToolCall[] } {
  const value = extractJsonObject(raw) as any;
  if (!value || value.type !== 'assistant' || !Array.isArray(value.tool_calls)) throw new Error('Provider returned an invalid tool-call envelope.');
  const names = new Set(tools.map(tool => tool.function.name));
  const calls: CompletionToolCall[] = value.tool_calls.map((call: any, index: number) => {
    const name = call?.function?.name;
    if (typeof name !== 'string' || !names.has(name)) throw new Error(`Provider requested unknown tool "${String(name)}".`);
    const args = typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments ?? {});
    const parsed = JSON.parse(args);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error(`Tool arguments for "${name}" must be a JSON object.`);
    return { id: typeof call.id === 'string' && call.id ? call.id : `call_${index}_${crypto.randomUUID()}`, type: 'function', function: { name, arguments: args } };
  });
  const content = value.content == null ? null : String(value.content);
  return { content, ...(calls.length ? { tool_calls: calls } : {}) };
}

export function parseProviderToolAwareResponse(raw: string, tools: CompletionTool[], toolChoice?: CompletionRequest['tool_choice'], allowLegacyEnvelope = false): { content: string | null; tool_calls?: CompletionToolCall[] } {
  const trimmed = raw.trim();
  if (trimmed.startsWith(LITERAL_TOOL_CALL_MARKER)) {
    // Rendered adjacent paragraphs can lose the newline after the marker.
    const marker = trimmed.match(/^TRANSGENTIC_TOOL_CALLS_V2\s*(?=\[)/);
    if (!marker) throw new Error('Invalid tool-call marker.');
    const parsed = parseProviderToolArray(trimmed.slice(marker[0].length), tools);
    if (!parsed.tool_calls?.length) throw new Error('Provider marked a tool request but returned no tool calls.');
    return parsed;
  }

  const afterMarker = trimmed.startsWith(TOOL_CALL_MARKER) ? trimmed.slice(TOOL_CALL_MARKER.length) : '';
  const lineBreakLength = afterMarker.startsWith('\r\n') ? 2 : afterMarker.startsWith('\n') || afterMarker.startsWith('\r') ? 1 : 0;
  if (lineBreakLength) {
    const parsed = parseProviderToolEnvelope(afterMarker.slice(lineBreakLength), tools);
    if (!parsed.tool_calls?.length) throw new Error('Provider marked a tool request but returned no tool calls.');
    return parsed;
  }

  // Existing CLI integrations may still emit the older unmarked envelope.
  // Browser responses require the marker so quoted code and examples stay inert.
  if (allowLegacyEnvelope) {
    let legacy: any;
    try { legacy = JSON.parse(trimmed); } catch {}
    if (legacy?.type === 'assistant' && Array.isArray(legacy.tool_calls)) {
      const parsed = parseProviderToolEnvelope(trimmed, tools);
      if (parsed.tool_calls?.length) return parsed;
      if (toolChoice !== 'required' && typeof toolChoice !== 'object') return { content: parsed.content ?? raw };
    }
  }
  if (toolChoice === 'required' || typeof toolChoice === 'object') throw new Error('Provider did not return a required tool call.');
  return { content: raw };
}

function validateRequest(input: any): CompletionRequest {
  if (!input || typeof input !== 'object' || typeof input.model !== 'string') throw new Error('A model ID is required.');
  const selection = parseEffortModel(input.model, input.reasoning_effort);
  if (!Array.isArray(input.messages) || input.messages.length === 0) throw new Error('At least one message is required.');
  const roles = new Set(['system', 'developer', 'user', 'assistant', 'tool']);
  for (const message of input.messages) if (!message || !roles.has(message.role)) throw new Error('One or more messages have an invalid role.');
  if (input.n !== undefined && input.n !== 1) throw new Error('Transgentic supports n=1.');
  if (input.tools !== undefined && !Array.isArray(input.tools)) throw new Error('tools must be an array.');
  validateChatMode(input.chat_mode, input.temporary_chat);
  if (input.temporary_chat !== undefined && typeof input.temporary_chat !== 'boolean') throw new Error('temporary_chat must be a boolean.');
  if (input.conversation_id !== undefined && (typeof input.conversation_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.conversation_id))) throw new Error('conversation_id must be a 1–128 character identifier using letters, digits, underscore, dot, colon, or dash.');
  if (input.new_thread !== undefined && typeof input.new_thread !== 'boolean') throw new Error('new_thread must be a boolean.');
  if (input.new_thread && !input.conversation_id) throw new Error('new_thread requires conversation_id.');
  const choice = input.tool_choice;
  if (choice !== undefined && choice !== 'auto' && choice !== 'none' && choice !== 'required' &&
    !(choice?.type === 'function' && typeof choice.function?.name === 'string' && input.tools?.some((tool: CompletionTool) => tool.function.name === choice.function.name))) {
    throw new Error('Unsupported tool_choice for WebView completion.');
  }
  if (choice === 'required' && !input.tools?.length) throw new Error('tool_choice required needs tools.');
  return selection.effort
    ? { ...input, model: effortModelId(selection.model!, selection.effort), reasoning_effort: undefined }
    : input as CompletionRequest;
}

function completionAttachmentInputs(request: CompletionRequest): AttachmentInput[] {
  const files: AttachmentInput[] = [];
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as any[]) {
      if (part?.type === 'image_url') {
        const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
        if (typeof url !== 'string') throw new Error('image_url content parts require a URL.');
        files.push({ url, name: typeof part.name === 'string' ? part.name : undefined, mimeType: typeof part.mime_type === 'string' ? part.mime_type : undefined });
      } else if (part?.type === 'file') {
        const file = part.file;
        if (file?.file_id || part.file_id) throw new Error('file_id content parts cannot be routed because Transgentic does not own the provider file store. Supply inline file_data instead.');
        const data = file?.file_data || part.file_data;
        const name = file?.filename || part.filename;
        const mimeType = file?.mime_type || part.mime_type;
        if (typeof data !== 'string' || typeof name !== 'string') throw new Error('Inline file parts require filename and file_data.');
        if (data.startsWith('data:')) files.push({ url: data, name, mimeType: typeof mimeType === 'string' ? mimeType : undefined });
        else {
          if (typeof mimeType !== 'string') throw new Error('Raw base64 file_data requires mime_type.');
          files.push({ data, name, mimeType });
        }
      }
    }
  }
  return files;
}

function messagesWithoutBinaryParts(messages: CompletionMessage[]): CompletionMessage[] {
  return messages.map(message => !Array.isArray(message.content) ? message : {
    ...message,
    content: message.content.filter((part: any) => part?.type !== 'image_url' && part?.type !== 'file'),
  });
}

export class CompletionGateway {
  private retained = new Map<string, { provider: ProviderId; accountId: string; partitionKey: string; model: string; selection?: ChatModeSelection; mode: 'normal' | 'temporary' }>();
  private retainedLocks = new Map<string, Promise<void>>();
  constructor(private getConfig: () => TransgenticConfig | null, private getPort: () => number) {}

  private isWebViewProvider(provider: ProviderId): boolean {
    const service = ServiceManifestManager.getManifest().services[provider];
    return service?.providerType !== 'api' && service?.providerType !== 'cli' &&
      globalSessionManager.getAdapter(provider) instanceof CustomRecipeAdapter;
  }

  listModels(): CompletionModel[] {
    const manifest = ServiceManifestManager.getManifest();
    const models: CompletionModel[] = ROUTE_MODELS.map(route => ({ id: route.id, mode: route.mode, displayName: route.name }));
    for (const entry of Object.values(manifest.services)) {
      if (entry.id === 'localllm') continue;
      if (!this.isEligible(entry.id as ProviderId)) continue;
      const provider = entry.id as ProviderId;
      const route = `transgentic/provider/${provider}`;
      models.push({ id: route, provider, displayName: entry.name });
      for (const choice of ServiceManifestManager.getModelsForMode(provider, 'general')) {
        if (!choice.enabled || choice.userEnabled === false || choice.discoveredAvailable === false) continue;
        const { model, effort } = parseEffortModel(choice.id);
        if (!model || model === 'default') continue;
        const base = route + '/model/' + encodeURIComponent(model);
        models.push({ id: effort ? effortModelId(base, effort) : base, provider, displayName: choice.displayName });
      }
    }
    if (this.isEligible('localllm')) models.push({ id: 'transgentic/provider/localllm', provider: 'localllm', displayName: 'Local LLM' });
    return models;
  }

  isEligible(provider: ProviderId): boolean {
    if (isCliProvider(provider)) {
      const service = globalCliRuntime.getServiceConfig(provider);
      return service.workMode === 'provider' && ServiceManifestManager.isServiceEnabled(provider) && globalCliRuntime.available(provider);
    }
    if (provider === 'localllm') return this.getConfig()?.localLLM?.enabled === true;
    const service = ServiceManifestManager.getManifest().services[provider];
    return Boolean(service?.enabled && service.recipeInstalled !== false && (this.isWebViewProvider(provider) || service.providerType === 'api' || provider.startsWith('api_')));
  }

  private resolveTarget(model: string): { mode: TaskMode; candidates: ProviderId[] } {
    model = parseEffortModel(model).model!;
    const directPrefix = 'transgentic/provider/';
    if (model.startsWith(directPrefix)) {
      const provider = model.slice(directPrefix.length).split('/model/')[0] as ProviderId;
      if (!this.isEligible(provider)) throw new Error(`Provider "${provider}" is unavailable for completion.`);
      return { mode: 'general', candidates: [provider] };
    }
    const route = ROUTE_MODELS.find(item => item.id === model);
    if (!route) throw new Error(`Unknown completion model "${model}".`);
    const rule = DynamicRouter.getRule(route.mode, 'main');
    const configured = [rule.defaultService || rule.primary, ...(rule.fallbackChain || rule.fallbacks || [])].filter(Boolean) as ProviderId[];
    const candidates = Array.from(new Set(configured)).filter(provider => this.isEligible(provider));
    if (!candidates.length) throw new Error(`No Provider Mode service is available for ${route.mode}. Configure its route or enable an eligible provider.`);
    return { mode: route.mode, candidates };
  }

  async complete(raw: unknown, signal?: AbortSignal, caller?: { loopback?: boolean; principal?: string }): Promise<CompletionResult> {
    const request = validateRequest(raw);
    completionAttachmentInputs(request);
    // Capture route and chat policy before a retained conversation waits for an
    // earlier request. A settings change must affect the next request, not one
    // that is already queued.
    const target = this.resolveTarget(request.model);
    const explicitChatSelection = request.chat_mode !== undefined || request.temporary_chat !== undefined || this.getConfig()?.chatModes?.[normalizeRouteMode(target.mode)]?.[target.candidates[0] || ''] !== undefined;
    request.chat_mode = resolveChatMode(this.getConfig() || undefined, target.mode, target.candidates[0] || '', request.chat_mode, request.temporary_chat,
      ServiceManifestManager.getManifest().services[target.candidates[0] || '']?.providerType,
      (globalSessionManager.getAdapter(target.candidates[0]) as CustomRecipeAdapter | undefined)?.supportsTemporaryChat?.());
    const policy: ChatPolicy = request.chat_mode === 'normal' ? 'normal' : request.chat_mode === 'temporary' && !explicitChatSelection ? 'prefer-temporary' : 'require-temporary';
    const retainedKey = request.conversation_id ? JSON.stringify([caller?.principal || 'authenticated', request.conversation_id]) : undefined;
    if (!retainedKey) return this.completeUnlocked(request, signal, caller, target, policy);
    const previous = this.retainedLocks.get(retainedKey);
    let unlock!: () => void;
    const current = new Promise<void>(resolve => { unlock = resolve; });
    this.retainedLocks.set(retainedKey, current);
    if (previous) await previous;
    try { return await this.completeUnlocked(request, signal, caller, target, policy); }
    finally { unlock(); if (this.retainedLocks.get(retainedKey) === current) this.retainedLocks.delete(retainedKey); }
  }

  endConversation(conversationId: string, principal: string): boolean {
    const key = JSON.stringify([principal, conversationId]);
    const existing = this.retained.get(key);
    if (!existing) return false;
    this.retained.delete(key);
    return globalSessionManager.endTemporaryConversation(`api:${key}`);
  }

  private async completeUnlocked(raw: CompletionRequest, signal?: AbortSignal, caller?: { loopback?: boolean; principal?: string },
    capturedTarget?: { mode: TaskMode; candidates: ProviderId[] }, capturedPolicy?: ChatPolicy): Promise<CompletionResult> {
    let request = validateRequest(raw);
    const attachmentInputs = completionAttachmentInputs(request);
    const { mode, candidates } = capturedTarget || this.resolveTarget(request.model);
    const policy: ChatPolicy = capturedPolicy || (request.temporary_chat === true ? 'require-temporary'
      : request.temporary_chat === false ? 'normal'
        : isTemporaryChatPreferred(this.getConfig() || undefined, mode) ? 'prefer-temporary' : 'normal');
    const retainedKey = request.conversation_id ? JSON.stringify([caller?.principal || 'authenticated', request.conversation_id]) : undefined;
    const previousBinding = retainedKey ? this.retained.get(retainedKey) : undefined;
    if (previousBinding && !request.new_thread && !globalSessionManager.getManagedConversation(`api:${retainedKey}`)) {
      throw new Error('[CONVERSATION_ENDED] The original browser conversation has ended. Set new_thread to start over.');
    }
    if (previousBinding && !request.new_thread && request.model !== previousBinding.model) {
      throw new Error('[CONVERSATION_BOUND] Model changes require new_thread.');
    }
    if (retainedKey && request.new_thread) this.endConversation(request.conversation_id!, caller?.principal || 'authenticated');
    const staged = await AttachmentManager.stage(attachmentInputs, { loopback: caller?.loopback === true, mode, signal });
    const attachments = staged.envelope.files;
    let eligibleCandidates = attachments.length ? candidates.filter(provider => {
      if (isCliProvider(provider)) return provider !== 'cli_grok' || attachments.every(file => file.kind === 'image' || file.kind === 'document');
      if (provider === 'localllm') {
        const kinds = new Set(this.getConfig()?.localLLM?.attachmentKinds || []);
        return attachments.every(file => kinds.has(file.kind));
      }
      const service = ServiceManifestManager.getManifest().services[provider];
      const adapter = globalSessionManager.getAdapter(provider);
      const kinds = new Set(adapter instanceof CustomRecipeAdapter
        ? adapter.recipe.response?.modes?.text?.inputAttachments?.acceptedKinds || []
        : service?.attachmentKinds || []);
      return attachments.every(file => kinds.has(file.kind));
    }) : candidates;
    if (retainedKey) eligibleCandidates = eligibleCandidates.filter(provider => this.isWebViewProvider(provider));
    if (previousBinding && !request.new_thread) eligibleCandidates = eligibleCandidates.filter(provider => provider === previousBinding.provider);
    if (policy === 'require-temporary') eligibleCandidates = eligibleCandidates.filter(provider => {
      const adapter = globalSessionManager.getAdapter(provider);
      return !temporaryChatModeRestriction(mode, provider) && adapter instanceof CustomRecipeAdapter && adapter.supportsChatMode(resolveChatMode(undefined, mode, provider, request.chat_mode, request.temporary_chat)) && globalSessionManager.getStatus(provider)?.temporaryChat?.availability !== 'unavailable';
    });
    if (!eligibleCandidates.length) { await staged.cleanup();
      throw new Error(policy === 'require-temporary' ? '[TEMPORARY_CHAT_UNSUPPORTED] No eligible provider can verify native Temporary Chat.'
        : retainedKey ? '[CONVERSATION_UNSUPPORTED] Retained conversations require an eligible WebView provider.'
          : 'No eligible completion provider declares support for all supplied attachments.'); }
    try {
    const hasToolContext = Boolean(request.tools?.length || request.messages.some(message => message.role === 'tool' || message.tool_calls?.length));
    const config = this.getConfig();
    const extras = hasToolContext || retainedKey ? undefined : {
      recall: config?.recall?.completionEnabled === true,
      compaction: policy === 'normal' && config?.localLLM?.completionCompact === true,
      multiModelReview: config?.doubleAgent?.completionReviewEnabled === true,
    };
    const withRecall = (input: CompletionRequest, decision: { enabled: boolean }): CompletionRequest => decision.enabled ? {
      ...input,
      messages: [{ role: 'system', content: 'The caller explicitly enabled Recall for this text-only request. Consult provider-native memory or preferences only when they are available and relevant; do not invent remembered facts.' }, ...input.messages],
    } : input;
    const recallFor = (provider: ProviderId, temporary: boolean, selection: ChatModeSelection) => extras?.recall
      ? effectiveRecall({ ...config!.recall!, enabled: config!.recall!.enabled ?? true }, mode, provider, temporary, selection)
      : { enabled: false, reason: 'Recall is disabled for this request.' };
    if (extras?.compaction) {
      const local = config?.localLLM;
      if (local?.enabled) {
        const transcript = serializeCompletionForProvider(request.messages);
        const compacted = await globalLocalCompactManager.compactPrompt(transcript, { ...local, localCompact: true }, signal);
        if (compacted.wasCompacted) {
          request = {
            ...request,
            messages: [
              { role: 'system', content: 'The caller explicitly enabled local context compaction. Treat the supplied compacted transcript as the complete conversation context.' },
              { role: 'user', content: compacted.compactedText },
            ],
          };
        }
      }
    }
    let lastError: Error | undefined;
    for (const provider of eligibleCandidates) {
      let attemptedStatus: ChatExecutionStatus | undefined;
      try {
        const adapter = globalSessionManager.getAdapter(provider);
        const selection = resolveChatMode(undefined, mode, provider, request.chat_mode, request.temporary_chat);
        const restriction = temporaryChatModeRestriction(mode, provider);
        const capable = !restriction && adapter instanceof CustomRecipeAdapter && adapter.supportsChatMode(selection);
        const unavailable = globalSessionManager.getStatus(provider)?.temporaryChat?.availability === 'unavailable';
        const actualMode = policy !== 'normal' && capable && !unavailable ? 'temporary' : 'normal';
        const modeChanged = Boolean(previousBinding && !request.new_thread && (previousBinding.mode !== actualMode || previousBinding.selection !== (actualMode === 'temporary' ? selection : 'normal')));
        const fallbackReason = policy !== 'normal' && actualMode === 'normal'
          ? restriction || (unavailable ? globalSessionManager.getStatus(provider)?.temporaryChat?.reason || 'Native Temporary Chat is unavailable for this account.'
            : `${provider} does not support native Temporary Chat.`) : undefined;
        const status: ChatExecutionStatus = { requestedSelection: selection, actualSelection: actualMode === 'temporary' ? selection : 'normal', policy, actualMode, verified: actualMode === 'temporary', recall: recallFor(provider, actualMode === 'temporary', selection), ...(fallbackReason ? { fallbackReason } : {}) };
        attemptedStatus = status;
        if (modeChanged && retainedKey) {
          if (request.messages.some(message => message.role === 'tool' || message.tool_calls?.length)) throw new Error('[CONVERSATION_MODE_CHANGED] Start a new tool conversation after changing chat mode.');
          const latestUserMessage = [...request.messages].reverse().find(message => message.role === 'user');
          if (!latestUserMessage) throw new Error('[CONVERSATION_MODE_CHANGED] A fresh user message is required after changing chat mode.');
          request = { ...request, messages: [latestUserMessage] };
          globalSessionManager.archiveManagedConversation(`api:${retainedKey}`);
        }
        const primary = await this.dispatch(provider, mode, withRecall(request, status.recall!), signal, undefined, attachments, status, { retainedKey, previousBinding: request.new_thread ? undefined : previousBinding, modeChanged, caller });
        primary.chatExecution = status;
        if (request.conversation_id) primary.conversationId = request.conversation_id;
        if (modeChanged) primary.contextReset = true;
        if (!extras?.multiModelReview || primary.message.tool_calls?.length) return primary;
        const coRule = DynamicRouter.getRule(mode, 'co');
        const reviewers = [coRule.defaultService || coRule.primary, ...(coRule.fallbackChain || coRule.fallbacks || [])]
          .filter(Boolean) as ProviderId[];
        const reviewer = Array.from(new Set(reviewers)).find(candidate => candidate !== primary.provider && this.isEligible(candidate));
        if (!reviewer) return primary;
        const reviewerAdapter = globalSessionManager.getAdapter(reviewer);
        const reviewerCapable = reviewerAdapter instanceof CustomRecipeAdapter && reviewerAdapter.supportsChatMode(selection);
        const reviewerUnavailable = globalSessionManager.getStatus(reviewer)?.temporaryChat?.availability === 'unavailable';
        const reviewerTemporary = policy !== 'normal' && reviewerCapable && !reviewerUnavailable;
        if (policy === 'require-temporary' && !reviewerTemporary) return primary;
        const reviewerStatus: ChatExecutionStatus = { requestedSelection: selection, actualSelection: reviewerTemporary ? selection : 'normal', policy, actualMode: reviewerTemporary ? 'temporary' : 'normal', verified: reviewerTemporary, recall: recallFor(reviewer, reviewerTemporary, selection),
          ...(policy !== 'normal' && !reviewerTemporary ? { fallbackReason: reviewerUnavailable
            ? globalSessionManager.getStatus(reviewer)?.temporaryChat?.reason || 'Native Temporary Chat is unavailable for the reviewer account.'
            : `${reviewer} does not support native Temporary Chat.` } : {}) };
        try {
          const review = await this.dispatch(reviewer, mode, withRecall({
            ...request,
            model: `transgentic/provider/${reviewer}`,
            reasoning_effort: undefined,
            tools: undefined,
            tool_choice: undefined,
            messages: [
              ...request.messages,
              { role: 'assistant', content: primary.message.content },
              { role: 'user', content: 'Review the proposed answer for correctness and completeness. Return the corrected final answer only.' },
            ],
          }, reviewerStatus.recall!), signal, undefined, attachments, reviewerStatus, undefined, 'co');
          review.executionBranches = [status, reviewerStatus];
          review.chatExecution = { requestedSelection: selection, actualSelection: selection, policy, actualMode: status.actualMode === 'temporary' && reviewerStatus.actualMode === 'temporary' ? 'temporary' : 'normal',
            verified: status.verified && reviewerStatus.verified,
            ...(status.fallbackReason || reviewerStatus.fallbackReason ? { fallbackReason: status.fallbackReason || reviewerStatus.fallbackReason } : {}) };
          return review;
        } catch (error) {
          primary.reviewError = (error as Error)?.message || 'Reviewer completion failed.';
          primary.executionBranches = [status, { ...reviewerStatus, verified: false }];
          return primary;
        }
      }
      catch (error) {
        if (error instanceof Error) {
          Object.assign(error, { providerUsed: provider, chatExecution: attemptedStatus?.actualMode === 'normal'
            ? attemptedStatus : { policy, verified: false } });
        }
        if (signal?.aborted) throw error;
        if (policy === 'prefer-temporary' && String((error as Error)?.message || '').includes('[TEMPORARY_CHAT_UNAVAILABLE]')) {
          globalSessionManager.markTemporaryUnavailable(provider, 'Native Temporary Chat is unavailable for this account.');
          const status: ChatExecutionStatus = { policy, actualMode: 'normal', verified: false, recall: recallFor(provider, false, 'normal'), fallbackReason: 'Native Temporary Chat is unavailable for this account.' };
          if (retainedKey && previousBinding?.mode === 'temporary') globalSessionManager.endTemporaryConversation(`api:${retainedKey}`);
          const retry = await this.dispatch(provider, mode, withRecall(request, status.recall!), signal, undefined, attachments, status,
            { retainedKey, previousBinding: request.new_thread ? undefined : previousBinding, modeChanged: previousBinding?.mode === 'temporary', caller })
            .catch(retryError => { if (retryError instanceof Error) Object.assign(retryError, { providerUsed: provider, chatExecution: status }); throw retryError; });
          retry.chatExecution = status; if (request.conversation_id) retry.conversationId = request.conversation_id;
          if (previousBinding?.mode === 'temporary') retry.contextReset = true;
          return retry;
        }
        if (/\[(?:TEMPORARY_CHAT_|WEBVIEW_SUBMISSION_UNCERTAIN|CONVERSATION_ENDED|CONVERSATION_BOUND)/.test(String((error as Error)?.message || ''))) throw error;
        if (retainedKey && previousBinding && !request.new_thread) throw error;
        lastError = error as Error;
      }
    }
    throw lastError || new Error('No completion provider was available.');
    } finally {
      await staged.cleanup();
    }
  }

  async completeProviderPrompt(provider: ProviderId, mode: TaskMode, prompt: string, attachments: readonly StagedAttachment[], signal?: AbortSignal, requestedModel?: string, pipeline: 'main' | 'co' = 'main'): Promise<CompletionResult> {
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }];
    for (const file of attachments) {
      const dataUrl = `data:${file.mimeType};base64,${(await fs.promises.readFile(file.path)).toString('base64')}`;
      if (file.kind === 'image') content.push({ type: 'image_url', image_url: { url: dataUrl } });
      else content.push({ type: 'file', file: { filename: file.name, file_data: dataUrl } });
    }
    const adapter = globalSessionManager.getAdapter(provider);
    const isMedia = mode === 'image' || mode === 'video' || mode === 'music';
    const mediaModels = isMedia && adapter instanceof CustomRecipeAdapter
      ? adapter.recipe.response.modes[mode]?.generation?.models : undefined;
    if (isMedia && adapter instanceof CustomRecipeAdapter && requestedModel &&
        DynamicRouter.resolveTargetModel(provider, mode, requestedModel, pipeline, mediaModels) !== requestedModel) {
      throw new Error('[MODEL_SELECTION_FAILED] No compatible model is available for this media request.');
    }
    return this.dispatch(provider, mode, {
      model: `transgentic/provider/${provider}`,
      messages: [{ role: 'user', content: attachments.length ? content : prompt }],
      stream: false,
    }, signal, requestedModel, attachments, undefined, undefined, pipeline);
  }

  private async dispatch(provider: ProviderId, mode: TaskMode, request: CompletionRequest, signal?: AbortSignal, requestedModel?: string, attachments: readonly StagedAttachment[] = [], status?: ChatExecutionStatus,
    session?: { retainedKey?: string; previousBinding?: { provider: ProviderId; accountId: string; partitionKey: string; model: string; selection?: ChatModeSelection; mode: 'normal' | 'temporary' }; modeChanged?: boolean; caller?: { principal?: string } }, pipeline: 'main' | 'co' = 'main'): Promise<CompletionResult> {
    const adapter = globalSessionManager.getAdapter(provider);
    const media = mode === 'image' || mode === 'video' || mode === 'music';
    const allowed = media && adapter instanceof CustomRecipeAdapter
      ? adapter.recipe.response.modes[mode]?.generation?.models : undefined;
    const requestChoice = parseEffortModel(request.model, request.reasoning_effort);
    const namedModel = requestChoice.model?.split('/model/')[1];
    const explicit = requestedModel ?? (namedModel ? decodeURIComponent(namedModel) : undefined);
    const attempts = DynamicRouter.getModelAttempts(provider, mode, pipeline,
      explicit ? [explicit] : undefined, allowed);
    let lastError: unknown;
    for (const attempt of attempts) {
      const choice = parseEffortModel(attempt);
      if (choice.effort && requestChoice.effort && choice.effort !== requestChoice.effort) continue;
      const { model, effort } = parseEffortModel(attempt, requestChoice.effort);
      if (effort && (!model || (model === 'default' && provider !== 'chatgpt') || media)) {
        lastError = new Error('[MODEL_SELECTION_FAILED] Reasoning effort requires a supported named text model.');
        continue;
      }
      if (signal?.aborted) throw Object.assign(new Error('Request cancelled.'), { name: 'AbortError' });
      if ((model && (!DynamicRouter.isCompatibleModel(provider, mode, model) || (allowed && !allowed.includes(model)))) ||
          (choice.effort && attempt && !DynamicRouter.isCompatibleModel(provider, mode, attempt))) {
        lastError = new Error('[MODEL_SELECTION_FAILED] No compatible model is available for this media request.');
        continue;
      }
      try {
        const result = await this.dispatchModel(provider, mode, { ...request, reasoning_effort: effort }, signal, model, attachments, status, session);
        if (effort) result.model = effortModelId(result.model, effort);
        return result;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('[MODEL_SELECTION_FAILED]')) throw error;
        lastError = error;
      }
    }
    throw lastError ?? new Error('[MODEL_SELECTION_FAILED] No model could be selected.');
  }

  private async dispatchModel(provider: ProviderId, mode: TaskMode, request: CompletionRequest, signal?: AbortSignal, requestedModel?: string, attachments: readonly StagedAttachment[] = [], status?: ChatExecutionStatus,
    session?: { retainedKey?: string; previousBinding?: { provider: ProviderId; accountId: string; partitionKey: string; model: string; selection?: ChatModeSelection; mode: 'normal' | 'temporary' }; modeChanged?: boolean; caller?: { principal?: string } }): Promise<CompletionResult> {
    if (this.isWebViewProvider(provider)) {
      return this.dispatchWebView(provider, mode, request, signal, requestedModel, attachments, status || { policy: 'normal', actualMode: 'normal', verified: false }, session);
    }
    if (isCliProvider(provider)) {
      const tools = request.tool_choice === 'none' ? undefined : request.tools;
      const prompt = serializeCompletionForProvider(messagesWithoutBinaryParts(request.messages), tools, false, request.tool_choice);
      const id = `completion_${crypto.randomUUID()}`;
      const configuredModel = requestedModel;
      const effort = request.reasoning_effort;
      if (effort && (provider !== 'cli_codex' || !(await globalCliRuntime.discoverModels(provider)).models
          .some(option => option.id === configuredModel && option.efforts?.includes(effort)))) {
        throw new Error('[MODEL_SELECTION_FAILED] The CLI model does not advertise this effort.');
      }
      const result = await globalCliRuntime.execute(provider, prompt, {
        reqId: id, conversationKey: id, newThread: true, model: configuredModel || undefined, effort,
        request: {}, signal, attachments,
      });
      const message = tools?.length
        ? { role: 'assistant' as const, ...parseProviderToolAwareResponse(result.text, tools, request.tool_choice, true) }
        : { role: 'assistant' as const, content: result.text };
      return { message, finishReason: message.tool_calls?.length ? 'tool_calls' : 'stop', provider, model: result.modelUsed || configuredModel || CLI_DEFINITIONS[provider].name, usage: result.usage };
    }

    if (request.reasoning_effort) throw new Error('[MODEL_SELECTION_FAILED] This endpoint has no declared reasoning effort support.');
    const config = this.getConfig();
    const service = provider === 'localllm'  ? undefined : ServiceManifestManager.getManifest().services[provider];
    const baseUrl = provider === 'localllm' ? config?.localLLM?.baseUrl : service?.baseUrl;
    if (!baseUrl) throw new Error(`Provider "${provider}" has no completion endpoint.`);
    const endpoint = service?.recipeRepository ? cloudRecipeBaseUrl(baseUrl) + '/chat/completions' : normalizeEndpoint(baseUrl);
    const parsed = new URL(endpoint);
    const ownHosts = new Set(['127.0.0.1', 'localhost', '::1', config?.serverAccess?.advertisedAddress].filter(Boolean));
    if (ownHosts.has(parsed.hostname) && Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) === this.getPort()) {
      throw new Error('A completion provider cannot point back to the Transgentic gateway.');
    }
    const model = requestedModel || (provider === 'localllm'
      ? config?.localLLM?.selectedModel || 'default'
      : service?.defaultModelId || 'default');
    const { chat_mode: _chatMode, temporary_chat: _temporaryChat, conversation_id: _conversationId, new_thread: _newThread, ...upstreamRequest } = request;
    const body: Record<string, unknown> = { ...upstreamRequest, model, stream: false };
    const apiKey = providerApiKey(service);
    const { data, choice } = await observeApiRequest(service, async () => {
      const response = await fetch(endpoint, {
        method: 'POST', signal, ...(service?.recipeRepository && { redirect: 'error' as const }),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new ProviderHttpError(response.status, `${service?.name || 'Local LLM'} returned HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
      const data: any = await response.json();
      const choice = data.choices?.[0];
      if (!choice?.message) throw new Error(`${service?.name || 'Local LLM'} returned an invalid completion response.`);
      return { data, choice };
    }, signal);
    return {
      message: { role: 'assistant', content: choice.message.content ?? null, ...(choice.message.tool_calls ? { tool_calls: choice.message.tool_calls } : {}) },
      finishReason: choice.finish_reason === 'length' ? 'length' : choice.message.tool_calls?.length ? 'tool_calls' : 'stop',
      provider, model: data.model || model, usage: data.usage,
    };
  }

  private async dispatchWebView(provider: ProviderId, mode: TaskMode, request: CompletionRequest, signal: AbortSignal | undefined, requestedModel: string | undefined,
    attachments: readonly StagedAttachment[], status: ChatExecutionStatus,
    session?: { retainedKey?: string; previousBinding?: { provider: ProviderId; accountId: string; partitionKey: string; model: string; selection?: ChatModeSelection; mode: 'normal' | 'temporary' }; modeChanged?: boolean; caller?: { principal?: string } }): Promise<CompletionResult> {
    const account = AccountRegistryManager.getActiveAccount(provider);
    if (!account) throw new Error(`[CONVERSATION_LOGIN_REQUIRED] No active account is configured for ${provider}.`);
    const retainedKey = session?.retainedKey;
    const binding = session?.previousBinding;
    if (binding && (binding.provider !== provider || binding.accountId !== account.id || binding.partitionKey !== account.partitionKey)) {
      throw new Error('[CONVERSATION_BOUND] This retained conversation belongs to another provider or account.');
    }
    const key = retainedKey ? `api:${retainedKey}` : `api:fresh:${crypto.randomUUID()}`;
    const temporary = status.actualMode === 'temporary';
    const forceNew = Boolean(request.new_thread || session?.modeChanged || !binding);
    const submissionId = `api_${crypto.randomUUID()}`;
    let submissionAttempted = false;
    try {
      return await AccountQueueManager.runTask(account.id, submissionId, async () => {
        if (signal?.aborted) throw Object.assign(new Error('Request cancelled.'), { name: 'AbortError' });
        const handle = temporary
          ? await globalSessionManager.ensureTemporaryConversation({ key, providerId: provider, accountId: account.id, partitionKey: account.partitionKey, forceNew, selection: status.actualSelection, abortSignal: signal })
          : await globalSessionManager.ensureNormalConversation({ key, providerId: provider, accountId: account.id, partitionKey: account.partitionKey, forceNew, abortSignal: signal });
        const isMedia = mode === 'image' || mode === 'video' || mode === 'music';
        const generation = isMedia ? handle.adapter.recipe?.response.modes[mode]?.generation : undefined;
        const targetModel = requestedModel;
        if (generation?.models?.length && !targetModel) {
          throw new Error('[MODEL_SELECTION_FAILED] No compatible model is available for this media request.');
        }
        const mediaSettings = mode === 'image' || mode === 'video' || mode === 'music'
          ? resolveMediaSettings(handle.adapter.recipe, mode, {}, targetModel, provider,
            textContent(messagesWithoutBinaryParts(request.messages).filter(message => message.role === 'user').at(-1)?.content)) : undefined;
        const tools = request.tool_choice === 'none' ? undefined : request.tools;
        const prompt = serializeCompletionForProvider(messagesWithoutBinaryParts(request.messages), tools, Boolean(binding && !forceNew), request.tool_choice, true);
        const release = await handle.adapter.acquireDomLock();
        let result;
        try {
          await ModelScraperEngine.selectModelAndEffort(provider, targetModel, request.reasoning_effort, handle.webContents);
          globalSessionManager.recordVerifiedModelEffort(provider, targetModel, request.reasoning_effort, account.partitionKey);
          result = await handle.adapter.executePrompt(
            prompt, mode, undefined, undefined, signal, attachments, mediaSettings, targetModel,
            () => { submissionAttempted = true; },
          );
        }
        finally { release(); }
        let responseText = result.text || '';
        const expectsMedia = mode === 'image' || mode === 'video' || mode === 'music';
        if (expectsMedia && !result.media) {
          throw new Error('[MEDIA_NOT_GENERATED] The provider returned no usable media artifact.');
        }
        if (result.media) {
          const data = result.media.data;
          const mediaUrl = typeof data === 'string' && /^https?:\/\//.test(data) ? data : undefined;
          const cookies = mediaUrl
            ? await handle.webContents.session.cookies.get({ url: mediaUrl }).catch(() => [])
            : [];
          const cookieHeader = cookies.length ? cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ') : undefined;
          const saved = await globalAssetManager.saveMediaAsset(data, result.media.type, result.media.suggestedName, cookieHeader, mode);
          if (expectsMedia) await validateMediaArtifact(saved.filePath, mode);
          responseText = `Local media asset saved to: ${saved.filePath}${responseText ? `\n\n${responseText}` : ''}`;
        }
        if (!tools?.length && responseText.includes('data:')) {
          const parsed = await globalAssetManager.sanitizeAndPersistEmbeddedBase64(responseText, provider, mode);
          responseText = parsed.text;
        }
        if (!responseText.trim()) throw new Error('[WEBVIEW_SUBMISSION_UNCERTAIN] Provider returned an empty response after submission.');
        let message;
        try {
          message = tools?.length
            ? { role: 'assistant' as const, ...parseProviderToolAwareResponse(responseText, tools, request.tool_choice) }
            : { role: 'assistant' as const, content: responseText };
        } catch (error) {
          throw new Error(`[WEBVIEW_SUBMISSION_UNCERTAIN] The provider response could not be interpreted safely: ${(error as Error)?.message || 'invalid tool response'}`);
        }
        if (request.tool_choice === 'required' && !message.tool_calls?.length) throw new Error('[WEBVIEW_SUBMISSION_UNCERTAIN] The provider did not return a required tool call.');
        const requiredTool = typeof request.tool_choice === 'object' && request.tool_choice?.type === 'function'
          ? request.tool_choice.function.name : undefined;
        if (requiredTool && !message.tool_calls?.some(call => call.function.name === requiredTool)) {
          throw new Error('[WEBVIEW_SUBMISSION_UNCERTAIN] The provider did not return the requested tool call.');
        }
        if (retainedKey) this.retained.set(retainedKey, { provider, accountId: account.id, partitionKey: account.partitionKey, model: request.model, selection: status.actualSelection, mode: temporary ? 'temporary' : 'normal' });
        return { message, finishReason: message.tool_calls?.length ? 'tool_calls' as const : 'stop' as const,
          provider, model: targetModel || provider, chatExecution: status,
          ...(request.conversation_id ? { conversationId: request.conversation_id } : {}) };
      });
    } catch (error) {
      if (submissionAttempted && error instanceof Error && error.name !== 'AbortError' &&
          !error.message.includes('SUBMISSION_UNCERTAIN')) {
        error = new Error(`[WEBVIEW_SUBMISSION_UNCERTAIN] ${error.message}`, { cause: error });
      }
      if (retainedKey && (!binding || session?.modeChanged || /\[(?:WEBVIEW_SUBMISSION_UNCERTAIN|TEMPORARY_CHAT_SUBMISSION_UNCERTAIN|CONVERSATION_ENDED)/.test(String((error as Error)?.message || '')))) {
        this.retained.delete(retainedKey);
        globalSessionManager.endTemporaryConversation(key);
      }
      throw error;
    } finally {
      if (!retainedKey) globalSessionManager.endTemporaryConversation(key);
    }
  }
}
