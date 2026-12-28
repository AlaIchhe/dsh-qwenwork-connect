/**
 * Native DSH LlmAdapter for QwenWork (.cn & .ai).
 * Dispatches strictly via `chat-modes-v2` model format to native MaaS ProtocolDrivers
 * (`anthropic/messages`, `openai/chat-completions`, `openai/responses`, `gemini`) with T1->T2 auth.
 */

import crypto from 'node:crypto';
import type {
  AttachmentStore,
  ImageAttachmentRef,
  ImageRequestTarget,
} from '@deepseek-ai/dsh-attachment';
import type { FileSystem } from '@deepseek-ai/dsh-fs';
import {
  attributionHeaders,
  type GenerateOptions,
  LlmAdapter,
  LlmError,
  type LlmImageRequestPricing,
  type LlmModelInfo,
  type LlmModelReasoningInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  ReasoningEffortId,
  type ResolvedRetryPolicy,
  resolveRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm';
import {
  classifyUpstreamFailure,
  isQwenError,
  parseRetryAfterHeader,
  parseUpstreamErrorText,
  redactSecrets,
} from '../protocol/errors.js';
import { readResponseText } from '../protocol/http.js';
import {
  deterministicTurnRequestId,
  deterministicWindowRequestId,
} from '../protocol/maas/session-broker.js';
import { DEFAULT_RETRY_MAX_DELAY_MS } from '../runtime/config.js';
import {
  createAccountSchedulingPolicy,
  resolveModelMinIntervalMs,
  resolveModelPacingTarget,
} from '../runtime/scheduling/policies.js';
import { RequestScheduler } from '../runtime/scheduling/request-scheduler.js';
import type { AccountRuntime, SiteRuntime } from '../runtime/site-runtime.js';
import {
  describeModel,
  formatModelDisplayName,
  type ModelCatalogEntry,
  normalizeReasoningEffort,
  type ReasoningEffort,
  resolveModelBadge,
  resolveModelContextWindow,
  resolveModelReasoningOptions,
  type SubtaskRouteEntry,
} from '../shared/catalog.js';
import { type SiteId, siteIdOfProvider } from '../shared/sites.js';
import {
  buildImageRequestTarget,
  createImageRequestPricing,
  serializeRequestMessages,
  serializeToolSchemas,
} from './image-pipeline.js';
import {
  assembleStream,
  toLlmIdentity,
  type UpstreamIdentity,
  upstreamLlmError,
} from './stream-assembly.js';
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

interface ResolvedCallContext {
  readonly runtime: SiteRuntime;
  readonly account?: AccountRuntime;
  readonly entry: ModelCatalogEntry;
  readonly titleRoute?: SubtaskRouteEntry;
  readonly resolvedModel: LlmResolvedModelInfo;
  readonly defaultEffort?: ReasoningEffort;
}

function missingCredential(runtime: SiteRuntime): LlmError {
  return new LlmError(
    `尚未登录 ${runtime.site.label}，无法加载 chat-modes-v2 模型目录。`,
    'MISSING_CREDENTIAL',
  );
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new LlmError('QwenWork request aborted', 'ABORTED', { cause: signal.reason });
  }
}

function modelInfo(
  provider: string,
  entry: ModelCatalogEntry,
  contextWindow: number,
): LlmModelInfo {
  const badge = resolveModelBadge(entry);
  return {
    provider,
    id: entry.id,
    name: formatModelDisplayName(entry),
    description: describeModel(entry, contextWindow),
    inputModalities: entry.supportsImages ? ['text', 'image'] : ['text'],
    ...(badge !== undefined ? { badge } : {}),
  };
}

export interface QwenWorkAdapterOptions {
  readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  readonly getAttachments?: () => AttachmentStore | undefined;
  readonly getFs?: () => FileSystem | undefined;
  readonly tracer?: DebugTracer;
  /**
   * Notify the host that this DSH session uses a QwenWork site and return the
   * billing identity: the session itself, or its subagent billing group.
   */
  readonly onSessionUsed?: (
    siteId: SiteId,
    sessionId: string,
    purpose?: string,
    accountId?: string,
    signal?: AbortSignal,
  ) => Promise<string>;
  readonly getActiveTurn?: (sessionId: string) => Promise<number | undefined>;
}

export class QwenWorkLlmAdapter extends LlmAdapter {
  private readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  private readonly getAttachments?: () => AttachmentStore | undefined;
  private readonly getFs?: () => FileSystem | undefined;
  private readonly tracer?: DebugTracer;
  private readonly onSessionUsed: QwenWorkAdapterOptions['onSessionUsed'];
  private readonly getActiveTurn: QwenWorkAdapterOptions['getActiveTurn'];
  private readonly fallbackSchedulers = new Map<string, RequestScheduler>();
  private cachedRetryPolicy?: { readonly maxDelayMs: number; readonly policy: ResolvedRetryPolicy };

  constructor(options: QwenWorkAdapterOptions) {
    super();
    this.runtimes = options.runtimes;
    this.getAttachments = options.getAttachments;
    this.getFs = options.getFs;
    this.tracer = options.tracer;
    this.onSessionUsed = options.onSessionUsed;
    this.getActiveTurn = options.getActiveTurn;
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const runtime = this.runtimeForProvider(provider);
    return {
      id: provider,
      name: runtime.site.label,
    };
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy {
    const siteId = siteIdOfProvider(provider);
    const runtime = siteId !== undefined ? this.runtimes.get(siteId) : undefined;
    const maxDelayMs = runtime?.config().retry.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
    if (this.cachedRetryPolicy?.maxDelayMs === maxDelayMs) {
      return this.cachedRetryPolicy.policy;
    }
    const policy = resolveRetryPolicy(
      {
        mode: 'normal',
        maxRetries: 5,
        backoff: {
          initialDelayMs: 500,
          maxDelayMs,
          jitterRatio: 0.1,
        },
      },
      'dsh-qwenwork-connect retryPolicy',
    );
    this.cachedRetryPolicy = { maxDelayMs, policy };
    return policy;
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const runtime = this.runtimeForProvider(provider);
    if (!(await runtime.hasCredential())) {
      return [];
    }
    if (!runtime.hasCatalogLoaded()) {
      await runtime.refreshCatalog(false);
    }
    const tier = runtime.config().generation.contextWindowTier;
    return runtime
      .visibleModels()
      .map((entry) => modelInfo(provider, entry, resolveModelContextWindow(entry, tier)));
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const ctx = await this.resolveCallContext(provider, model, signal);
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
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    const ctx = await this.resolveCallContext(provider, model, signal);
    return {
      model: ctx.resolvedModel,
      stream: (options) => this.streamWithContext(options, ctx),
    };
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamDirect(options);
  }

  private async *streamDirect(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const ctx = await this.resolveCallContext(options.provider, options.model, options.signal);
    yield* this.streamWithContext(options, ctx);
  }

  private fallbackScheduler(scope: string, runtime: SiteRuntime): RequestScheduler {
    let scheduler = this.fallbackSchedulers.get(scope);
    if (scheduler === undefined) {
      scheduler = new RequestScheduler(createAccountSchedulingPolicy(() => runtime.config()));
      this.fallbackSchedulers.set(scope, scheduler);
    }
    return scheduler;
  }

  private runtimeForProvider(provider: string): SiteRuntime {
    const siteId = siteIdOfProvider(provider);
    const runtime = siteId !== undefined ? this.runtimes.get(siteId) : undefined;
    if (runtime === undefined) {
      throw new LlmError(
        `Provider "${provider}" is not owned by dsh-qwenwork-connect`,
        'NO_ADAPTER',
      );
    }
    return runtime;
  }

  private async resolveCallContext(
    provider: string,
    requestedModel: string,
    signal?: AbortSignal,
  ): Promise<ResolvedCallContext> {
    checkAbort(signal);
    const runtime = this.runtimeForProvider(provider);
    // Bind once, before resolving the model. Prepared calls reuse this context on every retry.
    let account: AccountRuntime | undefined;
    if (typeof runtime.captureActiveAccount === 'function') {
      account = await runtime.captureActiveAccount();
      checkAbort(signal);
      if (!account) throw missingCredential(runtime);
    }
    const source = account ?? runtime;
    if (!source.hasCatalogLoaded()) {
      await source.refreshCatalog(false);
      checkAbort(signal);
    }

    const catalog = account?.catalogMetadata();
    const entry = account
      ? catalog?.models.find((model) => model.id === requestedModel)
      : runtime.findModel(requestedModel);
    if (entry === undefined) {
      const authed = await source.hasCredential();
      checkAbort(signal);
      if (!authed) throw missingCredential(runtime);
      throw new LlmError(
        `模型 "${requestedModel}" 不在 ${runtime.site.label} 的 chat-modes-v2 目录中。`,
        'INVALID_REQUEST',
      );
    }

    const cfg = runtime.config();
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

    const effectiveContextWindow = resolveModelContextWindow(
      entry,
      cfg.generation.contextWindowTier,
    );

    const resolvedModel: LlmResolvedModelInfo = {
      ...modelInfo(provider, entry, effectiveContextWindow),
      id: requestedModel,
      context: { contextWindow: effectiveContextWindow },
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(defaultMaxTokens !== undefined && defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
    };

    return {
      runtime,
      account,
      entry,
      titleRoute: account
        ? catalog?.subtaskRouting.title_generation
        : runtime.subtaskRoute?.('title_generation'),
      resolvedModel,
      defaultEffort: reasoningOptions?.defaultEffort,
    };
  }

  private async *streamWithContext(
    options: GenerateOptions,
    ctx: ResolvedCallContext,
  ): AsyncIterable<StreamChunk> {
    let startedAt = Date.now();
    const { runtime, account, entry } = ctx;

    checkAbort(options.signal);

    const cfg = runtime.config();
    const messages = await serializeRequestMessages({
      options,
      isVl: entry.supportsImages,
      budget: cfg.images,
      attachments: this.getAttachments?.(),
      fsService: this.getFs?.(),
    });
    checkAbort(options.signal);
    if (!messages.some((m) => m.role === 'user')) {
      throw new LlmError('messages must contain at least one user message', 'INVALID_REQUEST');
    }

    const tools = serializeToolSchemas(options.tools);
    const sessionId =
      options.sessionId !== undefined && String(options.sessionId) !== ''
        ? String(options.sessionId)
        : crypto.randomUUID();
    const hasExplicitSession = options.sessionId !== undefined && String(options.sessionId) !== '';
    const { mergeMode, mergeWindowMs } = cfg.billing;
    const mergeable = hasExplicitSession && options.purpose !== 'session-title';
    const turn =
      mergeable && mergeMode === 'turn' ? await this.getActiveTurn?.(sessionId) : undefined;

    const maxOutputTokens =
      typeof options.maxTokens === 'number' && options.maxTokens > 0
        ? Math.floor(options.maxTokens)
        : ctx.resolvedModel.defaultMaxTokens;

    const requestedEffort = normalizeReasoningEffort(
      options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort),
    );
    const reasoningEffort = requestedEffort ?? ctx.defaultEffort;

    let firstContentAt: number | null = null;
    let upstreamIdentity: UpstreamIdentity = {};

    const titleSubtask = options.purpose === 'session-title' ? ctx.titleRoute : undefined;
    const effectiveProtocol = titleSubtask?.format ?? entry.format;
    const effectiveModel = titleSubtask?.key ?? entry.id;
    const effectiveIsReasoning = titleSubtask !== undefined ? false : entry.isReasoning;
    const effectiveModelParams =
      titleSubtask !== undefined ? titleSubtask.requestOverrides : entry.modelParams;
    checkAbort(options.signal);
    const activeAccountId = account?.accountId;
    const pacingScope =
      typeof runtime.pacingScopeKey === 'function'
        ? runtime.pacingScopeKey(activeAccountId)
        : runtime.siteId;

    const traceTarget = {
      siteId: runtime.siteId,
      ...(activeAccountId !== undefined ? { accountId: activeAccountId } : {}),
      model: effectiveModel,
      protocol: effectiveProtocol,
    };
    this.tracer?.record('request-start', {
      ...traceTarget,
      sessionId,
      reasoningEffort: effectiveIsReasoning ? (reasoningEffort ?? null) : null,
      messageCount: messages.length,
      toolCount: tools.length,
    });

    const scheduler = account?.scheduler ?? this.fallbackScheduler(pacingScope, runtime);

    try {
      const pacingTarget = resolveModelPacingTarget(effectiveModel, runtime.config().pacing);
      const permit = await scheduler.acquire(pacingTarget.bucket, {
        signal: options.signal,
        minIntervalMs: () => {
          const livePacing = runtime.config().pacing;
          const liveTarget = resolveModelPacingTarget(effectiveModel, livePacing);
          return resolveModelMinIntervalMs(liveTarget.modelKey, liveTarget.bucketKey, livePacing);
        },
      });
      permit.release();
      checkAbort(options.signal);
      if (account?.isDisposed) throw missingCredential(runtime);
      const billingSessionId = hasExplicitSession
        ? ((await this.onSessionUsed?.(
            runtime.siteId,
            sessionId,
            options.purpose,
            activeAccountId,
            options.signal,
          )) ?? sessionId)
        : sessionId;
      checkAbort(options.signal);
      if (account?.isDisposed) throw missingCredential(runtime);
      // Turn numbers are local to the executing session. Two delegated tasks can
      // share a billing row without their independent first turns colliding.
      const mergeRequestId =
        turn !== undefined
          ? deterministicTurnRequestId(runtime.siteId, billingSessionId, sessionId, turn)
          : mergeable && mergeMode === 'window' && mergeWindowMs > 0
            ? deterministicWindowRequestId(
                runtime.siteId,
                billingSessionId,
                mergeWindowMs,
                Math.floor(Date.now() / mergeWindowMs),
              )
            : undefined;
      startedAt = Date.now();
      const streamOptions = {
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
          ...(entry.responsesReasoningText === true && titleSubtask === undefined
            ? { responsesReasoningText: true }
            : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(options.stop !== undefined ? { stop: options.stop } : {}),
          ...(effectiveModelParams !== undefined ? { modelParams: effectiveModelParams } : {}),
        },
        // QwenWork attributes charges by the MaaS session; input.sessionId
        // keeps the real DSH session ID for the model prompt cache.
        sessionId: billingSessionId,
        ...(mergeRequestId !== undefined ? { requestId: mergeRequestId } : {}),
        taskType: options.purpose,
        signal: options.signal,
        headerTimeoutMs: cfg.timeouts.headerMs,
        firstContentTimeoutMs: cfg.timeouts.firstContentMs,
        idleTimeoutMs: cfg.timeouts.idleMs,
        extraHeaders: attributionHeaders(),
        onHeaders: (info: {
          readonly status: number;
          readonly requestId?: string;
          readonly traceId?: string;
          readonly contentType: string | null;
          readonly maasBaseUrl: string;
          readonly path: string;
        }) => {
          upstreamIdentity = {
            ...(info.requestId !== undefined ? { requestId: info.requestId } : {}),
            ...(info.traceId !== undefined ? { traceId: info.traceId } : {}),
          };
          this.tracer?.record('upstream-headers', {
            ...traceTarget,
            maasBaseUrl: info.maasBaseUrl,
            path: info.path,
            status: info.status,
            requestId: info.requestId ?? null,
            traceId: info.traceId ?? null,
            ms: Date.now() - startedAt,
          });
        },
      };
      const { response, requestId, traceId, events } = await (account ?? runtime).openModelStream(
        streamOptions,
      );
      upstreamIdentity = {
        ...(requestId !== undefined ? { requestId } : {}),
        ...(traceId !== undefined ? { traceId } : {}),
      };

      if (!response.ok) {
        const text = await readResponseText(response, {
          timeoutMs: cfg.timeouts.headerMs,
          signal: options.signal,
          maxBytes: 64 * 1024,
        }).catch(() => '');
        const parsed = parseUpstreamErrorText(text);
        const retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'));
        const failure = classifyUpstreamFailure({
          ...parsed,
          status: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
        throw upstreamLlmError(failure, upstreamIdentity);
      }

      const { outputChars, thinkingChars, toolCalls, finish } = yield* assembleStream(
        events,
        upstreamIdentity,
        () => {
          firstContentAt = Date.now();
          this.tracer?.record('first-content', {
            ...traceTarget,
            ms: firstContentAt - startedAt,
          });
        },
      );

      checkAbort(options.signal);
      if (firstContentAt !== null && outputChars > 0) {
        const endedAt = Date.now();
        const genMs = endedAt - firstContentAt;
        const sample = {
          ttftMs: firstContentAt - startedAt,
          charsPerSec: genMs > 0 ? (outputChars / genMs) * 1000 : 0,
          totalMs: endedAt - startedAt,
          outputChars,
        };
        (account ?? runtime).recordPerf(effectiveModel, sample);
      }

      this.tracer?.record('stream-end', {
        ...traceTarget,
        finish: finish.reason.kind,
        outputChars,
        thinkingChars,
        toolCalls,
        ms: Date.now() - startedAt,
      });
      yield finish;
    } catch (error) {
      if (error instanceof LlmError && error.code === 'RATE_LIMIT') {
        const livePacing = runtime.config().pacing;
        const liveTarget = resolveModelPacingTarget(effectiveModel, livePacing);
        scheduler.recordRateLimit(
          liveTarget.bucket,
          error.failure?.providerRetryAfterMs,
          resolveModelMinIntervalMs(liveTarget.modelKey, liveTarget.bucketKey, livePacing),
        );
      }
      this.tracer?.record('stream-error', {
        ...traceTarget,
        error: redactSecrets(error),
        ms: Date.now() - startedAt,
      });

      const identity = toLlmIdentity(upstreamIdentity);
      if (options.signal?.aborted) {
        throw new LlmError('QwenWork request aborted', 'ABORTED', { cause: error, ...identity });
      }
      if (account?.isDisposed) {
        throw missingCredential(runtime);
      }
      if (error instanceof LlmError) {
        const failure = { ...identity, ...error.failure };
        if (
          failure.requestId === error.failure.requestId &&
          failure.traceId === error.failure.traceId
        ) {
          throw error;
        }
        const enriched = LlmError.fromFailure(failure, { cause: error });
        if (
          enriched.failure.requestId === error.failure.requestId &&
          enriched.failure.traceId === error.failure.traceId
        ) {
          throw error;
        }
        throw enriched;
      }
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new LlmError(error.message || 'QwenWork request timed out', 'TIMEOUT', {
          cause: error,
          ...identity,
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
            ...identity,
          });
        }
      }
      throw new LlmError(`QwenWork transport failed: ${redactSecrets(error)}`, 'TRANSPORT', {
        cause: error,
        ...identity,
      });
    }
  }
}
