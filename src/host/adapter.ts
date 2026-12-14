/**
 * Native DSH LlmAdapter for QwenWork 2.0.2 (.cn & .ai).
 * Dispatches strictly via `chat-modes-v2` model format to native MaaS ProtocolDrivers
 * (`anthropic/messages`, `openai/chat-completions`, `openai/responses`) with T1->T2 auth.
 */

import crypto from 'node:crypto';
import {
  EMPTY_RESPONSE_CODE,
  LlmAdapter,
  LlmError,
  ProviderRequestId,
  ReasoningEffortId,
  ToolCallId,
  attributionHeaders,
  createUserMessage,
  resolveRetryPolicy,
  type FinishReason,
  type GenerateOptions,
  type LlmImageRequestPricing,
  type LlmModelInfo,
  type LlmModelReasoningInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm';
import type { DriverFinishReason, NormalizedUsage } from '../protocol/drivers/types.js';
import {
  classifyUpstreamFailure,
  dshFailureCode,
  isQwenError,
  parseRetryAfterHeader,
  parseUpstreamErrorText,
  redactSecrets,
  type ClassifiedUpstreamFailure,
} from '../protocol/errors.js';
import { readResponseText } from '../protocol/http.js';
import type { SiteRuntime } from '../runtime/site-runtime.js';
import {
  describeModel,
  formatModelDisplayName,
  normalizeReasoningEffort,
  resolveModelBadge,
  resolveModelContextWindow,
  resolveModelReasoningOptions,
  type ModelCatalogEntry,
  type ReasoningEffort,
} from '../shared/catalog.js';
import { siteIdOfProvider, type SiteId } from '../shared/sites.js';
import { readPluginConfig } from './config.js';
import type {
  ImageAttachmentRef,
  ImageRequestTarget,
  OptionalAttachmentsService,
  OptionalFsService,
} from './dsh-services.js';
import {
  buildImageRequestTarget,
  createImageRequestPricing,
  serializeRequestMessages,
  serializeToolSchemas,
} from './image-pipeline.js';
import type { DebugTracer } from './trace.js';

const EFFORT_LABELS: Readonly<Record<ReasoningEffort, string>> = Object.freeze({
  none: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
});

function upstreamLlmError(
  failure: ClassifiedUpstreamFailure,
  upstreamRequestId: string | undefined,
): LlmError {
  return new LlmError(failure.message, dshFailureCode(failure.llmCode), {
    status: failure.status,
    ...(failure.retryAfterMs !== undefined
      ? { providerRetryAfterMs: failure.retryAfterMs }
      : {}),
    ...(upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : {}),
  });
}

interface ResolvedCallContext {
  readonly runtime: SiteRuntime;
  readonly entry: ModelCatalogEntry;
  readonly resolvedModel: LlmResolvedModelInfo;
  readonly isDisabled: boolean;
  readonly configuredMaxOutputTokens: number;
}

/** Cooldown applied to a bucket when a 429 carries no usable `Retry-After`. */
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;

/** Waits `ms`, rejecting with an AbortError if `signal` fires first. */
function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface QwenWorkAdapterOptions {
  readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  /** Raw plugin Config. Pacing is re-read per request so `.volatile()` edits apply without restart. */
  readonly rawConfig?: unknown;
  readonly getAttachments?: () => OptionalAttachmentsService | undefined;
  readonly getFs?: () => OptionalFsService | undefined;
  readonly tracer?: DebugTracer;
}

interface PacingBucketState {
  lastStartAt: number;
  blockedUntil: number;
}

export class QwenWorkLlmAdapter extends LlmAdapter {
  private readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  private readonly rawConfig: unknown;
  private readonly getAttachments?: () => OptionalAttachmentsService | undefined;
  private readonly getFs?: () => OptionalFsService | undefined;
  private readonly tracer?: DebugTracer;
  private readonly retryPolicy: ResolvedRetryPolicy;
  private readonly pacingState = new Map<string, PacingBucketState>();

  constructor(options: QwenWorkAdapterOptions) {
    super();
    this.runtimes = options.runtimes;
    this.rawConfig = options.rawConfig;
    this.getAttachments = options.getAttachments;
    this.getFs = options.getFs;
    this.tracer = options.tracer;
    // The core snapshots providerRetryPolicy() when the adapter is registered, so the retry
    // ceiling is captured here; pacing settings are read live because they are `.volatile()`.
    const retry = readPluginConfig(options.rawConfig).retry;
    this.retryPolicy = resolveRetryPolicy(
      {
        mode: 'normal',
        maxRetries: 5,
        backoff: { initialDelayMs: 500, maxDelayMs: retry.maxDelayMs, jitterRatio: 0.1 },
      },
      'dsh-qwenwork-connect retryPolicy',
    );
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const runtime = this.runtimeForProvider(provider);
    return {
      id: provider,
      name: runtime.site.label,
    };
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return this.retryPolicy;
  }

  /** Upstream rate limits are counted per target bucket, so every bucket paces on its own clock. */
  private pacingBucket(model: string): string {
    const aliases = readPluginConfig(this.rawConfig).pacing.targetAliases;
    return aliases[model] ?? model ?? 'default';
  }

  private pacingStateFor(siteId: SiteId, model: string): PacingBucketState {
    const key = `${siteId}::${this.pacingBucket(model)}`;
    const state = this.pacingState.get(key);
    if (state !== undefined) return state;
    const created: PacingBucketState = { lastStartAt: 0, blockedUntil: 0 };
    this.pacingState.set(key, created);
    return created;
  }

  private pacingIntervalMs(model: string): number {
    const pacing = readPluginConfig(this.rawConfig).pacing;
    const perTarget = pacing.targetIntervalsMs;
    const bucket = this.pacingBucket(model);
    const override =
      typeof perTarget[bucket] === 'number'
        ? perTarget[bucket]
        : typeof perTarget[model] === 'number'
          ? perTarget[model]
          : undefined;
    return override ?? pacing.minIntervalMs;
  }

  /**
   * Sleeps until the bucket's previous request is one interval away and any 429 cooldown has
   * expired. Buckets that never hit a limit are spaced by their own interval only, so a busy
   * model cannot delay another model on the same site.
   */
  private async paceRequest(
    siteId: SiteId,
    model: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const pacing = readPluginConfig(this.rawConfig).pacing;
    if (!pacing.enabled) return;
    const state = this.pacingStateFor(siteId, model);
    const intervalMs = this.pacingIntervalMs(model);
    for (;;) {
      signal?.throwIfAborted();
      const now = Date.now();
      const nextAllowedAt = Math.max(state.lastStartAt + intervalMs, state.blockedUntil);
      if (now >= nextAllowedAt) {
        state.lastStartAt = now;
        return;
      }
      // Re-check in short slices so a config edit to the interval or cooldown takes effect.
      await abortableSleep(Math.min(nextAllowedAt - now, 1000), signal);
    }
  }

  /** A rate-limited response blocks only its own bucket, for `Retry-After` plus the buffer. */
  private noteRateLimit(
    siteId: SiteId,
    failure: ClassifiedUpstreamFailure,
    model: string,
  ): void {
    if (failure.llmCode !== 'RATE_LIMIT') return;
    const pacing = readPluginConfig(this.rawConfig).pacing;
    const state = this.pacingStateFor(siteId, model);
    const retryAfterMs =
      typeof failure.retryAfterMs === 'number' && failure.retryAfterMs > 0
        ? failure.retryAfterMs
        : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    state.blockedUntil = Math.max(
      state.blockedUntil,
      Date.now() + retryAfterMs + pacing.cooldownBufferMs,
    );
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const runtime = this.runtimeForProvider(provider);
    if (!(await runtime.hasCredential())) {
      return [];
    }
    if (!runtime.hasCatalogLoaded()) {
      await runtime.refreshCatalog(false);
    }
    return runtime.visibleModels().map((entry) => {
      const badge = resolveModelBadge(entry);
      return {
        provider,
        id: entry.id,
        name: formatModelDisplayName(entry),
        description: describeModel(entry),
        inputModalities: entry.supportsImages ? ['text', 'image'] : ['text'],
        ...(badge !== undefined ? { badge } : {}),
      };
    });
  }

  override async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const ctx = await this.resolveCallContext(provider, model);
    return ctx.resolvedModel;
  }

  override imageRequestPricing(
    provider: string,
    model: string,
  ): LlmImageRequestPricing | undefined {
    const siteId = siteIdOfProvider(provider);
    const runtime = siteId !== undefined ? this.runtimes.get(siteId) : undefined;
    if (runtime === undefined) return undefined;
    const entry = runtime.findModel(model);
    if (entry === undefined) return undefined;
    return createImageRequestPricing({
      isVl: entry.supportsImages,
      budget: runtime.config().images,
      attachments: this.getAttachments?.(),
      fsService: this.getFs?.(),
    });
  }

  override imageRequestTarget(
    provider: string,
    _model: string,
    image: ImageAttachmentRef,
  ): ImageRequestTarget {
    const runtime = this.runtimeForProvider(provider);
    return buildImageRequestTarget(image, runtime.config().images);
  }

  override async prepareCall(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    const ctx = await this.resolveCallContext(provider, model);
    return {
      model: ctx.resolvedModel,
      stream: (options) => this.streamWithContext(options, ctx),
    };
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamDirect(options);
  }

  private async *streamDirect(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const ctx = await this.resolveCallContext(options.provider, options.model);
    yield* this.streamWithContext(options, ctx);
  }

  private runtimeForProvider(provider: string): SiteRuntime {
    const siteId = siteIdOfProvider(provider);
    const runtime = siteId !== undefined ? this.runtimes.get(siteId) : undefined;
    if (runtime === undefined) {
      throw new LlmError(`Provider "${provider}" is not owned by dsh-qwenwork-connect`, 'NO_ADAPTER');
    }
    return runtime;
  }

  private async resolveCallContext(
    provider: string,
    requestedModel: string,
  ): Promise<ResolvedCallContext> {
    const runtime = this.runtimeForProvider(provider);
    if (!runtime.hasCatalogLoaded()) {
      await runtime.refreshCatalog(false);
    }

    const entry = runtime.findModel(requestedModel);
    if (entry === undefined) {
      const authed = await runtime.hasCredential();
      if (!authed) {
        throw new LlmError(
          `尚未登录 ${runtime.site.label}，无法加载 chat-modes-v2 模型目录。`,
          'MISSING_CREDENTIAL',
        );
      }
      throw new LlmError(
        `模型 "${requestedModel}" 不在 ${runtime.site.label} 的 chat-modes-v2 目录中。`,
        'INVALID_REQUEST',
      );
    }

    const cfg = runtime.config();
    const isDisabled = runtime.disabledModels().includes(entry.id);
    const configuredMaxOutputTokens = cfg.generation.maxOutputTokens;
    const defaultMaxTokens =
      configuredMaxOutputTokens > 0 ? configuredMaxOutputTokens : entry.maxTokens;

    const reasoningOptions = resolveModelReasoningOptions(entry);
    const reasoning: LlmModelReasoningInfo | undefined =
      reasoningOptions !== undefined
        ? {
            efforts: reasoningOptions.efforts.map((level) => ({
              id: ReasoningEffortId(level),
              name: EFFORT_LABELS[level],
            })),
            defaultEffort: ReasoningEffortId(reasoningOptions.defaultEffort),
          }
        : undefined;

    const effectiveContextWindow = resolveModelContextWindow(entry, cfg.generation.contextWindowTier);

    const resolvedModel: LlmResolvedModelInfo = {
      provider,
      id: requestedModel,
      name: formatModelDisplayName(entry),
      description: describeModel(entry, effectiveContextWindow),
      inputModalities: entry.supportsImages ? ['text', 'image'] : ['text'],
      context: { contextWindow: effectiveContextWindow },
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(defaultMaxTokens !== undefined && defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
    };

    return {
      runtime,
      entry,
      resolvedModel,
      isDisabled,
      configuredMaxOutputTokens,
    };
  }

  private async *streamWithContext(
    options: GenerateOptions,
    ctx: ResolvedCallContext,
  ): AsyncIterable<StreamChunk> {
    const startedAt = Date.now();
    const { runtime, entry, isDisabled, configuredMaxOutputTokens } = ctx;

    if (isDisabled) {
      throw new LlmError(
        `模型 ${entry.id} 已被停用，请在「插件 → 千问办公」卡片中重新启用，或改选其它模型。`,
        'INVALID_REQUEST',
      );
    }

    options.signal?.throwIfAborted();

    const cfg = runtime.config();
    const messages = await serializeRequestMessages({
      options,
      isVl: entry.supportsImages,
      budget: cfg.images,
      attachments: this.getAttachments?.(),
      fsService: this.getFs?.(),
    });
    if (!messages.some((m) => m.role === 'user')) {
      throw new LlmError('messages must contain at least one user message', 'INVALID_REQUEST');
    }

    const tools = serializeToolSchemas(options.tools);
    const sessionId =
      options.sessionId !== undefined && String(options.sessionId) !== ''
        ? String(options.sessionId)
        : crypto.randomUUID();

    const maxOutputTokens =
      typeof options.maxTokens === 'number' && options.maxTokens > 0
        ? Math.floor(options.maxTokens)
        : configuredMaxOutputTokens > 0
          ? configuredMaxOutputTokens
          : entry.maxTokens;

    const reasoningOptions = resolveModelReasoningOptions(entry);
    const requestedEffort = normalizeReasoningEffort(
      options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort),
    );
    const reasoningEffort =
      requestedEffort ?? reasoningOptions?.defaultEffort;

    this.tracer?.record('request-start', {
      siteId: runtime.siteId,
      model: entry.id,
      protocol: entry.format,
      sessionId,
      reasoningEffort: reasoningEffort ?? null,
      messageCount: messages.length,
      toolCount: tools.length,
    });

    let firstContentAt: number | null = null;
    let outputChars = 0;
    let thinkingChars = 0;
    let upstreamRequestId: string | undefined;

    const titleSubtask =
      options.purpose === 'session-title' ? runtime.subtaskRoute('title_generation') : undefined;
    const effectiveProtocol = titleSubtask?.format ?? entry.format;
    const effectiveModel = titleSubtask?.key ?? entry.id;
    const effectiveIsReasoning = titleSubtask !== undefined ? false : entry.isReasoning;
    const effectiveModelParams =
      titleSubtask !== undefined
        ? titleSubtask.requestOverrides
        : entry.modelParams;

    await this.paceRequest(runtime.siteId, effectiveModel, options.signal);

    try {
      const { response, requestId, events } = await runtime.openModelStream({
        protocol: effectiveProtocol,
        input: {
          model: effectiveModel,
          messages,
          tools,
          isReasoning: effectiveIsReasoning,
          ...(effectiveIsReasoning && reasoningEffort !== undefined ? { reasoningEffort } : {}),
          sessionId,
          ...(entry.statelessReasoningSummary === true && titleSubtask === undefined
            ? { statelessReasoningSummary: true }
            : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(options.stop !== undefined ? { stop: options.stop } : {}),
          ...(effectiveModelParams !== undefined ? { modelParams: effectiveModelParams } : {}),
        },
        sessionId,
        taskType: options.purpose,
        signal: options.signal,
        headerTimeoutMs: cfg.timeouts.headerMs,
        firstContentTimeoutMs: cfg.timeouts.firstContentMs,
        idleTimeoutMs: cfg.timeouts.idleMs,
        extraHeaders: attributionHeaders(),
        onHeaders: (info) => {
          this.tracer?.record('upstream-headers', {
            siteId: runtime.siteId,
            model: effectiveModel,
            protocol: effectiveProtocol,
            maasBaseUrl: info.maasBaseUrl,
            path: info.path,
            status: info.status,
            requestId: info.requestId ?? null,
            ms: Date.now() - startedAt,
          });
        },
      });
      upstreamRequestId = requestId;

      if (!response.ok) {
        const text = await readResponseText(response, {
          timeoutMs: cfg.timeouts.headerMs,
          signal: options.signal,
          maxBytes: 64 * 1024,
        }).catch(() => '');
        const parsed = parseUpstreamErrorText(text);
        const retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'));
        const failure = classifyUpstreamFailure({
          status: response.status,
          ...parsed,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
        this.noteRateLimit(runtime.siteId, failure, effectiveModel);
        throw upstreamLlmError(failure, upstreamRequestId);
      }

      let nextBlockIndex = 0;
      let reasoningBlock: { index: number; text: string } | null = null;
      let textBlock: { index: number; text: string } | null = null;
      const toolBlocks = new Map<
        number,
        { blockIndex: number; id: string; name: string; args: string }
      >();

      let latestUsage: NormalizedUsage | null = null;
      let finishReason: DriverFinishReason | null = null;
      let replayState: unknown = undefined;

      const closeReasoning = function* (): Generator<StreamChunk> {
        if (reasoningBlock === null) return;
        const done = reasoningBlock;
        reasoningBlock = null;
        yield {
          type: 'block-end',
          index: done.index,
          block: { type: 'reasoning', text: done.text },
        };
      };

      const closeText = function* (): Generator<StreamChunk> {
        if (textBlock === null) return;
        const done = textBlock;
        textBlock = null;
        yield {
          type: 'block-end',
          index: done.index,
          block: { type: 'text', text: done.text },
        };
      };

      for await (const event of events) {
        if (event.kind === 'error') {
          const afterOutput = outputChars > 0 || thinkingChars > 0 || toolBlocks.size > 0;
          const failure = classifyUpstreamFailure(event.error, { afterOutput });
          this.noteRateLimit(runtime.siteId, failure, effectiveModel);
          throw upstreamLlmError(failure, upstreamRequestId);
        }

        if (event.kind === 'usage') {
          latestUsage = event.usage;
          continue;
        }

        if (event.kind === 'finish') {
          finishReason = event.reason;
          if (event.replayState !== undefined) {
            replayState = event.replayState;
          }
          continue;
        }

        if (event.kind === 'reasoning-delta') {
          yield* closeText();
          if (reasoningBlock === null) {
            reasoningBlock = { index: nextBlockIndex++, text: '' };
            yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' };
          }
          reasoningBlock.text += event.text;
          thinkingChars += event.text.length;
          yield { type: 'reasoning-delta', index: reasoningBlock.index, text: event.text };
          continue;
        }

        if (event.kind === 'text-delta') {
          yield* closeReasoning();
          if (textBlock === null) {
            textBlock = { index: nextBlockIndex++, text: '' };
            yield { type: 'block-start', index: textBlock.index, blockType: 'text' };
          }
          if (firstContentAt === null) {
            firstContentAt = Date.now();
            this.tracer?.record('first-content', {
              siteId: runtime.siteId,
              model: entry.id,
              ms: firstContentAt - startedAt,
            });
          }
          textBlock.text += event.text;
          outputChars += event.text.length;
          yield { type: 'text-delta', index: textBlock.index, text: event.text };
          continue;
        }

        if (event.kind === 'tool-call-delta') {
          yield* closeReasoning();
          yield* closeText();
          let slot = toolBlocks.get(event.slotIndex);
          if (slot === undefined) {
            const id = event.id ?? `call_${event.slotIndex}_${Date.now().toString(36)}`;
            const name = event.name ?? '';
            slot = { blockIndex: nextBlockIndex++, id, name, args: '' };
            toolBlocks.set(event.slotIndex, slot);
            yield { type: 'block-start', index: slot.blockIndex, blockType: 'tool-call' };
          } else {
            if (event.id !== undefined && slot.id === '') slot.id = event.id;
            if (event.name !== undefined) slot.name += event.name;
          }
          slot.args += event.argumentsDelta;
          yield {
            type: 'tool-call-delta',
            index: slot.blockIndex,
            id: ToolCallId(slot.id),
            ...(event.name !== undefined ? { name: event.name } : {}),
            argumentsDelta: event.argumentsDelta,
          };
        }
      }

      yield* closeReasoning();
      yield* closeText();
      for (const slot of toolBlocks.values()) {
        yield {
          type: 'block-end',
          index: slot.blockIndex,
          block: {
            type: 'tool-call',
            id: ToolCallId(slot.id),
            name: slot.name,
            arguments: slot.args === '' ? '{}' : slot.args,
          },
        };
      }

      const hasOutput = outputChars > 0 || toolBlocks.size > 0;
      if (finishReason === null && !hasOutput) {
        throw new LlmError(
          `Upstream stream ended without finish or content (thinking ${thinkingChars} chars)`,
          'STREAM_CLOSED',
          upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : undefined,
        );
      }
      if (!hasOutput && thinkingChars === 0) {
        throw new LlmError(
          'QwenWork returned an empty response',
          EMPTY_RESPONSE_CODE,
          upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : undefined,
        );
      }

      if (latestUsage !== null) {
        const usage: TokenUsage = {
          inputTokens: latestUsage.inputTokens,
          outputTokens: latestUsage.outputTokens,
          totalTokens: latestUsage.totalTokens,
          ...(latestUsage.cacheReadTokens !== undefined
            ? { cacheReadTokens: latestUsage.cacheReadTokens }
            : {}),
          ...(latestUsage.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: latestUsage.cacheWriteTokens }
            : {}),
          ...(latestUsage.reasoningTokens !== undefined
            ? { reasoningTokens: latestUsage.reasoningTokens }
            : {}),
        };
        yield { type: 'usage', usage };
      }

      const finalReason: FinishReason =
        finishReason === 'tool-calls' || (toolBlocks.size > 0 && finishReason === 'stop')
          ? { kind: 'tool-calls' }
          : finishReason === 'max-tokens' || finishReason === null
            ? { kind: 'max-tokens' }
            : { kind: 'stop' };
      yield {
        type: 'finish',
        reason: finalReason,
        ...(replayState !== undefined ? { replayState: { response: replayState } } : {}),
      };

      if (firstContentAt !== null && outputChars > 0) {
        const endedAt = Date.now();
        const genMs = endedAt - firstContentAt;
        runtime.recordPerf(entry.id, {
          ttftMs: firstContentAt - startedAt,
          charsPerSec: genMs > 0 ? (outputChars / genMs) * 1000 : 0,
          totalMs: endedAt - startedAt,
          outputChars,
        });
      }

      this.tracer?.record('stream-end', {
        siteId: runtime.siteId,
        model: entry.id,
        protocol: entry.format,
        finish: finalReason.kind,
        outputChars,
        thinkingChars,
        toolCalls: toolBlocks.size,
        ms: Date.now() - startedAt,
      });
    } catch (error) {
      this.tracer?.record('stream-error', {
        siteId: runtime.siteId,
        model: entry.id,
        protocol: entry.format,
        error: redactSecrets(error),
        ms: Date.now() - startedAt,
      });

      if (error instanceof LlmError) throw error;
      if (options.signal?.aborted) {
        throw new LlmError('QwenWork request aborted', 'ABORTED', { cause: error });
      }
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new LlmError(error.message || 'QwenWork request timed out', 'TIMEOUT', {
          cause: error,
        });
      }
      if (isQwenError(error)) {
        if (error.code === 'CREDENTIALS_MISSING') {
          throw new LlmError(error.message, 'MISSING_CREDENTIAL', { cause: error });
        }
        if (
          error.code === 'API_UNAUTHORIZED' ||
          error.code === 'REFRESH_REJECTED' ||
          error.code === 'TOKEN_EXPIRED_NO_REFRESH'
        ) {
          throw new LlmError(error.message, 'AUTH', { cause: error });
        }
        if (error.code === 'TLS_CERTIFICATE') {
          throw new LlmError(`${error.message} ${error.recovery}`, 'TRANSPORT', { cause: error });
        }
        if (error.code === 'SSE_OVERFLOW') {
          throw new LlmError(`${error.message} ${error.recovery}`, 'INVALID_RESPONSE', {
            cause: error,
            ...(upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : {}),
          });
        }
      }
      throw new LlmError(`QwenWork transport failed: ${redactSecrets(error)}`, 'TRANSPORT', {
        cause: error,
        ...(upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : {}),
      });
    }
  }
}

export { createUserMessage };
