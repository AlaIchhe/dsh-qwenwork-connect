import {
  type SiteStatusResponse,
  STATUS_PATH,
  STATUS_POLL_INTERVAL_MS,
} from '../shared/contracts.js';
import { type SiteId, siteOf } from '../shared/sites.js';
import { errorMessage, requestJson } from './request.js';

type Snapshot = SiteStatusResponse | null;
type Listener = () => void;
interface ErrorOptions {
  silentError?: boolean;
  errorPrefix?: string;
}

interface Pending extends ErrorOptions {
  controller: AbortController;
  promise: Promise<Snapshot>;
}

interface Entry {
  state: Snapshot;
  listeners: Map<Listener, ErrorOptions>;
  pending?: Pending;
  timer?: ReturnType<typeof setInterval>;
}

function publish(entry: Entry, next: Snapshot): void {
  if (entry.state === next) return;
  entry.state = next;
  for (const listener of entry.listeners.keys()) listener();
}

function invalidate(entry: Entry): void {
  entry.pending?.controller.abort();
  entry.pending = undefined;
}

/** Each site shares one polling timer. Only the current request can publish a result. */
export function createStatusStore() {
  const entries = new Map<SiteId, Entry>();

  function entryOf(siteId: SiteId): Entry {
    let entry = entries.get(siteId);
    if (!entry) {
      entry = { state: null, listeners: new Map() };
      entries.set(siteId, entry);
    }
    return entry;
  }

  function snapshot(siteId: SiteId, initial?: Snapshot): Snapshot {
    return entryOf(siteId).state ?? (initial?.siteId === siteId ? initial : null);
  }

  function refresh(
    siteId: SiteId,
    opts: ErrorOptions & { force?: boolean } = {},
  ): Promise<Snapshot> {
    const entry = entryOf(siteId);
    if (!opts.force && entry.pending) {
      if (!opts.silentError) {
        entry.pending.silentError = false;
        entry.pending.errorPrefix = opts.errorPrefix ?? entry.pending.errorPrefix;
      }
      return entry.pending.promise;
    }
    invalidate(entry);
    const controller = new AbortController();
    const promise = requestJson<SiteStatusResponse>(STATUS_PATH, {
      siteId,
      force: opts.force,
      signal: controller.signal,
    })
      .then((body) => {
        if (
          body.siteId !== siteId ||
          !['signed-in', 'signed-out', 'unavailable'].includes(body.status)
        ) {
          throw new Error('Invalid site status');
        }
        if (!controller.signal.aborted) publish(entry, body);
        return entry.state;
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return entry.state;
        // Polling takes its error policy from *current* subscribers, not the first mount.
        const visible = [...entry.listeners.values()].find((options) => !options.silentError);
        if (visible || !entry.pending?.silentError) {
          const { provider, label } = siteOf(siteId);
          const prefix = visible?.errorPrefix ?? entry.pending?.errorPrefix;
          const message = errorMessage(error);
          publish(entry, {
            status: 'unavailable',
            provider,
            siteId,
            siteLabel: label,
            gateway: '',
            settings: entry.state?.settings,
            error: { code: 'FETCH_FAILED', message: prefix ? `${prefix}: ${message}` : message },
          });
        }
        return entry.state;
      })
      .finally(() => {
        if (entry.pending?.controller === controller) entry.pending = undefined;
      });
    entry.pending = { ...opts, controller, promise };
    return promise;
  }

  function poll(siteId: SiteId, force = false): void {
    void refresh(siteId, { force, silentError: true });
  }

  function patch(
    siteId: SiteId,
    updater: (prev: Snapshot) => Snapshot,
    revalidate?: 'normal' | 'force',
  ): void {
    const entry = entryOf(siteId);
    const next = updater(entry.state);
    const interrupted = entry.pending !== undefined;
    invalidate(entry);
    publish(entry, next);
    // Do not drop a concurrent account refresh or leave a first subscriber loading.
    if (entry.listeners.size && (revalidate || interrupted || !next)) {
      poll(siteId, revalidate === 'force');
    }
  }

  function subscribe(siteId: SiteId, listener: Listener, options: ErrorOptions = {}): () => void {
    const entry = entryOf(siteId);
    entry.listeners.set(listener, options);
    if (entry.timer === undefined) {
      entry.timer = setInterval(() => poll(siteId), STATUS_POLL_INTERVAL_MS);
      poll(siteId);
    } else if (!entry.state) {
      poll(siteId);
    }
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0) {
        clearInterval(entry.timer);
        entry.timer = undefined;
        invalidate(entry);
      }
    };
  }

  return { snapshot, refresh, patch, subscribe };
}
