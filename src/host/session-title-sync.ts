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
 * session ID is never rewritten.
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
type BillingRole = 'main' | 'subagent';

interface RawTitleState {
  title?: string;
  source?: TitleSource;
  hydration?: 'pending' | 'done';
}

interface BillingGroup {
  title?: string;
}

interface TrackedSession {
  readonly actualId: string;
  readonly siteId: SiteId;
  readonly billingId: string;
  /** First seen before grouping metadata was available. Its ID never migrates. */
  readonly provisional: boolean;
  role: BillingRole;
  rootId: string;
  title?: string;
}

interface Attribution {
  readonly billingId: string;
  readonly rootId: string;
  readonly role: BillingRole;
  readonly title?: string;
  readonly provisional?: boolean;
}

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
 * Fold a child's event log. Its own explicit title wins over the descriptor;
 * among descriptors the last valid label wins, so an inherited ancestor label
 * cannot shadow the child's own descriptor.
 */
const titleFromEvents = (
  events: readonly SessionLikeEvent[],
): { readonly title: string; readonly source: TitleSource } | undefined => {
  let label: string | undefined;
  let explicit: string | undefined;
  for (const candidate of events) {
    const event = eventRecord(candidate);
    if (event?.type === 'session/title' && isNonEmptyString(event.data?.title)) {
      explicit = event.data.title;
    } else if (event?.type === 'subagent/descriptor' && isNonEmptyString(event.data?.label)) {
      label = normalizeSubagentTitle(event.data.label);
    }
  }
  if (explicit !== undefined) return { title: explicit, source: 'title' };
  if (label !== undefined) return { title: label, source: 'descriptor' };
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
  const groupsBySite = new Map<SiteId, Map<string, BillingGroup>>();
  const tracked = new Map<string, TrackedSession>();
  let disposed = false;

  const getSession = (sessionId: string): SessionLike | undefined =>
    ctx.get?.<OptionalSessionsService>('sessions')?.get(sessionId);

  const explicitTitle = (session: SessionLike): string | undefined => {
    const title = ctx.get?.<OptionalSessionTitleService>('sessionTitle')?.get(session)?.title;
    return isNonEmptyString(title) ? title : undefined;
  };

  const publish = (siteId: SiteId, billingId: string, title: string | undefined) => {
    if (disposed || title === undefined) return;
    let groups = groupsBySite.get(siteId);
    if (groups === undefined) {
      groups = new Map();
      groupsBySite.set(siteId, groups);
    }
    const existing = groups.get(billingId);
    if (existing?.title === title) return;
    if (existing === undefined) groups.set(billingId, { title });
    else existing.title = title;
    const runtime = options.runtimes.get(siteId);
    if (runtime === undefined) return;
    void runtime.syncSessionTitle(billingId, title).catch((error) => {
      options.logger?.warn?.('dsh-qwenwork-connect: 会话标题同步任务失败', error);
    });
  };

  /**
   * Resolve the billing row for a real session. Only `origin: 'subagent'`
   * sessions are delegated; side/rewind forks are billing roots themselves.
   */
  const resolve = (sessionId: string): Attribution => {
    const session = getSession(sessionId);
    const raw = ensureRaw(sessionId, session);
    const header = session?.header;
    if (header?.origin !== 'subagent') {
      return {
        billingId: sessionId,
        rootId: sessionId,
        role: 'main',
        title: raw.title,
        provisional: header === undefined,
      };
    }

    const visited = new Set([sessionId]);
    let parentId = isNonEmptyString(header.parentSession) ? header.parentSession : undefined;
    while (parentId !== undefined && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = getSession(parentId);
      const parentRaw =
        parent === undefined ? rawTitles.get(parentId) : ensureRaw(parentId, parent);
      const parentHeader = parent?.header;
      if (parentHeader?.origin === 'subagent' && isNonEmptyString(parentHeader.parentSession)) {
        parentId = parentHeader.parentSession;
        continue;
      }

      const childTitle = raw.title === undefined ? undefined : normalizeSubagentTitle(raw.title);
      if (childTitle === undefined) {
        return { billingId: sessionId, rootId: parentId, role: 'subagent', provisional: true };
      }
      const parentTitle = parentRaw?.title;
      return {
        billingId: `dsh-qwenwork-subagent:${JSON.stringify([parentId, childTitle])}`,
        rootId: parentId,
        role: 'subagent',
        title: displayTitle(parentTitle, childTitle),
        provisional: parent === undefined,
      };
    }

    // A broken or cyclic parent link must not merge this session into a parent.
    return {
      billingId: sessionId,
      rootId: sessionId,
      role: 'main',
      title: raw.title,
      provisional: true,
    };
  };

  const attach = (siteId: SiteId, sessionId: string): string => {
    const attribution = resolve(sessionId);
    const existing = tracked.get(sessionId);
    const provisional =
      existing?.siteId === siteId ? existing.provisional : attribution.provisional === true;
    const billingId =
      existing?.siteId === siteId && (existing.provisional || attribution.provisional === true)
        ? existing.billingId
        : provisional
          ? sessionId
          : attribution.billingId;
    if (existing === undefined || existing.siteId !== siteId) {
      tracked.set(sessionId, {
        actualId: sessionId,
        siteId,
        billingId,
        provisional,
        role: attribution.role,
        rootId: attribution.rootId,
        ...(attribution.title !== undefined ? { title: attribution.title } : {}),
      });
    } else {
      // A provisional binding adopts newly discovered relationships (for parent
      // renames), but never its synthetic billing ID. A settled binding keeps
      // the existing title-group behavior.
      const current = attribution.provisional === true && !provisional ? undefined : attribution;
      if (current !== undefined) {
        if (current.role === 'subagent' || existing.role === 'main') {
          existing.role = current.role;
          existing.rootId = current.rootId;
        }
        if (current.title !== undefined) existing.title = current.title;
      }
    }
    publish(siteId, billingId, tracked.get(sessionId)?.title ?? attribution.title);
    return billingId;
  };

  const refreshTracked = (sessionId: string) => {
    const binding = tracked.get(sessionId);
    if (binding !== undefined) attach(binding.siteId, sessionId);
  };

  const refreshDependents = (rootId: string) => {
    for (const binding of [...tracked.values()]) {
      if (binding.role === 'subagent' && binding.rootId === rootId) {
        refreshTracked(binding.actualId);
      }
    }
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
    refreshTracked(sessionId);
    refreshDependents(sessionId);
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
      applyRawTitle(sessionId, normalizeSubagentTitle(record.data.label), 'descriptor');
    }
  });

  return {
    remember(siteId, sessionId) {
      if (disposed) return sessionId;
      // ensureRaw is also called by resolve; this early read lets a parent's
      // late-discovered title refresh its already tracked children first.
      ensureRaw(sessionId, getSession(sessionId));
      return attach(siteId, sessionId);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      rawTitles.clear();
      groupsBySite.clear();
      tracked.clear();
    },
  };
}
