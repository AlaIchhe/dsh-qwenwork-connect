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
import type { BillingIds, TurnHistory, TurnSpan } from './billing-ledger.js';
import type {
  HostContext,
  LoggerLike,
  OptionalSessionQueryService,
  OptionalSessionsService,
  OptionalSessionTitleService,
  SessionHeaderLike,
  SessionLike,
  SessionLikeEvent,
  SessionLogSnapshotLike,
} from './dsh-services.js';

type TitleSource = 'title' | 'descriptor';

interface ColdSessionEntry {
  readonly header: SessionHeaderLike;
  readonly history: TurnHistory;
}

interface RawTitleState {
  title?: string;
  source?: TitleSource;
  hydration?: 'pending' | 'done';
}

interface BillingBinding {
  readonly siteId: SiteId;
  readonly accountId?: string;
  readonly epoch: number;
  readonly review?: boolean;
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
  /** Remember a model call's active site & account; returns its billing identity. */
  remember(siteId: SiteId, sessionId: string, purpose?: string, accountId?: string): string;
  activeTurn(sessionId: string): Promise<number | undefined>;
  /** Closed turn windows and turn count read from the session's own event log (memoized by seq). */
  turnHistory(sessionId: string): Promise<TurnHistory | undefined>;
  /** Active billing identity for a session and any delegated/review rows folded into it. */
  billingIds(sessionId: string): Promise<BillingIds>;
  dispose(): void;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

const MAX_BINDINGS = 1024;
const groupId = (root: string, label: string) =>
  `dsh-qwenwork-subagent:${JSON.stringify([root, label])}`;

function turnNumber(event: SessionLikeEvent | undefined): number | undefined {
  const turn = event?.data?.turn;
  return event?.type === 'turn/start' &&
    typeof turn === 'number' &&
    Number.isSafeInteger(turn) &&
    turn > 0
    ? turn
    : undefined;
}

const siteOfProvider = (provider: unknown): SiteId | undefined =>
  provider === 'qwenwork' ? 'cn' : provider === 'qwenwork-intl' ? 'intl' : undefined;

function readTurnHistory(events: readonly SessionLikeEvent[]): TurnHistory {
  const started = new Map<number, number>();
  const spans: TurnSpan[] = [];
  const turnSites = new Map<number, SiteId[]>();
  const recordSite = (turn: number | undefined, provider: unknown) => {
    if (turn === undefined || !Number.isSafeInteger(turn) || turn <= 0) return;
    const siteId = siteOfProvider(provider);
    if (siteId === undefined) return;
    const list = turnSites.get(turn);
    if (list === undefined) turnSites.set(turn, [siteId]);
    else if (!list.includes(siteId)) list.push(siteId);
  };
  let turnCount = 0;
  let currentTurn: number | undefined;
  let activeProvider: unknown;
  for (const event of events) {
    if (event.type === 'turn/start') {
      turnCount += 1;
      const turn = event.data?.turn;
      if (typeof turn === 'number' && Number.isSafeInteger(turn) && turn > 0) {
        currentTurn = turn;
        if (typeof event.time === 'number' && Number.isFinite(event.time)) {
          started.set(turn, event.time);
        }
      }
      continue;
    }
    if (event.type === 'turn/end') {
      const turn = event.data?.turn;
      if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn <= 0) continue;
      const startedAt = started.get(turn);
      started.delete(turn);
      if (
        startedAt !== undefined &&
        typeof event.time === 'number' &&
        Number.isFinite(event.time) &&
        event.time >= startedAt
      ) {
        spans.push({ turn, startedAt, endedAt: event.time });
      }
      if (currentTurn === turn) currentTurn = undefined;
      continue;
    }
    if (event.type === 'request/context') {
      activeProvider = event.data?.provider;
      recordSite(currentTurn, activeProvider);
      continue;
    }
    if (event.type === 'assistant/message') {
      const turn = event.data?.turn;
      const message = event.data?.message as { source?: { provider?: unknown } } | undefined;
      const provider = message?.source?.provider ?? activeProvider;
      recordSite(typeof turn === 'number' ? turn : currentTurn, provider);
      continue;
    }
    if (event.type === 'assistant/attempt') {
      const turn = event.data?.turn;
      recordSite(typeof turn === 'number' ? turn : currentTurn, activeProvider);
    }
  }
  spans.sort((a, b) => a.turn - b.turn);
  return { spans, turnCount, turnSites };
}

/** All tool variants emitted by the auto-review plugin belong to one bill row. */
const normalizeSubagentTitle = (title: string): string => {
  const trimmed = title.trim();
  return /^auto-review\s*:/.test(trimmed) ? 'auto-review' : trimmed;
};

const displayTitle = (parentTitle: string | undefined, childTitle: string): string => {
  if (parentTitle === undefined || parentTitle.trim() === childTitle) return childTitle;
  // Reserve space for the distinguishing label under QwenWork's 50-code-point cap.
  const parentBudget = Math.max(16, 47 - Array.from(childTitle).length);
  return `${Array.from(parentTitle).slice(0, parentBudget).join('')} · ${childTitle}`;
};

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
  const children = new Map<string, Set<string>>();
  // Session objects change on restore. Never reuse the previous object's live turn.
  const turns = new WeakMap<SessionLike, number | undefined>();
  const histories = new WeakMap<SessionLike, { seq: number; value: TurnHistory }>();
  const coldSessions = new Map<string, ColdSessionEntry>();
  const coldReads = new Map<string, Promise<ColdSessionEntry | undefined>>();
  let disposed = false;

  const clearCold = (id: string) => {
    coldSessions.delete(id);
    coldReads.delete(id);
  };

  const forget = (id: string) => {
    const root = bindings.get(id)?.rootId;
    bindings.delete(id);
    if (root === undefined) return;
    const ids = children.get(root);
    ids?.delete(id);
    if (!ids?.size) children.delete(root);
  };

  const bind = (id: string, binding: BillingBinding) => {
    forget(id);
    bindings.set(id, binding);
    if (binding.rootId !== undefined) {
      const ids = children.get(binding.rootId) ?? new Set<string>();
      ids.add(id);
      children.set(binding.rootId, ids);
    }
    if (bindings.size > MAX_BINDINGS) forget(bindings.keys().next().value as string);
  };

  const titleState = (id: string) => {
    const raw = rawTitles.get(id) ?? {};
    rawTitles.delete(id);
    rawTitles.set(id, raw);
    if (rawTitles.size > MAX_BINDINGS * 2)
      rawTitles.delete(rawTitles.keys().next().value as string);
    return raw;
  };

  const getSession = (sessionId: string): SessionLike | undefined =>
    ctx.get?.<OptionalSessionsService>('sessions')?.get(sessionId);

  /**
   * Read a cold (not currently live) session log through DSH's session query
   * service without making the session live. Older DSH builds without that
   * service simply fall back to the previous live-only behavior.
   */
  const readStoredSession = async (
    sessionId: string,
  ): Promise<SessionLogSnapshotLike | undefined> => {
    let query: OptionalSessionQueryService | undefined;
    try {
      query =
        ctx.get?.<OptionalSessionQueryService>('sessionQuery') ??
        (ctx as { sessionQuery?: OptionalSessionQueryService }).sessionQuery;
    } catch {
      query = undefined;
    }
    if (query === undefined || typeof query.readSession !== 'function') return undefined;
    try {
      return await query.readSession(sessionId);
    } catch (error) {
      options.logger?.debug?.('dsh-qwenwork-connect: 读取历史会话日志失败', error);
      return undefined;
    }
  };

  /**
   * Share one cold-session log read across `billingIds()` and `turnHistory()`,
   * coalescing concurrent lookups so a cold session is replayed at most once.
   */
  const loadColdSession = async (sessionId: string): Promise<ColdSessionEntry | undefined> => {
    const cached = coldSessions.get(sessionId);
    if (cached !== undefined) {
      coldSessions.delete(sessionId);
      coldSessions.set(sessionId, cached);
      return cached;
    }
    const inflight = coldReads.get(sessionId);
    if (inflight !== undefined) return inflight;

    let task: Promise<ColdSessionEntry | undefined> | undefined;
    task = (async (): Promise<ColdSessionEntry | undefined> => {
      const snapshot = await readStoredSession(sessionId);
      if (disposed || snapshot === undefined) return undefined;
      const from = snapshot.inheritedEventCount ?? 0;
      const entry: ColdSessionEntry = {
        header: snapshot.session,
        history: readTurnHistory(snapshot.events.slice(from)),
      };
      // Only cache while this read is still current and the session has not become live.
      if (!disposed && coldReads.get(sessionId) === task && getSession(sessionId) === undefined) {
        coldSessions.delete(sessionId);
        coldSessions.set(sessionId, entry);
        if (coldSessions.size > 32) {
          coldSessions.delete(coldSessions.keys().next().value as string);
        }
      }
      return entry;
    })();
    coldReads.set(sessionId, task);
    try {
      return await task;
    } finally {
      if (coldReads.get(sessionId) === task) coldReads.delete(sessionId);
    }
  };

  const explicitTitle = (session: SessionLike): string | undefined => {
    const title = ctx.get?.<OptionalSessionTitleService>('sessionTitle')?.get(session)?.title;
    return isNonEmptyString(title) ? title : undefined;
  };

  /** Title sync dedupes successful reports inside each runtime, not here. */
  const publish = (binding: BillingBinding, actualId: string) => {
    if (disposed) return;
    const label = binding.review ? 'auto-review' : rawTitles.get(actualId)?.title;
    if (label === undefined) return;
    const title =
      binding.rootId === undefined
        ? label
        : displayTitle(rawTitles.get(binding.rootId)?.title, normalizeSubagentTitle(label));
    const runtime = options.runtimes.get(binding.siteId);
    if (runtime === undefined || runtime.identityEpoch !== binding.epoch) return;
    void runtime
      .syncSessionTitle(binding.billingId, title, binding.epoch, binding.accountId)
      .catch((error) => {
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
    if (parent === undefined) return { resolved: false };
    if (raw.title === undefined) return { resolved: false, rootId };
    const childTitle = normalizeSubagentTitle(raw.title);
    return {
      resolved: true,
      billingId: groupId(rootId, childTitle),
      rootId,
    };
  };

  const attach = (
    siteId: SiteId,
    sessionId: string,
    review = false,
    accountId?: string,
  ): string => {
    const runtime = options.runtimes.get(siteId);
    if (!runtime) return sessionId;
    const epoch = runtime.identityEpoch;
    const effectiveAccountId =
      accountId ??
      (typeof runtime.activeAccountId === 'function'
        ? (runtime.activeAccountId() ?? undefined)
        : undefined);
    const raw = ensureRaw(sessionId, getSession(sessionId));
    const attribution = resolve(sessionId, raw);
    if (review) {
      // Built-in DSH review reuses the caller's session. Keep a separate
      // binding so a later rename updates both rows, never the wrong one.
      const rootId = attribution.rootId ?? sessionId;
      const billingId = groupId(rootId, 'auto-review');
      const binding: BillingBinding = {
        siteId,
        ...(effectiveAccountId !== undefined ? { accountId: effectiveAccountId } : {}),
        epoch,
        rootId,
        billingId,
        review: true,
        pinned: false,
      };
      bind(billingId, binding);
      publish(binding, billingId);
      return billingId;
    }
    let binding = bindings.get(sessionId);
    if (
      binding?.siteId === siteId &&
      binding.epoch === epoch &&
      binding.accountId === effectiveAccountId
    ) {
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
            ...(effectiveAccountId !== undefined ? { accountId: effectiveAccountId } : {}),
            epoch,
            billingId: attribution.billingId,
            pinned: attribution.billingId === sessionId,
            ...(attribution.rootId !== undefined ? { rootId: attribution.rootId } : {}),
          }
        : {
            siteId,
            ...(effectiveAccountId !== undefined ? { accountId: effectiveAccountId } : {}),
            epoch,
            billingId: sessionId,
            pinned: true,
            ...(attribution.rootId !== undefined ? { rootId: attribution.rootId } : {}),
          };
    }
    bind(sessionId, binding);
    publish(binding, sessionId);
    return binding.billingId;
  };

  const applyRawTitle = (sessionId: string, title: string, source: TitleSource) => {
    if (disposed) return;
    const raw = titleState(sessionId);
    // Explicit titles always win over descriptor labels.
    if (raw.source === 'title' && source !== 'title') return;
    if (raw.title === title) {
      raw.source = source;
      return;
    }
    raw.title = title;
    raw.source = source;
    for (const actualId of [sessionId, ...(children.get(sessionId) ?? [])]) {
      const binding = bindings.get(actualId);
      if (!binding) continue;
      if (options.runtimes.get(binding.siteId)?.identityEpoch !== binding.epoch) {
        forget(actualId);
        continue;
      }
      if (binding.review || actualId !== sessionId) publish(binding, actualId);
      else attach(binding.siteId, actualId, false, binding.accountId);
    }
  };

  const hydrateFromLog = (sessionId: string, session: SessionLike, raw: RawTitleState) => {
    if (raw.hydration !== undefined || raw.title !== undefined) return;
    if (typeof session.snapshotEvents === 'function') {
      // Current DSH exposes the canonical log synchronously. Reading it here is
      // essential: the first model call needs its final billing ID immediately.
      raw.hydration = 'done';
      const snapshot = session.snapshotEvents();
      const found = titleFromEvents(
        session.inheritedEventCount ? snapshot.slice(session.inheritedEventCount) : snapshot,
      );
      if (found !== undefined) applyRawTitle(sessionId, found.title, found.source);
      return;
    }
    if (typeof session.readEvents !== 'function') return;
    raw.hydration = 'pending';
    void Promise.resolve()
      .then(() => session.readEvents?.(session.inheritedEventCount ?? 0))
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
    const raw = titleState(sessionId);
    if (disposed || session === undefined) return raw;
    try {
      const explicit = explicitTitle(session);
      if (explicit !== undefined) applyRawTitle(sessionId, explicit, 'title');
      hydrateFromLog(sessionId, session, raw);
    } catch {
      // An optional projection can disappear while the host reloads.
      options.logger?.debug?.('dsh-qwenwork-connect: 暂时无法读取会话标题');
    }
    return raw;
  };

  const off = ctx.on('session/event', (session: unknown, event: unknown) => {
    if (disposed) return;
    const record = eventRecord(event);
    const sessionId = eventSessionId(session);
    if (record === undefined || sessionId === undefined) return;
    clearCold(sessionId);
    if (record.type === 'turn/start' || record.type === 'turn/end') {
      turns.set(session as SessionLike, turnNumber(record));
    } else if (record.type === 'session/title' && isNonEmptyString(record.data?.title)) {
      applyRawTitle(sessionId, record.data.title, 'title');
    } else if (record.type === 'subagent/descriptor' && isNonEmptyString(record.data?.label)) {
      applyRawTitle(sessionId, record.data.label, 'descriptor');
    }
  });

  const offDisposed = ctx.on('session/disposed', (session: unknown) => {
    const id = eventSessionId(session);
    if (!id) return;
    turns.delete(session as SessionLike);
    rawTitles.delete(id);
    clearCold(id);
    forget(id);
    for (const child of children.get(id) ?? []) forget(child);
  });

  return {
    remember(siteId, sessionId, purpose, accountId) {
      if (disposed) return sessionId;
      clearCold(sessionId);
      return attach(siteId, sessionId, purpose === 'auto-review', accountId);
    },
    async activeTurn(sessionId) {
      if (disposed) return undefined;
      const session = getSession(sessionId);
      if (!session) return undefined;
      if (!turns.has(session)) {
        // A hot reload may have missed turn/start. Read only the owned log
        // once; live events received during the read take precedence.
        try {
          const events = await session.readEvents?.(session.inheritedEventCount ?? 0);
          if (disposed || getSession(sessionId) !== session) return undefined;
          if (!turns.has(session)) {
            const last = events?.findLast((e) => e.type === 'turn/start' || e.type === 'turn/end');
            turns.set(session, turnNumber(last));
          }
        } catch {
          return undefined;
        }
      }
      return turns.get(session);
    },
    async turnHistory(sessionId) {
      if (disposed) return undefined;
      const session = getSession(sessionId);
      if (!session) {
        // Historical sessions opened after a restart are not live in
        // ctx.sessions; read their canonical log through sessionQuery instead.
        return (await loadColdSession(sessionId))?.history;
      }
      const seq = typeof session.seq === 'number' ? session.seq : undefined;
      if (seq !== undefined) {
        const cached = histories.get(session);
        if (cached !== undefined && cached.seq === seq) return cached.value;
      }
      try {
        const from = session.inheritedEventCount ?? 0;
        const events =
          typeof session.readEvents === 'function'
            ? await session.readEvents(from)
            : (session.snapshotEvents?.().slice(from) ?? []);
        if (disposed || getSession(sessionId) !== session) return undefined;
        const value = readTurnHistory(events);
        if (seq !== undefined) histories.set(session, { seq, value });
        return value;
      } catch (error) {
        options.logger?.debug?.('dsh-qwenwork-connect: 读取会话轮次日志失败', error);
        return undefined;
      }
    },
    async billingIds(sessionId) {
      const self = bindings.get(sessionId);
      const subtasks: string[] = [];
      for (const child of children.get(sessionId) ?? []) {
        const binding = bindings.get(child);
        if (binding === undefined || binding.rootId !== sessionId) continue;
        if (self !== undefined && binding.epoch !== self.epoch) continue;
        subtasks.push(binding.billingId);
      }
      let header = getSession(sessionId)?.header;
      if (self === undefined && header === undefined) {
        const cold = await loadColdSession(sessionId);
        if (disposed) return { subtasks };
        header = cold?.header;
      }
      const root =
        self?.billingId ??
        (header !== undefined && header.origin !== 'subagent' ? sessionId : undefined);
      return {
        ...(self === undefined ? {} : { siteId: self.siteId }),
        ...(self?.accountId === undefined ? {} : { accountId: self.accountId }),
        ...(root === undefined ? {} : { root }),
        subtasks,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      offDisposed();
      rawTitles.clear();
      bindings.clear();
      children.clear();
      coldSessions.clear();
      coldReads.clear();
    },
  };
}
