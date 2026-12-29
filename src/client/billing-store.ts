/**
 * Client cache and bounded settle polling for per-turn credit reads.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  BILLING_CACHE_TTL_MS,
  BILLING_SETTLE_INTERVAL_MS,
  BILLING_SETTLE_WINDOW_MS,
  BILLING_TURN_PATH,
  SETTINGS_PATH,
  type TurnBillingResponse,
} from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';
import { errorMessage, requestJson } from './request.js';

const MAX_SETTLE_TRIES = 4;
const MAX_CACHE_ENTRIES = 100;
const FLAGS_TTL_MS = 30_000;

let flags: { perTurn: boolean; at: number } | undefined;
let flagsPending: Promise<boolean> | undefined;
const flagWatchers = new Set<(value: boolean) => void>();
let flagTicker: ReturnType<typeof setInterval> | undefined;

export function setBillingPerTurn(perTurn: boolean): void {
  flags = { perTurn, at: Date.now() };
  for (const watcher of flagWatchers) watcher(perTurn);
}

export function readBillingPerTurn(force = false): Promise<boolean> {
  if (!force && flags !== undefined && Date.now() - flags.at < FLAGS_TTL_MS) {
    return Promise.resolve(flags.perTurn);
  }
  if (!force && flagsPending !== undefined) return flagsPending;
  const run = requestJson<{ settings?: { billingPerTurn?: boolean } }>(SETTINGS_PATH)
    .then((body) => {
      const perTurn = body.settings?.billingPerTurn !== false;
      flags = { perTurn, at: Date.now() };
      return perTurn;
    })
    .catch(() => flags?.perTurn ?? true)
    .finally(() => {
      if (flagsPending === run) flagsPending = undefined;
    });
  flagsPending = run;
  return run;
}

/**
 * Returns `undefined` until the first settings snapshot resolves so a disabled
 * `billing.perTurn` never triggers a stray `/billing/turn` request on page load.
 */
export function useBillingPerTurn(): boolean | undefined {
  const [enabled, setEnabled] = useState<boolean | undefined>(() => flags?.perTurn);
  useEffect(() => {
    let active = true;
    const notify = (value: boolean) => {
      if (active) setEnabled(value);
    };
    flagWatchers.add(notify);
    void readBillingPerTurn().then(notify);
    if (flagTicker === undefined) {
      flagTicker = setInterval(() => {
        void readBillingPerTurn(true).then((value) => {
          for (const watcher of flagWatchers) watcher(value);
        });
      }, FLAGS_TTL_MS);
    }
    return () => {
      active = false;
      flagWatchers.delete(notify);
      if (flagWatchers.size === 0 && flagTicker !== undefined) {
        clearInterval(flagTicker);
        flagTicker = undefined;
      }
    };
  }, []);
  return enabled;
}

export interface TurnBillingKey {
  readonly siteId?: SiteId;
  readonly sessionId: string;
  readonly turn: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

interface CacheEntry {
  data: TurnBillingResponse;
  at: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<TurnBillingResponse>>();
const frontierTurn = new Map<string, number>();
const listeners = new Set<() => void>();
let generation = 0;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function cacheSet(key: string, entry: CacheEntry) {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
}
export function invalidateBilling() {
  generation++;
  cache.clear();
  inflight.clear();
  frontierTurn.clear();
  for (const notify of listeners) notify();
}

const keyOf = (params: TurnBillingKey): string =>
  `${params.siteId ?? 'auto'}|${params.sessionId}|${params.turn}`;

function isFrontierTurn(sessionId: string, turn: number): boolean {
  const seen = frontierTurn.get(sessionId) ?? 0;
  if (turn > seen) {
    frontierTurn.set(sessionId, turn);
    return true;
  }
  return turn === seen;
}

function urlOf(params: TurnBillingKey, force: boolean): string {
  const query = new URLSearchParams({ sessionId: params.sessionId, turn: String(params.turn) });
  if (params.siteId !== undefined) query.set('site', params.siteId);
  if (params.startedAt !== undefined) query.set('startedAt', String(params.startedAt));
  if (params.endedAt !== undefined) query.set('endedAt', String(params.endedAt));
  if (force) query.set('force', '1');
  return `${BILLING_TURN_PATH}?${query}`;
}

export function fetchTurnBilling(
  params: TurnBillingKey,
  force = false,
): Promise<TurnBillingResponse> {
  const key = keyOf(params);
  const entry = cache.get(key);
  if (!force && entry !== undefined && Date.now() - entry.at < BILLING_CACHE_TTL_MS) {
    return Promise.resolve(entry.data);
  }
  const pending = inflight.get(key);
  if (pending !== undefined) return pending;

  const task = requestJson<TurnBillingResponse>(urlOf(params, force))
    .then((data) => {
      if (inflight.get(key) !== task) return data;
      cacheSet(key, { data, at: Date.now() });
      return data;
    })
    .catch((error: unknown) => {
      const errorPayload = {
        code: 'FETCH_FAILED',
        message: errorMessage(error),
        retryable: true,
      };
      const next: TurnBillingResponse =
        entry !== undefined
          ? { ...entry.data, incomplete: true, error: errorPayload }
          : {
              ok: true,
              siteId: params.siteId ?? 'cn',
              sessionId: params.sessionId,
              turn: params.turn,
              mergeMode: 'turn',
              match: 'none',
              credits: 0,
              transactions: 0,
              subtaskCount: 0,
              settling: false,
              session: { credits: 0, rows: 0 },
              fetchedAt: Date.now(),
              error: errorPayload,
            };
      if (inflight.get(key) === task) cacheSet(key, { data: next, at: Date.now() });
      return next;
    })
    .finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
    });
  inflight.set(key, task);
  return task;
}

export function useTurnBilling(params: TurnBillingKey, enabled: boolean) {
  const { siteId, sessionId, turn, startedAt, endedAt } = params;
  const epoch = useSyncExternalStore(subscribe, () => generation);
  const key = `${epoch}:${keyOf(params)}`;
  const [reply, setReply] = useState<{ key: string; data: TurnBillingResponse }>();
  const data = enabled
    ? reply?.key === key
      ? reply.data
      : cache.get(keyOf(params))?.data
    : undefined;
  const [loading, setLoading] = useState(enabled && !data);
  const activeKey = useRef(key);
  activeKey.current = key;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const mountedAt = Date.now();
    const frontier = isFrontierTurn(sessionId, turn);
    const target: TurnBillingKey = { siteId, sessionId, turn, startedAt, endedAt };

    const load = async (force: boolean): Promise<void> => {
      const result = await fetchTurnBilling(target, force);
      if (cancelled || activeKey.current !== key) return;
      setReply({ key, data: result });
      setLoading(false);
      const retryable = result.error?.retryable ?? result.settling;
      if (!frontier || !retryable || tries >= MAX_SETTLE_TRIES) return;
      if (Date.now() - mountedAt > BILLING_SETTLE_WINDOW_MS) return;
      tries += 1;
      timer = setTimeout(() => void load(false), BILLING_SETTLE_INTERVAL_MS);
    };

    setLoading(!cache.has(keyOf(target)));
    void load(false);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, key, siteId, sessionId, turn, startedAt, endedAt]);

  const refresh = (force = true) => {
    if (!enabled) return;
    setLoading(true);
    void fetchTurnBilling({ siteId, sessionId, turn, startedAt, endedAt }, force).then((result) => {
      if (activeKey.current !== key) return;
      setReply({ key, data: result });
      setLoading(false);
    });
  };

  return { data, loading, refresh };
}
