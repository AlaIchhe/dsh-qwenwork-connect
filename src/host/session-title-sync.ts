/**
 * Mirror DSH session titles to QwenWork's desktop session records, so billing
 * rows can show the real conversation title instead of a fallback label.
 *
 * Delegated child sessions never receive a DSH `session/title`: the title
 * service deliberately skips `origin: 'subagent'` sessions. They do carry a
 * durable `subagent/descriptor` event whose `label` is the delegation title,
 * so use that as the billing name until/unless an explicit title exists.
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

interface SessionTitleState {
  siteId: SiteId;
  title?: string;
  source?: TitleSource;
  hydration?: 'pending' | 'done';
}

export interface SessionTitleSyncHandle {
  remember(siteId: SiteId, sessionId: string): void;
  dispose(): void;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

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
 * Follow DSH's last-wins identity fold: a forked child may inherit an ancestor
 * descriptor, and its own descriptor must win. A descriptor without a usable
 * label resets the fallback rather than leaking an ancestor's delegation title.
 */
const descriptorLabel = (events: readonly SessionLikeEvent[]): string | undefined => {
  let label: string | undefined;
  for (const candidate of events) {
    const event = eventRecord(candidate);
    if (event?.type !== 'subagent/descriptor') continue;
    const next = event.data?.label;
    label = isNonEmptyString(next) ? next : undefined;
  }
  return label;
};

export function installSessionTitleSync(
  ctx: HostContext,
  options: {
    readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
    readonly logger?: LoggerLike;
  },
): SessionTitleSyncHandle {
  const sessions = new Map<string, SessionTitleState>();
  let disposed = false;

  const getSession = (sessionId: string): SessionLike | undefined =>
    ctx.get?.<OptionalSessionsService>('sessions')?.get(sessionId);

  const explicitTitle = (session: SessionLike): string | undefined => {
    const title = ctx.get?.<OptionalSessionTitleService>('sessionTitle')?.get(session)?.title;
    return isNonEmptyString(title) ? title : undefined;
  };

  const push = (sessionId: string) => {
    const state = sessions.get(sessionId);
    if (disposed || state?.title === undefined) return;
    const runtime = options.runtimes.get(state.siteId);
    if (runtime === undefined) return;
    void runtime.syncSessionTitle(sessionId, state.title).catch((error) => {
      options.logger?.warn?.('dsh-qwenwork-connect: 会话标题同步任务失败', error);
    });
  };

  /** Explicit titles always win over the descriptor fallback. */
  const applyTitle = (
    sessionId: string,
    state: SessionTitleState,
    title: string,
    source: TitleSource,
  ) => {
    if (disposed || sessions.get(sessionId) !== state) return;
    if (state.source === 'title' && source !== 'title') return;
    if (state.title === title) {
      state.source = source;
      return;
    }
    state.title = title;
    state.source = source;
    push(sessionId);
  };

  /**
   * A child may have appended its descriptor before this module saw the
   * session (for example when the first attribution call happens later).
   * Recover it from the canonical log without relying on deprecated sync reads.
   */
  const hydrateFromLog = (sessionId: string, session: SessionLike, state: SessionTitleState) => {
    if (state.hydration !== undefined || state.title !== undefined) return;
    if (typeof session.readEvents !== 'function') {
      // Older hosts only expose the synchronous snapshot; it still contains
      // every canonical event committed so far.
      if (typeof session.snapshotEvents !== 'function') return;
      state.hydration = 'done';
      const label = descriptorLabel(session.snapshotEvents());
      if (label !== undefined) applyTitle(sessionId, state, label, 'descriptor');
      return;
    }
    state.hydration = 'pending';
    void Promise.resolve()
      .then(() => session.readEvents?.())
      .then(
        (events) => {
          if (disposed || sessions.get(sessionId) !== state) return;
          state.hydration = 'done';
          // A live descriptor or explicit title arrived while reading.
          if (state.source !== undefined || events === undefined) return;
          const label = descriptorLabel(events);
          if (label !== undefined) applyTitle(sessionId, state, label, 'descriptor');
        },
        (error) => {
          if (disposed || sessions.get(sessionId) !== state) return;
          state.hydration = 'done';
          options.logger?.warn?.('dsh-qwenwork-connect: 读取子智能体会话标题失败', error);
        },
      );
  };

  const remember = (siteId: SiteId, sessionId: string) => {
    const session = getSession(sessionId);
    const explicit = session === undefined ? undefined : explicitTitle(session);
    const existing = sessions.get(sessionId);
    if (existing?.siteId === siteId) {
      if (explicit !== undefined) applyTitle(sessionId, existing, explicit, 'title');
      if (session !== undefined) hydrateFromLog(sessionId, session, existing);
      return;
    }
    const state: SessionTitleState =
      explicit !== undefined ? { siteId, title: explicit, source: 'title' } : { siteId };
    sessions.set(sessionId, state);
    if (explicit !== undefined) push(sessionId);
    else if (session !== undefined) hydrateFromLog(sessionId, session, state);
  };

  const off = ctx.on('session/event', (session: unknown, event: unknown) => {
    if (disposed) return;
    const record = eventRecord(event);
    if (record === undefined) return;
    const sessionId = eventSessionId(session);
    if (sessionId === undefined) return;
    const state = sessions.get(sessionId);
    if (state === undefined) return;

    if (record.type === 'session/title') {
      const title = record.data?.title;
      if (!isNonEmptyString(title)) return;
      applyTitle(sessionId, state, title, 'title');
      return;
    }

    if (record.type === 'subagent/descriptor') {
      const label = record.data?.label;
      if (!isNonEmptyString(label)) return;
      applyTitle(sessionId, state, label, 'descriptor');
    }
  });

  return {
    remember,
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      sessions.clear();
    },
  };
}
