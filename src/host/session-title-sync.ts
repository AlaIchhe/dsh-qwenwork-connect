/**
 * Give QwenWork billing rows a readable, stable identity.
 *
 * A top-level session bills under its own ID. Delegated subagents of that
 * session bill separately, grouped by their own title event. Their billing ID
 * is synthetic (top-level session + subagent title), and their display name is
 * `top-level title · subagent title`. `auto-review: <tool>` variants share the
 * `auto-review` group. If the first request precedes the metadata needed to
 * identify a group, that first real ID stays pinned while its title is synced;
 * a billed request cannot be moved to a different row later. The real model
 * DSH session ID is preserved for the model prompt cache.
 */

import type { SiteRuntime } from '../runtime/site-runtime.js';
import type { SiteId } from '../shared/sites.js';
import type {
  HostContext,
  LoggerLike,
  OptionalSessionsService,
  OptionalSessionTitleService,
  SessionLike,
  SessionLikeEvent,
} from './dsh-services.js';

type TitleSource = 'title' | 'descriptor';

interface RawTitleState {
  title?: string;
  source?: TitleSource;
  hydration?: 'pending' | 'done';
}

interface BillingBinding {
  readonly siteId: SiteId;
  billingId: string;
  /** The real session ID has been used for a request and must never migrate. */
  pinned: boolean;
  /** Set once this session is known to be a delegated descendant. */
  rootId?: string;
}

type Attribution =
  | { readonly resolved: false; readonly rootId?: string }
  | { readonly resolved: true; readonly billingId: string; readonly rootId?: string };

export interface SessionTitleSyncHandle {
  /** Remember a model call's active site; returns its billing identity. */
  remember(siteId: SiteId, sessionId: string): string;
  dispose(): void;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

/** All tool variants emitted by the auto-review plugin belong to one bill row. */
const normalizeSubagentTitle = (title: string): string => {
  const trimmed = title.trim();
  return /^auto-review\s*:/.test(trimmed) ? 'auto-review' : trimmed;
};

const displayTitle = (parentTitle: string | undefined, childTitle: string): string =>
  parentTitle === undefined || parentTitle.trim() === childTitle
    ? childTitle
    : `${parentTitle} · ${childTitle}`;

/** Validate the parts of a canonical DSH event this module depends on. */
const eventRecord = (event: unknown): SessionLikeEvent | undefined => {
  if (typeof event !== 'object' || event === null) return undefined;
  const record = event as { readonly type?: unknown; readonly data?: unknown };
  if (typeof record.type !== 'string') return undefined;
  return {
    type: record.type,
    ...(typeof record.data === 'object' && record.data !== null
      ? { data: record.data as Record<string, unknown> }
      : {}),
  };
};

const eventSessionId = (session: unknown): string | undefined => {
  if (typeof session !== 'object' || session === null) return undefined;
  const id = (session as { readonly id?: unknown }).id;
  return typeof id === 'string' ? id : undefined;
};

/**
 * Fold a session's event log. An explicit title wins over the descriptor;
 * the last descriptor decides the fallback, including when it has no usable
 * label, so an inherited ancestor label cannot leak into a forked child.
 */
const titleFromEvents = (
  events: readonly SessionLikeEvent[],
): { readonly title: string; readonly source: TitleSource } | undefined => {
  let descriptor: string | undefined;
  let explicit: string | undefined;
  for (const candidate of events) {
    const event = eventRecord(candidate);
    if (event?.type === 'session/title' && isNonEmptyString(event.data?.title)) {
      explicit = event.data.title;
    } else if (event?.type === 'subagent/descriptor') {
      const label = event.data?.label;
      descriptor = isNonEmptyString(label) ? label : undefined;
    }
  }
  if (explicit !== undefined) return { title: explicit, source: 'title' };
  if (descriptor !== undefined) return { title: descriptor, source: 'descriptor' };
  return undefined;
};

export function installSessionTitleSync(
  ctx: HostContext,
  options: {
    readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
    readonly logger?: LoggerLike;
  },
): SessionTitleSyncHandle {
  const rawTitles = new Map<string, RawTitleState>();
  const bindings = new Map<string, BillingBinding>();
  let disposed = false;

  const getSession = (sessionId: string): SessionLike | undefined =>
    ctx.get?.<OptionalSessionsService>('sessions')?.get(sessionId);

  const explicitTitle = (session: SessionLike): string | undefined => {
    const title = ctx.get?.<OptionalSessionTitleService>('sessionTitle')?.get(session)?.title;
    return isNonEmptyString(title) ? title : undefined;
  };

  /** Title sync dedupes successful reports inside each runtime, not here. */
  const publish = (binding: BillingBinding, actualId: string) => {
    if (disposed) return;
    const raw = rawTitles.get(actualId);
    if (raw?.title === undefined) return;
    const title =
      binding.rootId === undefined
        ? raw.title
        : displayTitle(rawTitles.get(binding.rootId)?.title, normalizeSubagentTitle(raw.title));
    const runtime = options.runtimes.get(binding.siteId);
    if (runtime === undefined) return;
    void runtime.syncSessionTitle(binding.billingId, title).catch((error) => {
      options.logger?.warn?.('dsh-qwenwork-connect: 会话标题同步任务失败', error);
    });
  };

  /**
   * Resolve a billing ID only when its metadata is available. Otherwise bill
   * the real session ID provisionally and keep it pinned there. Only
   * `origin: 'subagent'` sessions are delegated; side/rewind forks are roots.
   */
  const resolve = (sessionId: string, raw: RawTitleState): Attribution => {
    const session = getSession(sessionId);
    const header = session?.header;
    if (header?.origin !== 'subagent') {
      return header === undefined ? { resolved: false } : { resolved: true, billingId: sessionId };
    }

    const visited = new Set([sessionId]);
    let parentId: string | undefined = isNonEmptyString(header.parentSession)
      ? header.parentSession
      : undefined;
    let rootId: string | undefined;
    let parent: SessionLike | undefined;
    while (parentId !== undefined) {
      if (visited.has(parentId)) break;
      visited.add(parentId);
      parent = getSession(parentId);
      rootId = parentId;
      if (parent === undefined) break;
      const parentHeader = parent?.header;
      if (parentHeader?.origin === 'subagent' && isNonEmptyString(parentHeader.parentSession)) {
        parentId = parentHeader.parentSession;
        rootId = undefined;
        continue;
      }
      break;
    }
    // A broken or cyclic parent link must not merge this session into a parent.
    if (rootId === undefined) return { resolved: false };
    ensureRaw(rootId, parent);
    if (parent === undefined || raw.title === undefined) return { resolved: false, rootId };
    const childTitle = normalizeSubagentTitle(raw.title);
    return {
      resolved: true,
      billingId: `dsh-qwenwork-subagent:${JSON.stringify([rootId, childTitle])}`,
      rootId,
    };
  };

  const attach = (siteId: SiteId, sessionId: string): string => {
    const raw = ensureRaw(sessionId, getSession(sessionId));
    const attribution = resolve(sessionId, raw);
    let binding = bindings.get(sessionId);
    if (binding?.siteId === siteId) {
      // Only an unpinned synthetic group follows a child's normalized title.
      if (!binding.pinned && attribution.resolved) {
        binding.billingId = attribution.billingId;
        binding.pinned = attribution.billingId === sessionId;
      }
      if (binding.rootId === undefined && attribution.rootId !== undefined) {
        binding.rootId = attribution.rootId;
      }
    } else {
      binding = attribution.resolved
        ? {
            siteId,
            billingId: attribution.billingId,
            pinned: attribution.billingId === sessionId,
            ...(attribution.rootId !== undefined ? { rootId: attribution.rootId } : {}),
          }
        : {
            siteId,
            billingId: sessionId,
            pinned: true,
            ...(attribution.rootId !== undefined ? { rootId: attribution.rootId } : {}),
          };
      bindings.set(sessionId, binding);
    }
    publish(binding, sessionId);
    return binding.billingId;
  };

  const applyRawTitle = (sessionId: string, title: string, source: TitleSource) => {
    if (disposed) return;
    let raw = rawTitles.get(sessionId);
    if (raw === undefined) {
      raw = {};
      rawTitles.set(sessionId, raw);
    }
    // Explicit titles always win over descriptor labels.
    if (raw.source === 'title' && source !== 'title') return;
    if (raw.title === title) {
      raw.source = source;
      return;
    }
    raw.title = title;
    raw.source = source;
    for (const [actualId, binding] of [...bindings]) {
      if (actualId === sessionId || binding.rootId === sessionId) {
        // A child title change can move an unpinned binding to another group.
        attach(binding.siteId, actualId);
      }
    }
  };

  const hydrateFromLog = (sessionId: string, session: SessionLike, raw: RawTitleState) => {
    if (raw.hydration !== undefined || raw.title !== undefined) return;
    if (typeof session.snapshotEvents === 'function') {
      // Current DSH exposes the canonical log synchronously. Reading it here is
      // essential: the first model call needs its final billing ID immediately.
      raw.hydration = 'done';
      const found = titleFromEvents(session.snapshotEvents());
      if (found !== undefined) applyRawTitle(sessionId, found.title, found.source);
      return;
    }
    if (typeof session.readEvents !== 'function') return;
    raw.hydration = 'pending';
    void Promise.resolve()
      .then(() => session.readEvents?.())
      .then(
        (events) => {
          if (disposed || rawTitles.get(sessionId) !== raw) return;
          raw.hydration = 'done';
          if (raw.source !== undefined || events === undefined) return;
          const found = titleFromEvents(events);
          if (found !== undefined) applyRawTitle(sessionId, found.title, found.source);
        },
        (error) => {
          if (disposed || rawTitles.get(sessionId) !== raw) return;
          raw.hydration = 'done';
          options.logger?.warn?.('dsh-qwenwork-connect: 读取子智能体会话标题失败', error);
        },
      );
  };

  /** Read already-committed title data; callers may supply a session directly. */
  const ensureRaw = (sessionId: string, session: SessionLike | undefined): RawTitleState => {
    let raw = rawTitles.get(sessionId);
    if (raw === undefined) {
      raw = {};
      rawTitles.set(sessionId, raw);
    }
    if (disposed || session === undefined) return raw;
    const explicit = explicitTitle(session);
    if (explicit !== undefined) applyRawTitle(sessionId, explicit, 'title');
    hydrateFromLog(sessionId, session, raw);
    return raw;
  };

  const off = ctx.on('session/event', (session: unknown, event: unknown) => {
    if (disposed) return;
    const record = eventRecord(event);
    const sessionId = eventSessionId(session);
    if (record === undefined || sessionId === undefined) return;
    if (record.type === 'session/title' && isNonEmptyString(record.data?.title)) {
      applyRawTitle(sessionId, record.data.title, 'title');
    } else if (record.type === 'subagent/descriptor' && isNonEmptyString(record.data?.label)) {
      applyRawTitle(sessionId, record.data.label, 'descriptor');
    }
  });

  return {
    remember(siteId, sessionId) {
      if (disposed) return sessionId;
      return attach(siteId, sessionId);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      rawTitles.clear();
      bindings.clear();
    },
  };
}
