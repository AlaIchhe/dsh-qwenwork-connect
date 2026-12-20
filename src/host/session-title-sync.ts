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
import type { TurnSpan } from './billing-ledger.js';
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
  /** Remember a model call's active site; returns its billing identity. */
  remember(siteId: SiteId, sessionId: string, purpose?: string): string;
  activeTurn(sessionId: string): Promise<number | undefined>;
  /**
   * Turn spans observed while this process ran, ascending. Turns from before a hot
   * reload or restart have no entry; `recoverSpans` rebuilds them from the session log.
   */
  turnSpans(sessionId: string): TurnSpan[];
  /**
   * Closed turn windows rebuilt from the session's own log (`turn/start`/`turn/end`
   * carry their timestamps), for turns this process never observed live.
   */
  recoverSpans(sessionId: string): Promise<TurnSpan[]>;
  /** Number of turns this session billed under its own id (owned log, not inherited). */
  turnCount(sessionId: string): Promise<number | undefined>;
  /**
   * Root billing id of a DSH session plus the delegated sessions folded into it.
   * A top-level session resolves from its own header even before its first billed
   * request; a delegated one stays unbound until its synthetic group id is known,
   * because that id is derived from the subagent's title.
   */
  billingIds(sessionId: string): {
    readonly siteId?: SiteId;
    readonly root?: string;
    readonly subtasks: readonly { billingId: string; label?: string }[];
  };
  dispose(): void;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

const MAX_BINDINGS = 1024;
const groupId = (root: string, label: string) =>
  `dsh-qwenwork-subagent:${JSON.stringify([root, label])}`;

/** Live turn span, mutable while open so `turn/end` can close it in place. */
interface SpanRecord {
  turn: number;
  startedAt: number;
  endedAt?: number;
}

/** Bounded per session: attribution only ever needs recent turns, and old ones lack spans. */
const MAX_SPANS = 200;

const eventTurn = (event: SessionLikeEvent): number | undefined => {
  const turn = event.data?.turn;
  return typeof turn === 'number' && Number.isSafeInteger(turn) && turn > 0 ? turn : undefined;
};

function turnNumber(event: SessionLikeEvent | undefined): number | undefined {
  const turn = event?.data?.turn;
  return event?.type === 'turn/start' &&
    typeof turn === 'number' &&
    Number.isSafeInteger(turn) &&
    turn > 0
    ? turn
    : undefined;
}

/**
 * Rebuild closed turn windows from raw session events. Canonical DSH turn events carry
 * an epoch-millisecond `time`; a turn still open at read time is skipped, because an
 * unclosed window would let later rows leak into it.
 */
function spansFromLog(events: readonly SessionLikeEvent[]): TurnSpan[] {
  const started = new Map<number, number>();
  const closed: TurnSpan[] = [];
  for (const event of events) {
    const turn = eventTurn(event);
    const at =
      typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : undefined;
    if (turn === undefined || at === undefined) continue;
    if (event.type === 'turn/start') {
      started.set(turn, at);
    } else if (event.type === 'turn/end') {
      const startedAt = started.get(turn);
      started.delete(turn);
      if (startedAt === undefined || at < startedAt) continue;
      closed.push({ turn, startedAt, endedAt: at });
    }
  }
  return closed.sort((a, b) => a.turn - b.turn);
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
  const spans = new Map<string, SpanRecord[]>();
  /** One log decode feeds window recovery and the turn count for a short while. */
  const logTurns = new Map<string, { at: number; spans: TurnSpan[]; starts: number }>();
  const LOG_TURNS_TTL_MS = 15_000;
  const LOG_TURNS_IDLE_MS = 10 * 60_000;
  let disposed = false;

  /** Open a span on `turn/start`, close the open one on `turn/end`. */
  const recordSpan = (sessionId: string, type: string, turn: number | undefined, now: number) => {
    const list = spans.get(sessionId) ?? [];
    if (type === 'turn/start') {
      if (turn === undefined) return;
      for (const entry of list) {
        if (entry.endedAt === undefined && entry.turn !== turn) entry.endedAt = now;
      }
      if (!list.some((entry) => entry.turn === turn && entry.endedAt === undefined)) {
        list.push({ turn, startedAt: now });
      }
      if (list.length > MAX_SPANS) list.splice(0, list.length - MAX_SPANS);
      spans.set(sessionId, list);
      return;
    }
    const open = list.filter((entry) => entry.endedAt === undefined);
    const target = turn === undefined ? open.at(-1) : open.find((entry) => entry.turn === turn);
    if (target !== undefined) target.endedAt = now;
  };

  /**
   * Adopt windows rebuilt from the log as live spans. Attribution then keeps working from
   * memory, so a restored session decodes its log once instead of on every badge read.
   */
  const adoptSpans = (sessionId: string, closed: readonly TurnSpan[]) => {
    if (closed.length === 0) return;
    const list = spans.get(sessionId) ?? [];
    for (const entry of closed) {
      const known = list.find((candidate) => candidate.turn === entry.turn);
      if (known === undefined) {
        list.push({ turn: entry.turn, startedAt: entry.startedAt, endedAt: entry.endedAt });
        continue;
      }
      if (entry.startedAt < known.startedAt) known.startedAt = entry.startedAt;
      if (known.endedAt === undefined) known.endedAt = entry.endedAt;
    }
    list.sort((a, b) => a.startedAt - b.startedAt);
    if (list.length > MAX_SPANS) list.splice(0, list.length - MAX_SPANS);
    spans.set(sessionId, list);
  };

  /** Read the session's own log once, returning closed windows plus the turn tally. */
  const logTurnSummary = async (sessionId: string) => {
    if (disposed) return undefined;
    const memo = logTurns.get(sessionId);
    if (memo !== undefined) {
      // A log with no turn windows will not grow new ones this process cannot see (live
      // turns are observed directly), so that answer is held much longer than a real one.
      const hold = memo.spans.length === 0 ? LOG_TURNS_IDLE_MS : LOG_TURNS_TTL_MS;
      if (Date.now() - memo.at < hold) return memo;
    }
    const session = getSession(sessionId);
    if (session === undefined) return memo;
    try {
      const from = session.inheritedEventCount ?? 0;
      const events =
        typeof session.snapshotEvents === 'function'
          ? session.snapshotEvents().slice(from)
          : ((await session.readEvents?.(from)) ?? []);
      let starts = 0;
      for (const event of events) if (event.type === 'turn/start') starts += 1;
      const summary = { at: Date.now(), spans: spansFromLog(events), starts };
      logTurns.set(sessionId, summary);
      if (logTurns.size > 16) {
        const oldest = [...logTurns.keys()].sort(
          (a, b) => (logTurns.get(a)?.at ?? 0) - (logTurns.get(b)?.at ?? 0),
        );
        for (const stale of oldest.slice(0, logTurns.size - 16)) logTurns.delete(stale);
      }
      return summary;
    } catch (error) {
      options.logger?.debug?.('dsh-qwenwork-connect: 读取会话轮次日志失败', error);
      return memo;
    }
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
    void runtime.syncSessionTitle(binding.billingId, title, binding.epoch).catch((error) => {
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

  const attach = (siteId: SiteId, sessionId: string, review = false): string => {
    const runtime = options.runtimes.get(siteId);
    if (!runtime) return sessionId;
    const epoch = runtime.identityEpoch;
    const raw = ensureRaw(sessionId, getSession(sessionId));
    const attribution = resolve(sessionId, raw);
    if (review) {
      // Built-in DSH review reuses the caller's session. Keep a separate
      // binding so a later rename updates both rows, never the wrong one.
      const rootId = attribution.rootId ?? sessionId;
      const billingId = groupId(rootId, 'auto-review');
      const binding = { siteId, epoch, rootId, billingId, review: true, pinned: false };
      bind(billingId, binding);
      publish(binding, billingId);
      return billingId;
    }
    let binding = bindings.get(sessionId);
    if (binding?.siteId === siteId && binding.epoch === epoch) {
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
            epoch,
            billingId: attribution.billingId,
            pinned: attribution.billingId === sessionId,
            ...(attribution.rootId !== undefined ? { rootId: attribution.rootId } : {}),
          }
        : {
            siteId,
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
      else attach(binding.siteId, actualId);
    }
  };

  /** Billing id of a top-level session that never went through the gateway this run. */
  const provisionalRoot = (sessionId: string): string | undefined => {
    const header = getSession(sessionId)?.header;
    if (header === undefined) return undefined;
    return header.origin === 'subagent' ? undefined : sessionId;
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
    if (record.type === 'turn/start' || record.type === 'turn/end') {
      turns.set(session as SessionLike, turnNumber(record));
      recordSpan(sessionId, record.type, eventTurn(record), Date.now());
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
    spans.delete(id);
    forget(id);
    for (const child of children.get(id) ?? []) forget(child);
  });

  return {
    remember(siteId, sessionId, purpose) {
      if (disposed) return sessionId;
      return attach(siteId, sessionId, purpose === 'auto-review');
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
    turnSpans(sessionId) {
      const list = spans.get(sessionId);
      return list === undefined ? [] : list.map((entry) => ({ ...entry }));
    },
    async recoverSpans(sessionId) {
      const summary = await logTurnSummary(sessionId);
      if (summary === undefined) return [];
      adoptSpans(sessionId, summary.spans);
      return summary.spans.map((entry) => ({ ...entry }));
    },
    async turnCount(sessionId) {
      if (disposed) return undefined;
      // Live spans already count every turn this process saw.
      const list = spans.get(sessionId);
      if (list?.length) return list.reduce((max, entry) => Math.max(max, entry.turn), 0);
      const summary = await logTurnSummary(sessionId);
      const count = Math.max(summary?.starts ?? 0, summary?.spans.length ?? 0);
      return count > 0 ? count : undefined;
    },
    billingIds(sessionId) {
      const self = bindings.get(sessionId);
      const parentTitle = rawTitles.get(sessionId)?.title;
      const subtasks: { billingId: string; label?: string }[] = [];
      for (const child of children.get(sessionId) ?? []) {
        const binding = bindings.get(child);
        if (binding === undefined || binding.rootId !== sessionId) continue;
        // An identity switch rebinds rows; never fold a stale epoch's ledger into it.
        if (self !== undefined && binding.epoch !== self.epoch) continue;
        const raw = binding.review ? 'auto-review' : rawTitles.get(child)?.title;
        subtasks.push({
          billingId: binding.billingId,
          ...(raw === undefined
            ? {}
            : { label: displayTitle(parentTitle, normalizeSubagentTitle(raw)) }),
        });
      }
      // A session restored after a restart has no binding until it issues a request, but
      // a top-level session's billing id is its own id, so its ledger stays readable.
      // Delegated sessions need their title first (the synthetic id derives from it).
      const root = self?.billingId ?? provisionalRoot(sessionId);
      return {
        ...(self === undefined ? {} : { siteId: self.siteId }),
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
      spans.clear();
      logTurns.clear();
    },
  };
}
