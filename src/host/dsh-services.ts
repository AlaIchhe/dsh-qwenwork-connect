/**
 * Structural interfaces aligned with DSH optional runtime services accessed
 * via `ctx.get(...)` or `ctx.inject([...])`. Type-only imports from DSH peer
 * packages keep compile-time alignment without adding mandatory runtime imports.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type {
  FileAttachmentRef,
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment';
import type { Message } from '@deepseek-ai/dsh-llm';
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@deepseek-ai/dsh-web';
import type { LoggerLike } from '../shared/logger.js';

export type {
  FileAttachmentRef,
  ImageAttachmentRef,
  ImageRequestTarget,
  LoggerLike,
  RequestImageAttachment,
  WebSearchProvider as OptionalWebSearchProvider,
  WebSearchRequest as OptionalWebSearchRequest,
  WebSearchResult as OptionalWebSearchResult,
  WebSearchSource as OptionalWebSearchSource,
};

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
    mutate: (
      current: OptionalCredentialRecord | undefined,
    ) => Promise<OptionalCredentialRecord | undefined>,
  ): Promise<OptionalCredentialRecord | undefined>;
  deleteRecord(key: string): Promise<void>;
}

export interface OptionalConfigEditorService {
  edit(
    entry: unknown,
    change: (
      current: Record<string, unknown>,
      inherited: Record<string, unknown>,
    ) => Record<string, unknown>,
  ): Promise<void>;
}

export interface OptionalAttachmentsService {
  readImageRequest(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestImageAttachment>;
  imageHostPath(ref: ImageAttachmentRef): string | undefined;
  fileHostPath(ref: FileAttachmentRef): string | undefined;
}

export interface OptionalFsService {
  processPathFromHostPath(hostPath: string): string | undefined;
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
  /** Epoch milliseconds on canonical DSH event records. */
  readonly time?: number;
}

export interface SessionHeaderLike {
  readonly id?: string;
  readonly parentSession?: string;
  readonly origin?: string;
  readonly agentPreset?: string;
}

export interface SessionLike {
  readonly id?: string;
  readonly header?: SessionHeaderLike;
  readonly inheritedEventCount?: number;
  readEvents?(fromSeq?: number): Promise<readonly SessionLikeEvent[]>;
  snapshotEvents?(): readonly SessionLikeEvent[];
  eventAt?(seq: number): SessionLikeEvent | undefined;
  readonly seq?: number;
}

export interface OptionalSessionsService {
  get(sessionId: string): SessionLike | undefined;
}

export interface SessionLogSnapshotLike {
  readonly session: SessionHeaderLike;
  readonly inheritedEventCount?: number;
  readonly events: readonly SessionLikeEvent[];
}

export interface OptionalSessionQueryService {
  readSession(sessionId: string): Promise<SessionLogSnapshotLike>;
}

export interface OptionalSessionTitleService {
  get(session: unknown): { readonly title?: string } | undefined;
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

export interface OptionalWebRuntime {
  registerSearchProvider(provider: WebSearchProvider): () => void;
}

export type HostContext = Context & {
  logger?: LoggerLike;
  webServer?: OptionalWebServer;
  credentials?: OptionalCredentialsService;
  configEditor?: OptionalConfigEditorService;
  attachments?: OptionalAttachmentsService;
  fs?: OptionalFsService;
  sessionProjections?: OptionalSessionProjectionRegistry;
  sessions?: OptionalSessionsService;
  sessionQuery?: OptionalSessionQueryService;
  sessionTitle?: OptionalSessionTitleService;
  web?: OptionalWebRuntime;
  get<T = unknown>(name: string): T | undefined;
  emit(event: string, ...args: unknown[]): void;
  effect(fn: () => (() => void) | undefined, label?: string): () => void;
  on(event: string, listener: (...args: never[]) => unknown): () => void;
  inject(deps: readonly string[], callback: (ctx: HostContext) => void): unknown;
  fiber?: {
    readonly entry?: {
      readonly options?: {
        readonly id?: string;
      };
    };
  };
};
