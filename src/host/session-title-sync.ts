/**
 * Mirror DSH session titles to QwenWork's desktop session records, so billing
 * rows can show the real conversation title instead of a fallback label.
 */

import type { SiteRuntime } from '../runtime/site-runtime.js';
import type { SiteId } from '../shared/sites.js';
import type {
  HostContext,
  LoggerLike,
  OptionalSessionsService,
  OptionalSessionTitleService,
} from './dsh-services.js';

interface SessionTitleState {
  siteId: SiteId;
  title?: string;
}

export interface SessionTitleSyncHandle {
  remember(siteId: SiteId, sessionId: string): void;
  dispose(): void;
}

export function installSessionTitleSync(
  ctx: HostContext,
  options: {
    readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
    readonly logger?: LoggerLike;
  },
): SessionTitleSyncHandle {
  const sessions = new Map<string, SessionTitleState>();
  let disposed = false;

  const currentTitle = (sessionId: string): string | undefined => {
    const session = ctx.get?.<OptionalSessionsService>('sessions')?.get(sessionId);
    if (session === undefined) return undefined;
    const title = ctx.get?.<OptionalSessionTitleService>('sessionTitle')?.get(session)?.title;
    return typeof title === 'string' && title.trim() !== '' ? title : undefined;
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

  const remember = (siteId: SiteId, sessionId: string) => {
    const title = currentTitle(sessionId);
    const state = sessions.get(sessionId);
    if (state?.siteId === siteId && (title === undefined || state.title === title)) return;
    sessions.set(sessionId, { siteId, ...(title !== undefined ? { title } : {}) });
    push(sessionId);
  };

  const off = ctx.on('session/event', (session: unknown, event: unknown) => {
    if (disposed || typeof event !== 'object' || event === null) return;
    const record = event as { readonly type?: unknown; readonly data?: Record<string, unknown> };
    if (record.type !== 'session/title') return;
    const sessionId =
      typeof session === 'object' &&
      session !== null &&
      typeof (session as { readonly id?: unknown }).id === 'string'
        ? (session as { id: string }).id
        : undefined;
    const title = record.data?.title;
    if (sessionId === undefined || typeof title !== 'string' || title.trim() === '') return;
    const state = sessions.get(sessionId);
    if (state === undefined) return;
    state.title = title;
    push(sessionId);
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
