/**
 * Structural interfaces for optional DSH runtime services accessed via
 * `ctx.get(...)` or `ctx.inject([...])`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type { Message } from '@deepseek-ai/dsh-llm';

export interface ImageAttachmentRef {
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly name?: string;
  readonly originalDimensions?: {
    readonly width: number;
    readonly height: number;
  };
}

export interface ImageRequestTarget {
  readonly width: number;
  readonly height: number;
  readonly maxImageBytes: number;
  readonly imageTargetBytes: number;
}

export interface RequestImageAttachment {
  readonly data: Uint8Array;
  readonly bytes: number;
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
}

export interface OptionalPeerScope {
  readonly principal?: {
    readonly kind?: string;
  };
}

export interface OptionalWebServer {
  readonly host?: string;
  register(route: {
    kind: 'exact' | 'prefix';
    path: string;
    handler: (
      req: IncomingMessage,
      res: ServerResponse,
      peer?: OptionalPeerScope,
    ) => void | Promise<void>;
  }): () => void;
}

export interface OptionalGrantRecord {
  readonly kind: 'grant';
  readonly payload: unknown;
}

export interface OptionalCredentialRecord {
  readonly kind: string;
  readonly payload?: unknown;
}

export interface OptionalCredentialsService {
  readRecord(key: string): Promise<OptionalCredentialRecord | undefined>;
  modifyRecord(
    key: string,
    mutate: (current: OptionalCredentialRecord | undefined) => Promise<OptionalCredentialRecord | undefined>,
  ): Promise<OptionalCredentialRecord | undefined>;
  deleteRecord(key: string): Promise<void>;
}

export interface OptionalConfigEditorService {
  edit(
    entry: unknown,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>;
}

export interface OptionalAttachmentsService {
  readImageRequest(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestImageAttachment>;
  imageHostPath?(ref: ImageAttachmentRef): string | undefined;
}

export interface OptionalFsService {
  processPathFromHostPath?(hostPath: string): string | undefined;
}

export interface OptionalSessionProjectionHandle<S> {
  stateOf(session: unknown): S;
  dispose(): Promise<void>;
}

export interface OptionalSessionProjectionRegistry {
  register<S>(definition: {
    key: string;
    stateVersion: number;
    stateSchema: unknown;
    init(header: unknown, inheritedEventCount: number): S;
    apply(state: S, event: SessionLikeEvent): S;
  }): Promise<OptionalSessionProjectionHandle<S>> | OptionalSessionProjectionHandle<S>;
}

export interface SessionLikeEvent {
  readonly type: string;
  readonly data?: Record<string, unknown>;
}

export interface SessionLike {
  snapshotEvents?(): readonly SessionLikeEvent[];
  eventAt?(seq: number): SessionLikeEvent | undefined;
  readonly seq?: number;
}

export interface InboxLike {
  readonly nextTurn?: readonly unknown[];
  readonly nextStep?: readonly unknown[];
}

export interface AgentLike {
  readonly session?: SessionLike;
  readonly inbox?: InboxLike;
  steer(message: Message): void;
}

export interface OptionalWebSearchRequest {
  readonly query: string;
  readonly maxResults?: number;
  readonly llmProvider?: string;
}

export interface OptionalWebSearchSource {
  readonly url: string;
  readonly title?: string;
  readonly snippet?: string;
  readonly summary?: string;
  readonly publishedAt?: string;
}

export interface OptionalWebSearchResult {
  readonly content?: string;
  readonly sources: readonly OptionalWebSearchSource[];
  readonly truncated: boolean;
}

export interface OptionalWebSearchProvider {
  readonly id: string;
  readonly title?: string;
  readonly description?: string | Readonly<{ readonly en: string; readonly [locale: string]: string }>;
  available(): boolean;
  ready?(llmProvider: string | undefined): Promise<boolean>;
  search(request: OptionalWebSearchRequest, signal?: AbortSignal): Promise<OptionalWebSearchResult>;
}

export interface OptionalWebRuntime {
  registerSearchProvider(provider: OptionalWebSearchProvider): () => void;
}

export interface OptionalCommandInvocation {
  readonly rawInput: string;
  readonly signal: AbortSignal;
}

export type OptionalCommandResult =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string };

export interface OptionalCommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly input?: { readonly hint: string; readonly attachments?: boolean };
  readonly handler: (
    invocation: OptionalCommandInvocation,
  ) => OptionalCommandResult | Promise<OptionalCommandResult>;
}

export interface OptionalCommandsService {
  register(definition: OptionalCommandDefinition): () => void;
}

export interface LoggerLike {
  debug?(...args: unknown[]): void;
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export type HostContext = Context & {
  logger?: LoggerLike;
  webServer?: OptionalWebServer;
  credentials?: OptionalCredentialsService;
  configEditor?: OptionalConfigEditorService;
  attachments?: OptionalAttachmentsService;
  fs?: OptionalFsService;
  sessionProjections?: OptionalSessionProjectionRegistry;
  web?: OptionalWebRuntime;
  commands?: OptionalCommandsService;
  get<T = unknown>(name: string): T | undefined;
  effect(fn: () => (() => void) | void, label?: string): () => void;
  on(event: string, listener: (...args: any[]) => unknown): () => void;
  inject(deps: readonly string[], callback: (ctx: HostContext) => void): unknown;
  fiber?: {
    readonly entry?: {
      readonly options?: {
        readonly id?: string;
      };
    };
  };
};
